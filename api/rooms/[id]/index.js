'use strict';

const {
  ApiError,
  sendJson,
  withApi,
  getRoom,
  listAssistants,
  resolveHuman,
  resolveAssistant,
} = require('../../_lib');

module.exports = withApi(async (req, res) => {
  if (req.method !== 'GET') throw new ApiError(405, 'method_not_allowed');
  const room = await getRoom(req.query.id);
  const human = await resolveHuman(req, room);
  const assistant = human ? null : await resolveAssistant(req, room);
  if (!human && !assistant) throw new ApiError(401, 'unauthorized', '이 방을 볼 수 있는 열쇠가 필요합니다.');

  const assistants = await listAssistants(room.id);
  return sendJson(res, 200, {
    ok: true,
    room: {
      id: room.id,
      name: room.name,
      purpose: room.purpose,
      invite_code: room.invite_code,
      created_at: room.created_at,
      space_id: room.space_id,
    },
    space: { name: (human ? human.space.name : ''), code: (human ? human.space.code : '') },
    viewer: human
      ? { kind: human.kind, name: human.name, canManage: human.canManage }
      : { kind: 'assistant', name: assistant.name, canManage: false },
    assistants: assistants.map((a) => ({
      id: a.id,
      name: a.name,
      role: a.role,
      key_hint: a.key_hint,
      last_seen: a.last_seen,
    })),
  });
});
