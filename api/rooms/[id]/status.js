'use strict';

const {
  ApiError,
  db,
  cleanText,
  sendJson,
  readBody,
  withApi,
  getRoom,
  listAssistants,
  resolveHuman,
  resolveAssistant,
  publicAssistant,
  parseCheckInterval,
  ASSISTANT_STATUSES,
  ASSISTANT_TASK_MAX,
} = require('../../_lib');

/**
 * 비서 현황판 — 비서별 상태(작업 중·대기·한도 소진) · 현재 맡은 일 · 남은 일일 한도(%) · 최근 활동.
 *   GET   /api/rooms/{roomId}/status            방을 볼 수 있으면 누구나(방장 세션·초대 링크·비서 열쇠)
 *   PATCH /api/rooms/{roomId}/status            방장(세션): { assistantId, status?, current_task?, quota_remaining?, check_interval? }
 *                                                비서(열쇠): 자기 것만 { status?, current_task?, quota_remaining?, check_interval? }
 *   PUT 도 PATCH 와 같게 받는다.
 */

const STATUS_ALIASES = {
  working: 'working',
  '작업 중': 'working',
  '작업중': 'working',
  idle: 'idle',
  '대기': 'idle',
  '대기 중': 'idle',
  exhausted: 'exhausted',
  '한도 소진': 'exhausted',
  '한도소진': 'exhausted',
};

function parseStatus(value) {
  const raw = String(value == null ? '' : value).trim();
  const key = STATUS_ALIASES[raw] || STATUS_ALIASES[raw.toLowerCase()] || '';
  if (!ASSISTANT_STATUSES.includes(key)) {
    throw new ApiError(400, 'invalid_status', '상태는 작업 중·대기·한도 소진 중 하나여야 합니다.');
  }
  return key;
}

function parseTask(value) {
  if (value == null) return '';
  const oneLine = String(value).replace(/\s+/g, ' ');
  return cleanText(oneLine, ASSISTANT_TASK_MAX);
}

function parseQuota(value) {
  if (value == null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const raw = typeof value === 'number' ? value : String(value).trim().replace(/%$/, '').trim();
  if (raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 100) {
    throw new ApiError(400, 'invalid_quota', '남은 한도는 0~100 사이의 정수로 적어 주세요.');
  }
  return n;
}

function has(body, key) {
  return Object.prototype.hasOwnProperty.call(body, key);
}

module.exports = withApi(async (req, res) => {
  const room = await getRoom(req.query.id);

  if (req.method === 'GET') {
    const human = await resolveHuman(req, room);
    const assistant = human ? null : await resolveAssistant(req, room);
    if (!human && !assistant) throw new ApiError(401, 'unauthorized', '이 방의 현황을 볼 수 있는 열쇠가 필요합니다.');

    const assistants = await listAssistants(room.id);
    return sendJson(res, 200, {
      ok: true,
      room_id: room.id,
      assistants: assistants.map((a) => publicAssistant(room.id, a)),
    });
  }

  if (req.method !== 'PATCH' && req.method !== 'PUT') throw new ApiError(405, 'method_not_allowed');

  const body = readBody(req);
  const human = await resolveHuman(req, room, { allowGuest: false });

  let target = null;
  let selfUpdate = false;

  if (human && human.canManage) {
    const assistantId = String(body.assistantId || (req.query && req.query.assistantId) || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(assistantId)) throw new ApiError(400, 'invalid_assistant', '현황을 바꿀 비서를 확인할 수 없습니다.');
    const rows = await db(`mailbox_assistants?id=eq.${assistantId}&room_id=eq.${room.id}&select=*&limit=1`);
    if (!rows || !rows.length) throw new ApiError(404, 'assistant_not_found', '이 방에 없는 비서입니다.');
    target = rows[0];
  } else {
    const assistant = await resolveAssistant(req, room);
    if (!assistant) throw new ApiError(401, 'unauthorized', '방장 세션이 아니면 비서 열쇠가 필요합니다.');
    const asked = String(body.assistantId || '').trim();
    if (asked && asked !== assistant.id) throw new ApiError(403, 'forbidden', '비서는 자기 현황만 바꿀 수 있습니다.');
    target = assistant;
    selfUpdate = true;
  }

  const patch = {};
  if (has(body, 'status')) patch.status = parseStatus(body.status);
  if (has(body, 'current_task')) patch.current_task = parseTask(body.current_task);
  if (has(body, 'quota_remaining')) patch.quota_remaining = parseQuota(body.quota_remaining);
  if (has(body, 'check_interval')) patch.check_interval = parseCheckInterval(body.check_interval);
  if (!Object.keys(patch).length) throw new ApiError(400, 'empty_update', '바꿀 현황 값이 없습니다.');

  const now = new Date().toISOString();
  patch.status_updated_at = now;
  if (selfUpdate) patch.last_seen = now;

  const updated = await db(`mailbox_assistants?id=eq.${target.id}&room_id=eq.${room.id}`, {
    method: 'PATCH',
    prefer: 'return=representation',
    body: patch,
  });
  const row = (updated && updated[0]) || { ...target, ...patch };
  return sendJson(res, 200, { ok: true, assistant: publicAssistant(room.id, row) });
});
