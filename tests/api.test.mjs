// API E2E 테스트 — 실제 Supabase에 mailbox_ 테이블로 붙어서 돕니다.
// 실행: node tests/api.test.mjs  (테스트가 만든 공간은 마지막에 지웁니다)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const envPath = process.env.HQ_ENV_FILE || path.resolve(root, '../.secrets-hq/env.json');
const env = JSON.parse(fs.readFileSync(envPath, 'utf8'));
const PORT = Number(process.env.HQ_TEST_PORT || 8792);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, extra = '') { results.push({ name, pass: true, extra }); console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ''}`); }
function fail(name, err) { results.push({ name, pass: false, extra: err.message }); console.log(`  ✗ ${name} — ${err.message}`); }

async function call(pathname, { method = 'GET', body, token, key } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['X-Mailbox-Key'] = key;
  const res = await fetch(`${BASE}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function dbDelete(table, filter) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: 'DELETE',
    headers: {
      apikey: env.SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
    },
  });
  return res.status;
}

const server = spawn(process.execPath, [path.join(root, 'tests/dev-server.mjs'), String(PORT)], {
  env: { ...process.env, HQ_ENV_FILE: envPath },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', () => {});
server.stderr.on('data', (chunk) => process.stderr.write(chunk));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 40; i += 1) {
  try {
    const res = await fetch(`${BASE}/api/health`);
    if (res.ok) break;
  } catch { /* 재시도 */ }
  await sleep(150);
}

let spaceId = null;

try {
  console.log('\n오돌 앱스 본부 API 테스트');
  const health = await call('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.db, 'ok');
  ok('health: DB 연결 확인', `${health.data.latency_ms}ms`);

  // 공간 만들기
  const created = await call('/api/spaces', {
    method: 'POST',
    body: { name: '테스트 공간', ownerName: '상훈', password: 'test1234' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.space.name, '테스트 공간');
  assert.match(created.data.space.code, /^[A-Z2-9]{6}$/);
  assert.ok(created.data.ownerToken.startsWith('own_'));
  spaceId = created.data.space.id;
  const ownerToken = created.data.ownerToken;
  ok('공간 생성', `코드 ${created.data.space.code}`);

  // 짧은 비밀번호 거부
  const weak = await call('/api/spaces', { method: 'POST', body: { name: 'x', ownerName: 'y', password: '1' } });
  assert.equal(weak.status, 400);
  ok('짧은 비밀번호 400 거부');

  // 방 만들기
  const roomRes = await call(`/api/spaces/${spaceId}/rooms`, {
    method: 'POST',
    token: ownerToken,
    body: { name: '배포 점검방', purpose: '오돌과 오돌2가 함께 보는 방' },
  });
  assert.equal(roomRes.status, 201, JSON.stringify(roomRes.data));
  const roomId = roomRes.data.room.id;
  const invite = roomRes.data.room.invite_code;
  ok('방 생성', roomRes.data.room.name);

  const roomsList = await call(`/api/spaces/${spaceId}/rooms`, { token: ownerToken });
  assert.equal(roomsList.status, 200);
  assert.equal(roomsList.data.rooms.length, 1);
  assert.equal(roomsList.data.rooms[0].last_message, null);
  ok('방 목록 조회');

  const noAuthRooms = await call(`/api/spaces/${spaceId}/rooms`);
  assert.equal(noAuthRooms.status, 401);
  ok('방장 열쇠 없이 방 목록 401');

  // 비서 2명 추가
  const a1 = await call(`/api/rooms/${roomId}/participants`, { method: 'POST', token: ownerToken, body: { name: '오돌', role: '일정·배포 담당' } });
  assert.equal(a1.status, 201, JSON.stringify(a1.data));
  assert.ok(a1.data.key.startsWith('mbx_'));
  const a2 = await call(`/api/rooms/${roomId}/participants`, { method: 'POST', token: ownerToken, body: { name: '오돌2', role: '앱 피드백 담당' } });
  assert.equal(a2.status, 201);
  ok('비서 참가자 발급', `오돌 ${a1.data.assistant.key_hint} / 오돌2 ${a2.data.assistant.key_hint}`);

  const dup = await call(`/api/rooms/${roomId}/participants`, { method: 'POST', token: ownerToken, body: { name: '오돌' } });
  assert.equal(dup.status, 409);
  ok('같은 이름 비서 409 거부');

  // 비서용 GET (헤더)
  const botGet = await call(`/api/rooms/${roomId}/messages`, { key: a1.data.key });
  assert.equal(botGet.status, 200, JSON.stringify(botGet.data));
  assert.equal(botGet.data.room.name, '배포 점검방');
  assert.deepEqual(botGet.data.messages, []);
  assert.equal(botGet.data.viewer.kind, 'assistant');
  ok('비서 GET: 방 이름·빈 목록');

  // 비서용 POST
  const botPost = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST',
    key: a1.data.key,
    body: { text: '@상훈 배포 점검 결과를 정리했어요.' },
  });
  assert.equal(botPost.status, 201, JSON.stringify(botPost.data));
  assert.equal(botPost.data.message.author, '오돌');
  assert.equal(botPost.data.message.is_bot, true);
  const botMsgId = botPost.data.message.id;
  ok('비서 POST: 작성자·비서 표시', `id ${botMsgId}`);

  // 사람(세션 로그인) 답장
  const login = await call('/api/login', { method: 'POST', body: { code: created.data.space.code, password: 'test1234' } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const sessionToken = login.data.sessionToken;
  ok('비밀번호 로그인 세션 발급');

  const wrong = await call('/api/login', { method: 'POST', body: { code: created.data.space.code, password: 'nope' } });
  assert.equal(wrong.status, 401);
  ok('틀린 비밀번호 401');

  const humanPost = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST',
    token: sessionToken,
    body: { text: '오돌아 고마워', reply_to: botMsgId },
  });
  assert.equal(humanPost.status, 201, JSON.stringify(humanPost.data));
  assert.equal(humanPost.data.message.author, '상훈');
  assert.equal(humanPost.data.message.is_bot, false);
  assert.equal(humanPost.data.message.reply_to, botMsgId);
  ok('사람 답장(reply_to) 등록');

  // after 필터
  const afterGet = await call(`/api/rooms/${roomId}/messages?after=${botMsgId}`, { key: a1.data.key });
  assert.equal(afterGet.status, 200);
  assert.equal(afterGet.data.messages.length, 1);
  assert.equal(afterGet.data.messages[0].text, '오돌아 고마워');
  ok('after 이후 글만 반환');

  // ?key= 쿼리 인증
  const queryKey = await call(`/api/rooms/${roomId}/messages?key=${encodeURIComponent(a2.data.key)}`);
  assert.equal(queryKey.status, 200);
  assert.equal(queryKey.data.viewer.name, '오돌2');
  ok('?key= 쿼리 인증');

  // 잘못된 키 / 무인증
  const badKey = await call(`/api/rooms/${roomId}/messages`, { key: 'mbx_invalid_invalid_invalid' });
  assert.equal(badKey.status, 401);
  const none = await call(`/api/rooms/${roomId}/messages`);
  assert.equal(none.status, 401);
  ok('잘못된 키·무인증 401');

  // 초대(게스트)
  const guestGet = await call(`/api/rooms/${roomId}`, { token: invite });
  assert.equal(guestGet.status, 200);
  assert.equal(guestGet.data.viewer.kind, 'guest');
  assert.equal(guestGet.data.assistants.length, 2);
  assert.ok(!JSON.stringify(guestGet.data).includes(a1.data.key));
  ok('초대 링크로 게스트 열람, 키 미노출');

  const guestNoName = await call(`/api/rooms/${roomId}/messages`, { method: 'POST', token: invite, body: { text: '이름 없이' } });
  assert.equal(guestNoName.status, 400);
  const guestPost = await call(`/api/rooms/${roomId}/messages`, { method: 'POST', token: invite, body: { text: '게스트로 한마디', name: '친구' } });
  assert.equal(guestPost.status, 201, JSON.stringify(guestPost.data));
  assert.equal(guestPost.data.message.author, '친구');
  ok('게스트 글: 이름 필수, 등록 성공');

  const guestRelay = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST', token: invite, body: { text: '대신', name: '친구', as: a1.data.assistant.id },
  });
  assert.equal(guestRelay.status, 403);
  ok('게스트의 비서 사칭 403');

  // 방장이 비서 답 대신 올리기
  const relay = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST', token: ownerToken, body: { text: '오돌2가 대신 전해요: 확인했습니다.', as: a2.data.assistant.id, relayed_by: '상훈' },
  });
  assert.equal(relay.status, 201, JSON.stringify(relay.data));
  assert.equal(relay.data.message.author, '오돌2');
  assert.equal(relay.data.message.is_bot, true);
  assert.equal(relay.data.message.relayed_by, '상훈');
  ok('사람이 대신 올림: 비서 이름 + 대신 올림 표시');

  // 방장 화면용 방 정보
  const roomInfo = await call(`/api/rooms/${roomId}`, { token: ownerToken });
  assert.equal(roomInfo.data.viewer.canManage, true);
  assert.equal(roomInfo.data.room.invite_code, invite);
  ok('방장 방 정보·초대 코드');

  // 참가자 삭제 후 키 무효
  const del = await call(`/api/rooms/${roomId}/participants?assistantId=${a2.data.assistant.id}`, { method: 'DELETE', token: ownerToken });
  assert.equal(del.status, 200);
  const deadKey = await call(`/api/rooms/${roomId}/messages`, { key: a2.data.key });
  assert.equal(deadKey.status, 401);
  ok('참가자 삭제 후 키 401');

  // 긴 글 제한
  const long = await call(`/api/rooms/${roomId}/messages`, { method: 'POST', key: a1.data.key, body: { text: '가'.repeat(4001) } });
  assert.equal(long.status, 201);
  assert.equal(long.data.message.text.length, 4000);
  ok('4000자 제한');

} catch (err) {
  fail('예상치 못한 실패', err);
} finally {
  if (spaceId) await dbDelete('mailbox_spaces', `id=eq.${spaceId}`);
  server.kill();
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n결과: ${passed}/${results.length} 통과`);
  if (passed !== results.length) process.exitCode = 1;
}
