'use strict';

const {
  ApiError,
  db,
  randomToken,
  randomCode,
  sha256,
  hashPassword,
  requireText,
  sendJson,
  readBody,
  withApi,
} = require('./_lib');

module.exports = withApi(async (req, res) => {
  if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed');

  const body = readBody(req);
  const name = requireText(body.name, { field: '공간 이름', min: 1, max: 40 });
  const ownerName = requireText(body.ownerName, { field: '내 이름', min: 1, max: 20 });
  const password = String(body.password || '');
  if (password.length < 4) throw new ApiError(400, 'invalid_password', '비밀번호는 4자 이상으로 정해 주세요.');

  const ownerToken = randomToken('own', 24);

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const code = randomCode(6);
    try {
      const rows = await db('mailbox_spaces', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          name,
          code,
          pass_hash: hashPassword(password),
          owner_hash: sha256(ownerToken),
          owner_name: ownerName,
        },
      });
      const space = rows[0];
      return sendJson(res, 201, {
        ok: true,
        space: { id: space.id, name: space.name, code: space.code },
        ownerToken,
        ownerName,
      });
    } catch (err) {
      const duplicate = err.dbStatus === 409 || /duplicate key/i.test(err.message || '');
      if (!duplicate) throw err;
    }
  }
  throw new ApiError(500, 'code_exhausted', '공간 코드를 만들지 못했습니다. 다시 시도해 주세요.');
});
