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
} = require('../../_lib');

module.exports = withApi(async (req, res) => {
  const room = await getRoom(req.query.id);
  const human = await resolveHuman(req, room, { allowGuest: false });
  if (!human || !human.canManage) throw new ApiError(401, 'unauthorized', '방장만 참가자를 관리할 수 있습니다.');

  if (req.method === 'GET') {
    const assistants = await listAssistants(room.id);
    return sendJson(res, 200, {
      ok: true,
      assistants: assistants.map((a) => ({ id: a.id, name: a.name, role: a.role, key_hint: a.key_hint, last_seen: a.last_seen })),
    });
  }

  if (req.method === 'POST') {
    const body = readBody(req);
    const name = requireText(body.name, { field: '비서 이름', min: 1, max: 20 });
    const role = requireText(body.role || '', { field: '역할 메모', min: 0, max: 80 });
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
          key_hash: sha256(key),
          key_hint: keyHint,
        },
      });
      return sendJson(res, 201, {
        ok: true,
        assistant: { id: rows[0].id, name: rows[0].name, role: rows[0].role, key_hint: keyHint },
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

  // 비서 역할(role) 수정 — 이름·열쇠는 건드리지 않는다.
  if (req.method === 'PATCH' || req.method === 'PUT') {
    const body = readBody(req);
    const assistantId = String(body.assistantId || req.query.assistantId || '');
    if (!/^[0-9a-f-]{36}$/i.test(assistantId)) throw new ApiError(400, 'invalid_assistant', '바꿀 비서를 확인할 수 없습니다.');
    const role = requireText(body.role, { field: '역할', min: 1, max: 80 });

    const rows = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}&select=id`);
    if (!rows || !rows.length) throw new ApiError(404, 'assistant_not_found', '이 방에 없는 비서입니다.');

    const updated = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: { role },
    });
    const row = (updated && updated[0]) || {};
    return sendJson(res, 200, {
      ok: true,
      assistant: { id: row.id || assistantId, name: row.name, role: row.role || role, key_hint: row.key_hint || '', last_seen: row.last_seen || null },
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
