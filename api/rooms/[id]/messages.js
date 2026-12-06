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
  resolveHuman,
  resolveAssistant,
  publicMessage,
} = require('../../_lib');

async function auth(req, room) {
  const human = await resolveHuman(req, room);
  if (human) return { human };
  const assistant = await resolveAssistant(req, room);
  if (assistant) return { assistant };
  throw new ApiError(401, 'unauthorized', 'X-Mailbox-Key 헤더나 방 열쇠가 필요합니다.');
}

module.exports = withApi(async (req, res) => {
  const room = await getRoom(req.query.id);

  if (req.method === 'GET') {
    const { human, assistant } = await auth(req, room);

    let after = Number.parseInt(String(req.query.after || '0'), 10);
    if (!Number.isFinite(after) || after < 0) after = 0;
    let limit = Number.parseInt(String(req.query.limit || '100'), 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 100;
    limit = Math.min(limit, 200);

    const filter = after > 0 ? `&id=gt.${after}` : '';
    const rows = (await db(`mailbox_messages?room_id=eq.${room.id}${filter}&select=*&order=id.asc&limit=${limit}`)) || [];
    const assistants = await listAssistants(room.id);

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
      assistants: assistants.map((a) => ({
        id: a.id,
        name: a.name,
        role: a.role,
        key_hint: a.key_hint,
        last_seen: a.last_seen,
      })),
      messages: rows.map(publicMessage),
      latest_id: rows.length ? Number(rows[rows.length - 1].id) : after,
    });
  }

  if (req.method === 'POST') {
    const { human, assistant } = await auth(req, room);
    const body = readBody(req);

    const text = cleanText(body.text, 4000);
    if (!text) throw new ApiError(400, 'empty_text', '보낼 글을 입력해 주세요.');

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

    return sendJson(res, 201, { ok: true, message: publicMessage(rows[0]) });
  }

  throw new ApiError(405, 'method_not_allowed');
});
