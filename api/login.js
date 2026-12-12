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

// 코드를 넣지 않고 비밀번호만으로 들어오면 이 공간(오돌 앱스 본부)으로 들어간다.
const DEFAULT_SPACE_CODE = String(process.env.HQ_DEFAULT_SPACE_CODE || 'C66Q42').trim().toUpperCase();

module.exports = withApi(async (req, res) => {
  if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed');

  const body = readBody(req);
  const askedCode = String(body.code || '').trim().toUpperCase().replace(/\s+/g, '');
  const code = askedCode || DEFAULT_SPACE_CODE;
  const password = String(body.password || '');
  if (!password) {
    throw new ApiError(400, 'invalid_input', askedCode ? '공간 코드와 비밀번호를 입력해 주세요.' : '비밀번호를 입력해 주세요.');
  }

  const rows = await db(`mailbox_spaces?code=eq.${encodeURIComponent(code)}&select=*&limit=1`);
  const space = rows && rows[0];
  if (!space || !verifyPassword(password, space.pass_hash)) {
    throw new ApiError(401, 'invalid_login', askedCode
      ? '공간 코드 또는 비밀번호가 맞지 않습니다.'
      : '비밀번호가 맞지 않습니다. 다시 확인해 주세요.');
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
