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
const mediaPaths = [];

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

  // ---- 비서 역할 수정 (PATCH) ----
  const listBefore = await call(`/api/rooms/${roomId}/participants`, { token: ownerToken });
  assert.equal(listBefore.status, 200, JSON.stringify(listBefore.data));
  assert.equal(listBefore.data.assistants.find((a) => a.id === a1.data.assistant.id).role, '일정·배포 담당');
  assert.ok(!JSON.stringify(listBefore.data).includes(a1.data.key), '열쇠 원문은 내려주지 않는다');
  ok('참가자 목록: 역할·열쇠 힌트');

  const patch = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, role: '  총괄, 릴스핀·삼국한턴 담당  ' },
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.data));
  assert.equal(patch.data.assistant.role, '총괄, 릴스핀·삼국한턴 담당');
  assert.equal(patch.data.assistant.name, '오돌');
  ok('비서 역할 수정: 앞뒤 공백 제거 후 저장', patch.data.assistant.role);

  const listAfter = await call(`/api/rooms/${roomId}/participants`, { token: ownerToken });
  assert.equal(listAfter.data.assistants.find((a) => a.id === a1.data.assistant.id).role, '총괄, 릴스핀·삼국한턴 담당');
  const roomAfter = await call(`/api/rooms/${roomId}`, { key: a1.data.key });
  assert.equal(roomAfter.data.assistants.find((a) => a.id === a1.data.assistant.id).role, '총괄, 릴스핀·삼국한턴 담당');
  ok('수정한 역할이 목록·비서 시점 방 정보에 바로 반영');

  const keyStillOk = await call(`/api/rooms/${roomId}/messages`, { key: a1.data.key });
  assert.equal(keyStillOk.status, 200);
  ok('역할 수정 후 기존 열쇠 유지');

  const emptyRole = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, role: '   ' },
  });
  assert.equal(emptyRole.status, 400, JSON.stringify(emptyRole.data));
  assert.equal(emptyRole.data.error, 'invalid_input');
  ok('빈 역할 400 거부', emptyRole.data.message);

  const longRole = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, role: '가'.repeat(120) },
  });
  assert.equal(longRole.status, 200);
  assert.equal(longRole.data.assistant.role.length, 80);
  ok('80자 초과 역할은 80자로 잘림');

  await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, role: '일정·배포 담당' },
  });

  const patchNoAuth = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', body: { assistantId: a1.data.assistant.id, role: '몰래' },
  });
  assert.equal(patchNoAuth.status, 401);
  const patchBot = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', key: a1.data.key, body: { assistantId: a1.data.assistant.id, role: '스스로' },
  });
  assert.equal(patchBot.status, 401);
  const patchGuest = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: invite, body: { assistantId: a1.data.assistant.id, role: '게스트가' },
  });
  assert.equal(patchGuest.status, 401);
  ok('무인증·비서 열쇠·게스트 초대의 역할 수정 401');

  const patchUnknown = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: '00000000-0000-4000-8000-000000000000', role: '없는 비서' },
  });
  assert.equal(patchUnknown.status, 404);
  const patchBadId = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { role: '아이디 없음' },
  });
  assert.equal(patchBadId.status, 400);
  ok('없는 비서 404, 비서 아이디 없음 400');

  // ---- 비서 현황판 (status: 2026-12-21) ----
  const boardDefault = await call(`/api/rooms/${roomId}/status`, { key: a1.data.key });
  assert.equal(boardDefault.status, 200, JSON.stringify(boardDefault.data));
  const b1 = boardDefault.data.assistants.find((a) => a.id === a1.data.assistant.id);
  assert.equal(b1.status, 'idle');
  assert.equal(b1.current_task, '');
  assert.equal(b1.quota_remaining, null);
  assert.equal(b1.check_interval, null);
  ok('현황판 기본값: 상태 대기·맡은 일 없음·한도 미입력·확인 주기 null');

  const ownerStatus = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', token: ownerToken,
    body: { assistantId: a1.data.assistant.id, status: 'working', current_task: '  릴스핀   점검\n배포  ', quota_remaining: 72 },
  });
  assert.equal(ownerStatus.status, 200, JSON.stringify(ownerStatus.data));
  assert.equal(ownerStatus.data.assistant.status, 'working');
  assert.equal(ownerStatus.data.assistant.current_task, '릴스핀 점검 배포');
  assert.equal(ownerStatus.data.assistant.quota_remaining, 72);
  assert.ok(ownerStatus.data.assistant.status_updated_at);
  ok('방장 현황 수정: 상태·맡은 일(공백 정리)·한도');

  const roomBoard = await call(`/api/rooms/${roomId}`, { key: a1.data.key });
  const b1info = roomBoard.data.assistants.find((a) => a.id === a1.data.assistant.id);
  assert.equal(b1info.status, 'working');
  assert.equal(b1info.quota_remaining, 72);
  const listBoard = await call(`/api/rooms/${roomId}/participants`, { token: ownerToken });
  assert.equal(listBoard.data.assistants.find((a) => a.id === a1.data.assistant.id).current_task, '릴스핀 점검 배포');
  const msgsBoard = await call(`/api/rooms/${roomId}/messages`, { key: a1.data.key });
  assert.equal(msgsBoard.data.assistants.find((a) => a.id === a1.data.assistant.id).status, 'working');
  ok('현황이 참가자·방 정보·메시지 응답에 반영');

  const partialStatus = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, status: 'exhausted' },
  });
  assert.equal(partialStatus.status, 200);
  assert.equal(partialStatus.data.assistant.status, 'exhausted');
  assert.equal(partialStatus.data.assistant.current_task, '릴스핀 점검 배포');
  assert.equal(partialStatus.data.assistant.quota_remaining, 72);
  ok('부분 수정: 상태만 바꾸면 맡은 일·한도 유지');

  const clearBoard = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, quota_remaining: null, current_task: '' },
  });
  assert.equal(clearBoard.status, 200);
  assert.equal(clearBoard.data.assistant.quota_remaining, null);
  assert.equal(clearBoard.data.assistant.current_task, '');
  ok('한도 비우기(null)·맡은 일 비우기');

  const selfStatus = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', key: a1.data.key, body: { status: 'working', current_task: '스스로 보고', quota_remaining: '35' },
  });
  assert.equal(selfStatus.status, 200, JSON.stringify(selfStatus.data));
  assert.equal(selfStatus.data.assistant.name, '오돌');
  assert.equal(selfStatus.data.assistant.status, 'working');
  assert.equal(selfStatus.data.assistant.quota_remaining, 35);
  ok('비서가 자기 열쇠로 자기 현황 수정');

  const selfRoom = await call(`/api/rooms/${roomId}`, { key: a1.data.key });
  assert.ok(selfRoom.data.assistants.find((a) => a.id === a1.data.assistant.id).last_seen);
  ok('비서가 현황을 바꾸면 최근 활동 시간도 갱신');

  const selfOther = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', key: a1.data.key, body: { assistantId: a2.data.assistant.id, status: 'idle' },
  });
  assert.equal(selfOther.status, 403);
  ok('비서가 다른 비서 현황은 못 바꿈(403)');

  const noAuthStatus = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', body: { assistantId: a1.data.assistant.id, status: 'idle' } });
  assert.equal(noAuthStatus.status, 401);
  const guestStatus = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: invite, body: { assistantId: a1.data.assistant.id, status: 'idle' } });
  assert.equal(guestStatus.status, 401);
  const guestGetStatus = await call(`/api/rooms/${roomId}/status`, { token: invite });
  assert.equal(guestGetStatus.status, 200);
  ok('무인증·게스트 401, 게스트는 현황 읽기 가능');

  const badStatus = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, status: 'sleeping' } });
  assert.equal(badStatus.status, 400);
  assert.equal(badStatus.data.error, 'invalid_status');
  const badQuotaHigh = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, quota_remaining: 101 } });
  assert.equal(badQuotaHigh.status, 400);
  const badQuotaLow = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, quota_remaining: -1 } });
  assert.equal(badQuotaLow.status, 400);
  const badQuotaText = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, quota_remaining: 'abc' } });
  assert.equal(badQuotaText.status, 400);
  const badQuotaFloat = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, quota_remaining: 12.5 } });
  assert.equal(badQuotaFloat.status, 400);
  ok('잘못된 상태 400, 한도 범위 밖·숫자 아님·소수 400');

  const longTask = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, current_task: '가'.repeat(200) } });
  assert.equal(longTask.status, 200);
  assert.equal(longTask.data.assistant.current_task.length, 120);
  ok('맡은 일 120자 제한');

  // ---- 확인 주기 check_interval (2026-12-23) ----
  const intervalDefault = await call(`/api/rooms/${roomId}/participants`, { token: ownerToken });
  assert.equal(intervalDefault.data.assistants.find((a) => a.id === a1.data.assistant.id).check_interval, null);
  ok('확인 주기 기본값 null(미확인)');

  const intervalViaParticipants = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken,
    body: { assistantId: a1.data.assistant.id, check_interval: '  5분  ' },
  });
  assert.equal(intervalViaParticipants.status, 200, JSON.stringify(intervalViaParticipants.data));
  assert.equal(intervalViaParticipants.data.assistant.check_interval, '5분');
  assert.equal(intervalViaParticipants.data.assistant.role, '일정·배포 담당');
  ok('참가자 PATCH: 확인 주기만 수정(역할 유지)');

  const listInterval1 = await call(`/api/rooms/${roomId}/participants`, { token: ownerToken });
  assert.equal(listInterval1.data.assistants.find((a) => a.id === a1.data.assistant.id).check_interval, '5분');
  const roomInterval = await call(`/api/rooms/${roomId}`, { key: a1.data.key });
  assert.equal(roomInterval.data.assistants.find((a) => a.id === a1.data.assistant.id).check_interval, '5분');
  const msgsInterval = await call(`/api/rooms/${roomId}/messages`, { key: a1.data.key });
  assert.equal(msgsInterval.data.assistants.find((a) => a.id === a1.data.assistant.id).check_interval, '5분');
  const statusInterval = await call(`/api/rooms/${roomId}/status`, { token: invite });
  assert.equal(statusInterval.data.assistants.find((a) => a.id === a1.data.assistant.id).check_interval, '5분');
  ok('확인 주기가 참가자·방 정보·메시지·현황 응답에 반영');

  const bothInterval = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, role: '일정·배포 담당', check_interval: '  15분 ' },
  });
  assert.equal(bothInterval.data.assistant.role, '일정·배포 담당');
  assert.equal(bothInterval.data.assistant.check_interval, '15분');
  ok('참가자 PATCH: 역할과 확인 주기 함께 저장');

  const longInterval = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, check_interval: '가'.repeat(50) },
  });
  assert.equal(longInterval.status, 200);
  assert.equal(longInterval.data.assistant.check_interval.length, 30);
  ok('확인 주기 30자 제한');

  const selfInterval = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', key: a1.data.key, body: { check_interval: '10초' },
  });
  assert.equal(selfInterval.status, 200, JSON.stringify(selfInterval.data));
  assert.equal(selfInterval.data.assistant.check_interval, '10초');
  ok('비서가 자기 열쇠로 확인 주기 수정');

  const selfIntervalOther = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', key: a1.data.key, body: { assistantId: a2.data.assistant.id, check_interval: '1분' },
  });
  assert.equal(selfIntervalOther.status, 403);
  ok('비서는 다른 비서 확인 주기 수정 403');

  const adminIntervalStatus = await call(`/api/rooms/${roomId}/status`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a2.data.assistant.id, check_interval: '15분' },
  });
  assert.equal(adminIntervalStatus.status, 200);
  assert.equal(adminIntervalStatus.data.assistant.check_interval, '15분');
  ok('방장이 현황 API로 확인 주기 수정');

  const clearInterval = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, check_interval: '' },
  });
  assert.equal(clearInterval.status, 200);
  assert.equal(clearInterval.data.assistant.check_interval, null);
  ok('빈 확인 주기는 null(미확인)로 비우기');

  const intervalPatchNoAuth = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', body: { assistantId: a1.data.assistant.id, check_interval: '5분' },
  });
  assert.equal(intervalPatchNoAuth.status, 401);
  const intervalPatchEmpty = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id },
  });
  assert.equal(intervalPatchEmpty.status, 400);
  const intervalPatchGuest = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: invite, body: { assistantId: a1.data.assistant.id, check_interval: '5분' },
  });
  assert.equal(intervalPatchGuest.status, 401);
  ok('확인 주기 수정 무인증·게스트 401, 바꿀 값 없음 400');

  const addInterval = await call(`/api/rooms/${roomId}/participants`, {
    method: 'POST', token: ownerToken, body: { name: '키링', role: '마케팅', check_interval: '10초' },
  });
  assert.equal(addInterval.status, 201, JSON.stringify(addInterval.data));
  assert.equal(addInterval.data.assistant.check_interval, '10초');
  ok('비서 추가 시 확인 주기 함께 저장', addInterval.data.assistant.check_interval);
  const delInterval = await call(`/api/rooms/${roomId}/participants?assistantId=${addInterval.data.assistant.id}`, { method: 'DELETE', token: ownerToken });
  assert.equal(delInterval.status, 200);
  await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a2.data.assistant.id, check_interval: null },
  });

  const emptyUpdate = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id } });
  assert.equal(emptyUpdate.status, 400);
  assert.equal(emptyUpdate.data.error, 'empty_update');
  const noAssistant = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { status: 'idle' } });
  assert.equal(noAssistant.status, 400);
  const unknownAssistant = await call(`/api/rooms/${roomId}/status`, { method: 'PATCH', token: ownerToken, body: { assistantId: '00000000-0000-4000-8000-000000000000', status: 'idle' } });
  assert.equal(unknownAssistant.status, 404);
  ok('빈 수정 400, 비서 아이디 없음 400, 없는 비서 404');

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

  // 코드 없이 비밀번호만 — 기본 공간(오돌 앱스 본부)으로 들어간다
  const noCodeEmpty = await call('/api/login', { method: 'POST', body: {} });
  assert.equal(noCodeEmpty.status, 400);
  assert.equal(noCodeEmpty.data.error, 'invalid_input');
  assert.ok(!/공간 코드/.test(noCodeEmpty.data.message), noCodeEmpty.data.message);
  ok('코드 없이 빈 비밀번호: 비밀번호만 안내', noCodeEmpty.data.message);

  const noCodeWrong = await call('/api/login', { method: 'POST', body: { password: 'not-the-password' } });
  assert.equal(noCodeWrong.status, 401);
  assert.equal(noCodeWrong.data.error, 'invalid_login');
  assert.ok(/비밀번호가 맞지 않습니다/.test(noCodeWrong.data.message), noCodeWrong.data.message);
  assert.ok(!/공간 코드/.test(noCodeWrong.data.message), noCodeWrong.data.message);
  ok('코드 없이 틀린 비밀번호: 코드 문구 없이 안내', noCodeWrong.data.message);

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

  // ---- 사진·영상 첨부 (2026-12-06) ----
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

  // ---- 비서 프로필 사진 (2026-12-16) ----
  const avatarBefore = await call(`/api/rooms/${roomId}/participants`, { token: ownerToken });
  assert.equal(avatarBefore.data.assistants.every((a) => a.avatar_url === null), true, JSON.stringify(avatarBefore.data.assistants));
  ok('사진이 없으면 avatar_url 은 null(이니셜 배지)');

  const avatarUpload = async (assistantId, opts = {}) => fetch(`${BASE}/api/rooms/${roomId}/avatars?assistantId=${assistantId}`, {
    method: opts.method || 'POST',
    headers: {
      ...(opts.type ? { 'Content-Type': opts.type } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.key ? { 'X-Mailbox-Key': opts.key } : {}),
    },
    body: opts.body === undefined ? undefined : opts.body,
  });

  const upAvatar = await avatarUpload(a1.data.assistant.id, { type: 'image/png', token: ownerToken, body: png });
  const upAvatarData = await upAvatar.json();
  assert.equal(upAvatar.status, 200, JSON.stringify(upAvatarData));
  assert.match(upAvatarData.assistant.avatar_url, /\/api\/rooms\/[0-9a-f-]{36}\/media\?a=avatars%2F[0-9a-f-]{36}-[a-z0-9]{8}\.png$/);
  assert.equal(upAvatarData.assistant.name, '오돌');
  const avatarRel = decodeURIComponent(upAvatarData.assistant.avatar_url.split('?a=')[1]);
  assert.match(avatarRel, /^avatars\/[0-9a-f-]{36}-[a-z0-9]{8}\.png$/);
  mediaPaths.push(`rooms/${roomId}/${avatarRel}`);
  ok('방장이 비서 사진 올리기(200)', avatarRel);

  const listAvatar = await call(`/api/rooms/${roomId}/participants`, { token: ownerToken });
  assert.ok(listAvatar.data.assistants.find((a) => a.id === a1.data.assistant.id).avatar_url.startsWith('/api/rooms/'), '참가자 목록에 사진');
  const roomAvatar = await call(`/api/rooms/${roomId}`, { key: a1.data.key });
  assert.ok(roomAvatar.data.assistants.find((a) => a.id === a1.data.assistant.id).avatar_url, '방 정보에 사진');
  const msgsAvatar = await call(`/api/rooms/${roomId}/messages`, { key: a1.data.key });
  assert.ok(msgsAvatar.data.assistants.find((a) => a.id === a1.data.assistant.id).avatar_url, '메시지 응답에 사진');
  ok('사진 주소가 참가자·방 정보·메시지 응답에 함께 내려옴');

  const avatarMedia = await fetch(`${BASE}${upAvatarData.assistant.avatar_url}&token=${encodeURIComponent(ownerToken)}`, { redirect: 'manual' });
  assert.equal(avatarMedia.status, 302);
  const avatarBytes = await fetch(avatarMedia.headers.get('location') || '');
  assert.equal(avatarBytes.status, 200);
  assert.equal((await avatarBytes.arrayBuffer()).byteLength, png.length);
  ok('사진은 방 열쇠를 붙여야 서명 URL로 넘겨줌(바이트 일치)');

  const avatarNoAuth = await fetch(`${BASE}${upAvatarData.assistant.avatar_url}`, { redirect: 'manual' });
  assert.equal(avatarNoAuth.status, 401);
  const avatarEscape = await fetch(`${BASE}/api/rooms/${roomId}/media?a=${encodeURIComponent('avatars/../secret.png')}&token=${encodeURIComponent(ownerToken)}`, { redirect: 'manual' });
  assert.equal(avatarEscape.status, 400);
  const avatarWrongName = await fetch(`${BASE}/api/rooms/${roomId}/media?a=${encodeURIComponent('avatars/etc/passwd.png')}&token=${encodeURIComponent(ownerToken)}`, { redirect: 'manual' });
  assert.equal(avatarWrongName.status, 400);
  ok('사진 무인증 401, 경로 이탈·다른 형식 400');

  const avatarGuest = await avatarUpload(a1.data.assistant.id, { type: 'image/png', token: invite, body: png });
  assert.equal(avatarGuest.status, 401);
  const avatarBot = await avatarUpload(a1.data.assistant.id, { type: 'image/png', key: a1.data.key, body: png });
  assert.equal(avatarBot.status, 401);
  const avatarAnon = await avatarUpload(a1.data.assistant.id, { type: 'image/png', body: png });
  assert.equal(avatarAnon.status, 401);
  ok('게스트·비서·무인증은 사진 변경 401');

  const avatarSvg = await avatarUpload(a1.data.assistant.id, { type: 'image/svg+xml', token: ownerToken, body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
  assert.equal(avatarSvg.status, 400);
  const avatarFake = await avatarUpload(a1.data.assistant.id, { type: 'image/png', token: ownerToken, body: Buffer.from('this is definitely not a png') });
  assert.equal(avatarFake.status, 400);
  assert.equal((await avatarFake.json()).error, 'invalid_image');
  ok('SVG·사진이 아닌 파일 400');

  const avatarUnknown = await avatarUpload('00000000-0000-4000-8000-000000000000', { type: 'image/png', token: ownerToken, body: png });
  assert.equal(avatarUnknown.status, 404);
  const avatarNoId = await avatarUpload('', { type: 'image/png', token: ownerToken, body: png });
  assert.equal(avatarNoId.status, 400);
  ok('없는 비서 404·비서 아이디 없음 400');

  const roleKeepAvatar = await call(`/api/rooms/${roomId}/participants`, {
    method: 'PATCH', token: ownerToken, body: { assistantId: a1.data.assistant.id, role: '총괄, 릴스핀·삼국한턴 담당' },
  });
  assert.equal(roleKeepAvatar.data.assistant.avatar_url, upAvatarData.assistant.avatar_url);
  ok('역할을 고쳐도 사진은 그대로');

  const avatarDel = await avatarUpload(a1.data.assistant.id, { method: 'DELETE', token: ownerToken });
  const avatarDelData = await avatarDel.json();
  assert.equal(avatarDel.status, 200, JSON.stringify(avatarDelData));
  assert.equal(avatarDelData.assistant.avatar_url, null);
  const avatarGone = await fetch(`${BASE}${upAvatarData.assistant.avatar_url}&token=${encodeURIComponent(ownerToken)}`, { redirect: 'manual' });
  assert.equal(avatarGone.status, 404);
  ok('사진 지우기: avatar_url null·스토리지 파일도 삭제(404)');

  const ticket = await call(`/api/rooms/${roomId}/upload`, {
    method: 'POST', token: ownerToken,
    body: { filename: '검증 사진.png', content_type: 'image/png', size: png.length },
  });
  assert.equal(ticket.status, 201, JSON.stringify(ticket.data));
  assert.ok(ticket.data.upload.url.includes('/storage/v1/object/upload/sign/mailbox-media/rooms/'));
  assert.equal(ticket.data.upload.method, 'PUT');
  assert.equal(ticket.data.upload.headers['Content-Type'], 'image/png');
  assert.ok(ticket.data.attachment.path.startsWith(`rooms/${roomId}/`));
  assert.equal(ticket.data.attachment.kind, 'image');
  ok('사진 업로드 티켓 발급(방장)');

  const put = await fetch(ticket.data.upload.url, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: png });
  assert.equal(put.status, 200, await put.text());
  ok('서명 URL로 스토리지에 직접 업로드');

  const mediaMsg = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST', key: a1.data.key,
    body: { text: '', attachments: [{ path: ticket.data.attachment.path, name: '검증 사진.png', type: 'image/png' }] },
  });
  assert.equal(mediaMsg.status, 201, JSON.stringify(mediaMsg.data));
  assert.equal(mediaMsg.data.message.text, '');
  assert.equal(mediaMsg.data.message.attachments.length, 1);
  assert.equal(mediaMsg.data.message.attachments[0].kind, 'image');
  assert.equal(mediaMsg.data.message.attachments[0].size, png.length);
  assert.equal(mediaMsg.data.message.attachments[0].name, '검증 사진.png');
  ok('비서가 사진만 있는 글 올리기(201)');
  const attFile = mediaMsg.data.message.attachments[0].id;
  mediaPaths.push(ticket.data.attachment.path);

  const mediaRes = await fetch(`${BASE}/api/rooms/${roomId}/media?a=${encodeURIComponent(attFile)}&token=${encodeURIComponent(ownerToken)}`, { redirect: 'manual' });
  assert.equal(mediaRes.status, 302);
  const loc = mediaRes.headers.get('location') || '';
  assert.ok(loc.includes('/storage/v1/object/sign/mailbox-media/'), loc);
  const dl = await fetch(loc);
  assert.equal(dl.status, 200);
  assert.equal((await dl.arrayBuffer()).byteLength, png.length);
  ok('첨부 파일: 방 열쇠로 서명 URL 리다이렉트 + 실제 바이트');

  const mediaNoAuth = await fetch(`${BASE}/api/rooms/${roomId}/media?a=${encodeURIComponent(attFile)}`, { redirect: 'manual' });
  assert.equal(mediaNoAuth.status, 401);
  const mediaBadKey = await fetch(`${BASE}/api/rooms/${roomId}/media?a=${encodeURIComponent(attFile)}&key=mbx_wrong_key`, { redirect: 'manual' });
  assert.equal(mediaBadKey.status, 401);
  ok('첨부 파일 무인증·잘못된 키 401');

  const mediaBot = await fetch(`${BASE}/api/rooms/${roomId}/media?a=${encodeURIComponent(attFile)}`, { headers: { 'X-Mailbox-Key': a1.data.key }, redirect: 'manual' });
  assert.equal(mediaBot.status, 302);
  ok('비서 키로도 첨부 읽기');

  const dlRes = await fetch(`${BASE}/api/rooms/${roomId}/media?a=${encodeURIComponent(attFile)}&dl=${encodeURIComponent('검증 사진.png')}&token=${encodeURIComponent(ownerToken)}`, { redirect: 'manual' });
  assert.equal(dlRes.status, 302);
  const dlLoc = dlRes.headers.get('location') || '';
  assert.ok(dlLoc.includes('download='), dlLoc);
  const dlFile = await fetch(dlLoc);
  assert.equal(dlFile.status, 200);
  assert.match(dlFile.headers.get('content-disposition') || '', /attachment/);
  ok('첨부 저장(dl) — Content-Disposition attachment');

  const badPath = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST', token: ownerToken,
    body: { text: 'x', attachments: [{ path: `rooms/00000000-0000-0000-0000-000000000000/${attFile}` }] },
  });
  assert.equal(badPath.status, 400);
  const missing = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST', token: ownerToken,
    body: { text: 'x', attachments: [{ path: `rooms/${roomId}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png` }] },
  });
  assert.equal(missing.status, 400);
  ok('다른 방 경로·없는 파일 400');

  const badType = await call(`/api/rooms/${roomId}/upload`, { method: 'POST', token: ownerToken, body: { filename: 'a.txt', content_type: 'text/plain', size: 10 } });
  assert.equal(badType.status, 400);
  ok('사진이 아닌 업로드 400');

  // 2026-12-30 영상 업로드 전면 차단 — MIME·확장자 모두 같은 안내로 400
  const VIDEO_BLOCKED = '본부 방에는 영상 파일을 업로드할 수 없습니다. 유튜브 등 외부 링크로 공유해 주세요.';
  for (const body of [
    { filename: 'clip.mp4', content_type: 'video/mp4', size: 1000 },
    { filename: 'clip.mov', content_type: 'video/quicktime', size: 1000 },
    { filename: 'clip.webm', content_type: 'video/webm', size: 1000 },
    { filename: 'clip.m4v', content_type: 'video/x-m4v', size: 1000 },
    { filename: 'clip.mkv', content_type: 'video/x-matroska', size: 1000 },
    { filename: 'clip.avi', content_type: 'application/octet-stream', size: 1000 },
    { filename: 'clip.mp4', content_type: 'image/png', size: 1000 },
  ]) {
    const res = await call(`/api/rooms/${roomId}/upload`, { method: 'POST', token: ownerToken, body });
    assert.equal(res.status, 400, `${body.filename} ${body.content_type}`);
    assert.equal(res.data.error, 'video_not_allowed');
    assert.equal(res.data.message, VIDEO_BLOCKED);
  }
  ok('영상 업로드 티켓 400 (video/* · 영상 확장자 전부 거부)');

  for (const [name, type] of [['clip.mp4', 'video/mp4'], ['clip.mov', 'video/quicktime'], ['clip.mp4', 'image/png'], ['clip.avi', 'image/jpeg']]) {
    const res = await fetch(`${BASE}/api/rooms/${roomId}/upload?filename=${encodeURIComponent(name)}`, {
      method: 'POST', headers: { 'Content-Type': type, 'X-Mailbox-Key': a1.data.key }, body: png,
    });
    const data = await res.json();
    assert.equal(res.status, 400, `${name} ${type}`);
    assert.equal(data.error, 'video_not_allowed');
    assert.equal(data.message, VIDEO_BLOCKED);
  }
  ok('영상 한 번 업로드(바이너리) 400 — 저장 전 차단');

  for (const att of [
    { path: `rooms/${roomId}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.mp4`, name: 'clip.mp4', type: 'video/mp4' },
    { path: `rooms/${roomId}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.mp4`, name: 'clip.mp4', type: 'image/png' },
    { path: `rooms/${roomId}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png`, name: 'clip.mov', type: 'video/quicktime' },
  ]) {
    const res = await call(`/api/rooms/${roomId}/messages`, { method: 'POST', token: ownerToken, body: { text: '', attachments: [att] } });
    assert.equal(res.status, 400, JSON.stringify(att));
    assert.equal(res.data.error, 'video_not_allowed');
    assert.equal(res.data.message, VIDEO_BLOCKED);
  }
  ok('영상 첨부 메시지 400 — 스토리지 조회 전 차단');

  const direct = await fetch(`${BASE}/api/rooms/${roomId}/upload?filename=${encodeURIComponent('작은 사진.png')}`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Mailbox-Key': a1.data.key }, body: png,
  });
  const directData = await direct.json();
  assert.equal(direct.status, 201, JSON.stringify(directData));
  assert.equal(directData.attachment.kind, 'image');
  assert.equal(directData.attachment.size, png.length);
  mediaPaths.push(directData.attachment.path);
  ok('한 번 업로드(바이너리 본문) — 비서 키');

  const replyMsg = await call(`/api/rooms/${roomId}/messages`, {
    method: 'POST', token: sessionToken, body: { text: '사진 잘 봤어요', reply_to: mediaMsg.data.message.id },
  });
  assert.equal(replyMsg.status, 201);
  assert.equal(replyMsg.data.message.reply_preview.author, '오돌');
  assert.equal(replyMsg.data.message.reply_preview.kind, 'image');
  const listWithReply = await call(`/api/rooms/${roomId}/messages`, { key: a1.data.key });
  const found = listWithReply.data.messages.find((m) => m.id === replyMsg.data.message.id);
  assert.ok(found && found.reply_preview, 'reply_preview missing');
  assert.equal(found.reply_preview.kind, 'image');
  ok('답장 원문 요약(reply_preview) 포함');

  // 최근 100개 제한: 기본 조회는 오래된 글이 아니라 방의 최신 글부터 돌려준다
  const listAll = await call(`/api/rooms/${roomId}/messages`, { key: a1.data.key });
  const allIds = listAll.data.messages.map((m) => m.id);
  assert.deepEqual(allIds, [...allIds].sort((a, b) => a - b), '메시지는 오래된 순');
  assert.equal(listAll.data.latest_id, allIds[allIds.length - 1]);
  assert.equal(listAll.data.first_id, allIds[0]);
  ok('기본 조회: 오래된 순 정렬·first_id·latest_id', `#${allIds[0]}~#${allIds[allIds.length - 1]}`);

  const tailTwo = await call(`/api/rooms/${roomId}/messages?limit=2`, { key: a1.data.key });
  assert.deepEqual(tailTwo.data.messages.map((m) => m.id), allIds.slice(-2));
  assert.equal(tailTwo.data.latest_id, allIds[allIds.length - 1]);
  assert.equal(tailTwo.data.has_older, true);
  ok('limit=2 기본 조회: 최신 2개 + has_older');

  const olderTwo = await call(`/api/rooms/${roomId}/messages?limit=2&before=${tailTwo.data.messages[0].id}`, { key: a1.data.key });
  assert.deepEqual(olderTwo.data.messages.map((m) => m.id), allIds.slice(-4, -2));
  assert.equal(olderTwo.data.first_id, allIds[allIds.length - 4]);
  ok('before: 그 앞 2개(오래된 순)');

  const headTwo = await call(`/api/rooms/${roomId}/messages?limit=2&before=${allIds[0]}`, { key: a1.data.key });
  assert.deepEqual(headTwo.data.messages, []);
  assert.equal(headTwo.data.has_older, false);
  ok('첫 글보다 앞: 빈 목록 + has_older false');

} catch (err) {
  fail('예상치 못한 실패', err);
} finally {
  if (mediaPaths.length) {
    await fetch(`${env.SUPABASE_URL}/storage/v1/object/mailbox-media`, {
      method: 'DELETE',
      headers: {
        apikey: env.SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prefixes: mediaPaths }),
    }).catch(() => null);
  }
  if (spaceId) await dbDelete('mailbox_spaces', `id=eq.${spaceId}`);
  server.kill();
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n결과: ${passed}/${results.length} 통과`);
  if (passed !== results.length) process.exitCode = 1;
}
