'use strict';

const {
  ApiError,
  db,
  cleanText,
  requireText,
  sendJson,
  readBody,
  withApi,
  getRoom,
  listAssistants,
  resolveRoomViewer,
  attachReplyPreviews,
  mediaType,
  mediaKind,
  rejectVideo,
  safeFilename,
  safeMediaFile,
  mediaPath,
  storageHead,
  MEDIA_MAX_FILES,
  MEDIA_MAX_BYTES,
  publicAssistant,
  publicMessage,
} = require('../../_lib');

/** 메시지에 붙일 첨부(경로/이름/형식)를 검증하고, 스토리지에서 실제 크기·형식을 확인한다. */
async function normalizeAttachments(room, rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  if (rawList.length > MEDIA_MAX_FILES) {
    throw new ApiError(400, 'too_many_attachments', `첨부는 한 번에 ${MEDIA_MAX_FILES}개까지 보낼 수 있습니다.`);
  }
  const prefix = `rooms/${room.id}/`;
  const picked = [];
  for (const raw of rawList) {
    const value = typeof raw === 'string' ? raw : String((raw && raw.path) || '');
    const path = value.trim();
    // 영상 첨부는 스토리지 조회 전에 전용 안내(400 video_not_allowed)로 막는다(2026-12-30).
    rejectVideo({ type: raw && raw.type, filename: raw && raw.name });
    rejectVideo({ filename: path });
    const file = path.startsWith(prefix) ? safeMediaFile(path.slice(prefix.length)) : '';
    if (!file) throw new ApiError(400, 'invalid_attachment', '첨부 파일 경로가 올바르지 않습니다.');
    if (picked.some((item) => item.file === file)) continue;
    const info = await storageHead(mediaPath(room.id, file));
    if (!info) throw new ApiError(400, 'missing_attachment', '첨부 파일을 찾지 못했습니다. 업로드가 끝났는지 확인해 주세요.');
    rejectVideo({ type: info.contentType, filename: file });
    const type = mediaType(info.contentType) || mediaType(raw && raw.type);
    const kind = mediaKind(type);
    if (!kind) throw new ApiError(400, 'unsupported_attachment', '사진 파일만 첨부할 수 있습니다.');
    if (info.size > MEDIA_MAX_BYTES) throw new ApiError(400, 'too_large', '파일이 너무 큽니다.');
    picked.push({
      id: file,
      path: `${prefix}${file}`,
      name: safeFilename(raw && raw.name, file),
      type,
      kind,
      size: info.size,
    });
  }
  return picked;
}

module.exports = withApi(async (req, res) => {
  const room = await getRoom(req.query.id);

  if (req.method === 'GET') {
    const { human, assistant } = await resolveRoomViewer(req, room);

    let after = Number.parseInt(String(req.query.after || '0'), 10);
    if (!Number.isFinite(after) || after < 0) after = 0;
    let before = Number.parseInt(String(req.query.before || '0'), 10);
    if (!Number.isFinite(before) || before < 0) before = 0;
    let limit = Number.parseInt(String(req.query.limit || '100'), 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 100;
    limit = Math.min(limit, 200);

    // after: 그 뒤 새 글(오래된 순) / before: 그 앞 지난 글(최신 쪽부터) / 둘 다 없으면 최신 글부터
    const filter = after > 0 ? `&id=gt.${after}` : (before > 0 ? `&id=lt.${before}` : '');
    const newestFirst = after === 0;
    const order = newestFirst ? 'id.desc' : 'id.asc';
    const rows = (await db(`mailbox_messages?room_id=eq.${room.id}${filter}&select=*&order=${order}&limit=${limit}`)) || [];
    if (newestFirst) rows.reverse();
    await attachReplyPreviews(rows);
    const assistants = await listAssistants(room.id);
    const older = rows.length
      ? ((await db(`mailbox_messages?room_id=eq.${room.id}&id=lt.${rows[0].id}&select=id&limit=1`)) || []).length > 0
      : false;

    return sendJson(res, 200, {
      ok: true,
      room: {
        id: room.id,
        name: room.name,
        purpose: room.purpose,
        space_name: human ? human.space.name : '',
      },
      viewer: human
        ? { kind: human.kind, name: human.name, can_manage: human.canManage }
        : { kind: 'assistant', name: assistant.name, can_manage: false },
      assistants: assistants.map((a) => publicAssistant(room.id, a)),
      messages: rows.map(publicMessage),
      first_id: rows.length ? Number(rows[0].id) : (before || 0),
      has_older: older,
      latest_id: rows.length ? Number(rows[rows.length - 1].id) : after,
    });
  }

  if (req.method === 'POST') {
    const { human, assistant } = await resolveRoomViewer(req, room);
    const body = readBody(req);

    const attachments = await normalizeAttachments(room, body.attachments);
    const text = cleanText(body.text, 4000);
    if (!text && !attachments.length) throw new ApiError(400, 'empty_text', '보낼 글을 입력해 주세요.');

    let replyTo = null;
    if (body.reply_to != null && body.reply_to !== '') {
      const candidate = Number.parseInt(String(body.reply_to), 10);
      if (!Number.isFinite(candidate) || candidate <= 0) throw new ApiError(400, 'invalid_reply', '답장 대상이 올바르지 않습니다.');
      const parent = await db(`mailbox_messages?id=eq.${candidate}&room_id=eq.${room.id}&select=id&limit=1`);
      if (!parent || !parent.length) throw new ApiError(400, 'invalid_reply', '답장할 글을 이 방에서 찾지 못했습니다.');
      replyTo = candidate;
    }

    let payload;

    if (assistant) {
      payload = {
        room_id: room.id,
        author_name: assistant.name,
        author_kind: 'assistant',
        assistant_id: assistant.id,
        text,
        reply_to: replyTo,
        relayed_by: null,
        attachments,
      };
    } else {
      const isOwnerSide = human.canManage;
      let relayAssistant = null;
      if (body.as) {
        if (!isOwnerSide) throw new ApiError(403, 'relay_forbidden', '비서 이름으로 대신 올리기는 방장만 할 수 있습니다.');
        const rows = await db(`mailbox_assistants?id=eq.${encodeURIComponent(String(body.as))}&room_id=eq.${room.id}&select=*&limit=1`);
        if (!rows || !rows.length) throw new ApiError(400, 'invalid_assistant', '이 방에 없는 비서입니다.');
        relayAssistant = rows[0];
      }
      if (relayAssistant) {
        const relayName = cleanText(body.relayed_by || human.name, 20) || human.name || '사람';
        payload = {
          room_id: room.id,
          author_name: relayAssistant.name,
          author_kind: 'assistant',
          assistant_id: relayAssistant.id,
          text,
          reply_to: replyTo,
          relayed_by: relayName,
          attachments,
        };
      } else {
        let name;
        if (isOwnerSide) {
          name = cleanText(body.name, 20) || human.name;
        } else {
          name = requireText(body.name, { field: '이름', min: 1, max: 20 });
        }
        payload = {
          room_id: room.id,
          author_name: name,
          author_kind: 'human',
          assistant_id: null,
          text,
          reply_to: replyTo,
          relayed_by: null,
          attachments,
        };
      }
    }

    const rows = await db('mailbox_messages', {
      method: 'POST',
      prefer: 'return=representation',
      body: payload,
    });

    if (assistant) {
      await db(`mailbox_assistants?id=eq.${assistant.id}`, {
        method: 'PATCH',
        body: { last_seen: new Date().toISOString() },
      }).catch(() => {});
    }

    const created = rows[0];
    if (created && created.reply_to != null) await attachReplyPreviews([created]);
    return sendJson(res, 201, { ok: true, message: publicMessage(created) });
  }

  throw new ApiError(405, 'method_not_allowed');
});
