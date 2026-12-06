'use strict';

const {
  ApiError,
  db,
  randomToken,
  sha256,
  verifyPassword,
  sendJson,
  readBody,
  withApi,
} = require('./_lib');

module.exports = withApi(async (req, res) => {
  if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed');

  const body = readBody(req);
  const code = String(body.code || '').trim().toUpperCase().replace(/\s+/g, '');
  const password = String(body.password || '');
  if (!code || !password) throw new ApiError(400, 'invalid_input', '공간 코드와 비밀번호를 입력해 주세요.');

  const rows = await db(`mailbox_spaces?code=eq.${encodeURIComponent(code)}&select=*&limit=1`);
  const space = rows && rows[0];
  if (!space || !verifyPassword(password, space.pass_hash)) {
    throw new ApiError(401, 'invalid_login', '공간 코드 또는 비밀번호가 맞지 않습니다.');
  }

  const sessionToken = randomToken('ses', 24);
  await db('mailbox_sessions', {
    method: 'POST',
    body: { space_id: space.id, token_hash: sha256(sessionToken) },
  });

  return sendJson(res, 200, {
    ok: true,
    space: { id: space.id, name: space.name, code: space.code },
    ownerName: space.owner_name,
    sessionToken,
  });
});
