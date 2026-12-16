'use strict';

const {
  ApiError,
  db,
  sendJson,
  withApi,
  getRoom,
  resolveHuman,
  readRawBody,
  storagePut,
  storageDelete,
  mediaPath,
  safeAvatarPath,
  avatarType,
  avatarFileName,
  looksLikeImage,
  publicAssistant,
  AVATAR_MAX_BYTES,
} = require('../../_lib');

/**
 * 비서 프로필 사진 — 방장만 바꿀 수 있다. 방 폴더의 avatars/ 아래에 두고,
 * 화면에는 /api/rooms/{roomId}/media?a=avatars/<파일> 로 방 열쇠를 붙여 내려준다.
 *   POST   /api/rooms/{roomId}/avatars?assistantId=<uuid>   본문=사진 바이트(Content-Type: image/png|jpeg|webp)
 *   DELETE /api/rooms/{roomId}/avatars?assistantId=<uuid>   사진 지우기(이니셜 배지로 돌아감)
 */
module.exports = withApi(async (req, res) => {
  const room = await getRoom(req.query.id);
  const human = await resolveHuman(req, room, { allowGuest: false });
  if (!human || !human.canManage) throw new ApiError(401, 'unauthorized', '방장만 비서 사진을 바꿀 수 있습니다.');

  const assistantId = String((req.query && req.query.assistantId) || '');
  if (!/^[0-9a-f-]{36}$/i.test(assistantId)) throw new ApiError(400, 'invalid_assistant', '바꿀 비서를 확인할 수 없습니다.');

  const rows = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}&select=*&limit=1`);
  if (!rows || !rows.length) throw new ApiError(404, 'assistant_not_found', '이 방에 없는 비서입니다.');
  const current = rows[0];
  const previous = safeAvatarPath(current.avatar_path);

  if (req.method === 'DELETE') {
    if (previous) await storageDelete(mediaPath(room.id, previous));
    const updated = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: { avatar_path: '' },
    });
    return sendJson(res, 200, { ok: true, assistant: publicAssistant(room.id, (updated && updated[0]) || { ...current, avatar_path: '' }) });
  }

  if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed');

  const type = avatarType(req.headers['content-type']);
  if (!type) throw new ApiError(400, 'unsupported_type', 'PNG·JPG·WebP 사진만 올릴 수 있습니다.');

  const raw = await readRawBody(req, AVATAR_MAX_BYTES + 1);
  if (!raw || !raw.length) throw new ApiError(400, 'empty_file', '사진 내용이 비어 있습니다.');
  if (raw.length > AVATAR_MAX_BYTES) throw new ApiError(413, 'too_large', '사진은 4MB까지 올릴 수 있습니다.');
  if (!looksLikeImage(raw, type)) throw new ApiError(400, 'invalid_image', '사진 내용이 올바르지 않습니다. 다른 사진으로 다시 시도해 주세요.');

  const file = avatarFileName(assistantId, type);
  const relative = `avatars/${file}`;
  await storagePut(mediaPath(room.id, relative), raw, type);

  const updated = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}`, {
    method: 'PATCH',
    prefer: 'return=representation',
    body: { avatar_path: relative },
  });
  if (!updated || !updated.length) throw new ApiError(502, 'db_error', '사진 주소를 저장하지 못했습니다.');

  // 이전 사진은 지운다(실패해도 이번 요청은 성공으로 본다).
  if (previous && previous !== relative) await storageDelete(mediaPath(room.id, previous));

  return sendJson(res, 200, { ok: true, assistant: publicAssistant(room.id, updated[0]) });
});
