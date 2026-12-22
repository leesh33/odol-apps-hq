'use strict';

const {
  ApiError,
  db,
  randomToken,
  sha256,
  requireText,
  sendJson,
  readBody,
  withApi,
  getRoom,
  listAssistants,
  resolveHuman,
  publicAssistant,
  parseCheckInterval,
} = require('../../_lib');

function has(body, key) {
  return Object.prototype.hasOwnProperty.call(body, key);
}

module.exports = withApi(async (req, res) => {
  const room = await getRoom(req.query.id);
  const human = await resolveHuman(req, room, { allowGuest: false });
  if (!human || !human.canManage) throw new ApiError(401, 'unauthorized', '방장만 참가자를 관리할 수 있습니다.');

  if (req.method === 'GET') {
    const assistants = await listAssistants(room.id);
    return sendJson(res, 200, {
      ok: true,
      assistants: assistants.map((a) => publicAssistant(room.id, a)),
    });
  }

  if (req.method === 'POST') {
    const body = readBody(req);
    const name = requireText(body.name, { field: '비서 이름', min: 1, max: 20 });
    const role = requireText(body.role || '', { field: '역할 메모', min: 0, max: 80 });
    const checkInterval = parseCheckInterval(body.check_interval);
    const key = randomToken('mbx', 24);
    const keyHint = `${key.slice(0, 10)}…${key.slice(-4)}`;

    try {
      const rows = await db('mailbox_assistants', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          room_id: room.id,
          name,
          role,
          check_interval: checkInterval,
          key_hash: sha256(key),
          key_hint: keyHint,
        },
      });
      return sendJson(res, 201, {
        ok: true,
        assistant: publicAssistant(room.id, rows[0]),
        key,
        room_id: room.id,
      });
    } catch (err) {
      if (err.dbStatus === 409 || /duplicate key/i.test(err.message || '')) {
        throw new ApiError(409, 'duplicate_name', '같은 이름의 비서가 이미 있습니다.');
      }
      throw err;
    }
  }

  // 비서 역할(role)·확인 주기(check_interval) 수정 — 이름·열쇠는 건드리지 않는다.
  if (req.method === 'PATCH' || req.method === 'PUT') {
    const body = readBody(req);
    const assistantId = String(body.assistantId || req.query.assistantId || '');
    if (!/^[0-9a-f-]{36}$/i.test(assistantId)) throw new ApiError(400, 'invalid_assistant', '바꿀 비서를 확인할 수 없습니다.');
    const hasRole = has(body, 'role');
    const hasInterval = has(body, 'check_interval');
    if (!hasRole && !hasInterval) throw new ApiError(400, 'empty_update', '바꿀 역할이나 확인 주기가 없습니다.');
    const patch = {};
    if (hasRole) patch.role = requireText(body.role, { field: '역할', min: 1, max: 80 });
    if (hasInterval) patch.check_interval = parseCheckInterval(body.check_interval);

    const rows = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}&select=id`);
    if (!rows || !rows.length) throw new ApiError(404, 'assistant_not_found', '이 방에 없는 비서입니다.');

    const updated = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: patch,
    });
    const row = (updated && updated[0]) || {};
    return sendJson(res, 200, {
      ok: true,
      assistant: publicAssistant(room.id, row.id ? row : { ...row, id: assistantId, ...patch }),
    });
  }

  if (req.method === 'DELETE') {
    const assistantId = String(req.query.assistantId || '');
    if (!/^[0-9a-f-]{36}$/i.test(assistantId)) throw new ApiError(400, 'invalid_assistant');
    const rows = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}&select=id`);
    if (!rows || !rows.length) throw new ApiError(404, 'assistant_not_found');
    await db(`mailbox_assistants?id=eq.${assistantId}`, { method: 'DELETE' });
    return sendJson(res, 200, { ok: true, deleted: assistantId });
  }

  throw new ApiError(405, 'method_not_allowed');
});
