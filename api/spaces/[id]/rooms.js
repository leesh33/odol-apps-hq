'use strict';

const {
  ApiError,
  db,
  bearer,
  sha256,
  randomToken,
  requireText,
  sendJson,
  readBody,
  withApi,
  getSpace,
  publicMessage,
} = require('../../_lib');

async function requireOwner(req, spaceId) {
  const token = bearer(req) || String((req.query && req.query.token) || '');
  if (!token) throw new ApiError(401, 'unauthorized', '방장 열쇠가 필요합니다.');
  const space = await getSpace(spaceId);
  const tokenHash = sha256(token);
  if (tokenHash === space.owner_hash) return space;
  const sessions = await db(`mailbox_sessions?token_hash=eq.${tokenHash}&space_id=eq.${spaceId}&select=id&limit=1`);
  if (sessions && sessions.length) return space;
  throw new ApiError(401, 'unauthorized', '방장 열쇠가 맞지 않습니다.');
}

module.exports = withApi(async (req, res) => {
  const spaceId = String(req.query.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(spaceId)) throw new ApiError(404, 'space_not_found');
  const space = await requireOwner(req, spaceId);

  if (req.method === 'GET') {
    const rooms = (await db(`mailbox_rooms?space_id=eq.${spaceId}&select=*&order=created_at.asc`)) || [];
    let lastByRoom = {};
    if (rooms.length) {
      const ids = rooms.map((r) => r.id).join(',');
      const recent = (await db(`mailbox_messages?room_id=in.(${ids})&select=*&order=id.desc&limit=200`)) || [];
      for (const row of recent) {
        if (!lastByRoom[row.room_id]) lastByRoom[row.room_id] = row;
      }
    }
    return sendJson(res, 200, {
      ok: true,
      space: { id: space.id, name: space.name, code: space.code },
      rooms: rooms.map((room) => ({
        id: room.id,
        name: room.name,
        purpose: room.purpose,
        invite_code: room.invite_code,
        created_at: room.created_at,
        last_message: lastByRoom[room.id] ? publicMessage(lastByRoom[room.id]) : null,
      })),
    });
  }

  if (req.method === 'POST') {
    const body = readBody(req);
    const name = requireText(body.name, { field: '방 이름', min: 1, max: 40 });
    const purpose = requireText(body.purpose || '', { field: '방 소개', min: 0, max: 120 });
    const rows = await db('mailbox_rooms', {
      method: 'POST',
      prefer: 'return=representation',
      body: { space_id: spaceId, name, purpose, invite_code: randomToken('inv', 12) },
    });
    return sendJson(res, 201, {
      ok: true,
      room: { id: rows[0].id, name: rows[0].name, purpose: rows[0].purpose, invite_code: rows[0].invite_code },
    });
  }

  throw new ApiError(405, 'method_not_allowed');
});
