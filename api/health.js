'use strict';

const { db, sendJson, withApi } = require('./_lib');

module.exports = withApi(async (req, res) => {
  const started = Date.now();
  const rows = await db('mailbox_spaces?select=id&limit=1');
  return sendJson(res, 200, {
    ok: true,
    service: 'odol-apps-hq',
    name: '오돌 앱스 본부',
    db: 'ok',
    latency_ms: Date.now() - started,
    sample_readable: Array.isArray(rows),
  });
});
