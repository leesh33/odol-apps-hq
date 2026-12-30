'use strict';

const crypto = require('crypto');

const SB_URL = process.env.SUPABASE_URL || 'https://zdcdvjlssncsawpqsjwe.supabase.co';
const SB_KEY = process.env.SUPABASE_SECRET_KEY || '';
const SB_BUCKET = process.env.HQ_MEDIA_BUCKET || 'mailbox-media';
// Vercel 함수 본문 한도(4.5MB)보다 크게 잡아 두고, 큰 파일은 서명 업로드 URL로 스토리지에 직접 올린다.
const MEDIA_MAX_BYTES = Number(process.env.HQ_MEDIA_MAX_BYTES || 52428800); // 50MB
const MEDIA_MAX_FILES = 5;

// 2026-12-30 영상 업로드 전면 차단 — Supabase 무료 Cached Egress 초과(영상 42개 재다운로드) 재발 방지.
// 첨부는 사진만 허용하고 영상은 거부한다. 영상 공유는 유튜브 등 외부 링크로.
const VIDEO_BLOCKED_MESSAGE = '본부 방에는 영상 파일을 업로드할 수 없습니다. 유튜브 등 외부 링크로 공유해 주세요.';
const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpg|mpeg|3gp|ogv)$/i;

const MEDIA_TYPES = {
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/jpg': { kind: 'image', ext: 'jpg' },
  'image/png': { kind: 'image', ext: 'png' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'image/gif': { kind: 'image', ext: 'gif' },
  'image/heic': { kind: 'image', ext: 'heic' },
  'image/heif': { kind: 'image', ext: 'heif' },
};
const MEDIA_FILE_RE = /^[a-z0-9-]{8,64}\.(jpg|jpeg|png|webp|gif|heic|heif)$/i;

// 비서 프로필 사진 — 방 폴더 아래 avatars/ 에만 두고, PNG·JPG·WebP 만 받는다.
const AVATAR_MAX_BYTES = Number(process.env.HQ_AVATAR_MAX_BYTES || 4194304); // 4MB (Vercel 본문 한도 4.5MB 이내)
const AVATAR_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

// 비서 현황판 — 상태(작업 중·대기·한도 소진)와 맡은 일·남은 일일 한도(%)
const ASSISTANT_STATUSES = ['working', 'idle', 'exhausted'];
const ASSISTANT_TASK_MAX = 120;
// 확인 주기 — 자유 입력 짧은 문자열(예: '5분', '10초'), 비어 있으면 null(미확인)
const ASSISTANT_INTERVAL_MAX = 30;
// avatars/<비서 id>-<버전>.png — 사진을 바꾸면 파일 이름이 바뀌어 브라우저 캐시가 남지 않는다.
const AVATAR_FILE_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-[a-z0-9]{6,12})?\.(?:png|jpg|webp)$/i;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

async function db(path, opts = {}) {
  const { method = 'GET', body, prefer } = opts;
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = raw; }
  }
  if (!res.ok) {
    const message = data && typeof data === 'object' ? data.message || data.hint || '' : String(data || '');
    const err = new ApiError(res.status, 'db_error', message);
    err.dbStatus = res.status;
    throw err;
  }
  return data;
}

const enc = (buf) => Buffer.from(buf).toString('base64url');

function randomToken(prefix, bytes = 24) {
  return `${prefix}_${enc(crypto.randomBytes(bytes))}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(length = 6) {
  let out = '';
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(String(password), salt, 120000, 32, 'sha256').toString('hex');
  return `pbkdf2$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'pbkdf2' || !salt || !hash) return false;
  const calc = crypto.pbkdf2Sync(String(password), salt, 120000, 32, 'sha256').toString('hex');
  const a = Buffer.from(calc, 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function requireText(value, { field, min = 1, max = 60 }) {
  const text = cleanText(value, max);
  if (text.length < min) throw new ApiError(400, 'invalid_input', `${field} 값이 필요합니다.`);
  return text;
}

function mediaType(value) {
  const raw = String(value || '').split(';')[0].trim().toLowerCase();
  const type = raw === 'image/jpg' ? 'image/jpeg' : raw;
  return MEDIA_TYPES[type] ? type : '';
}

/** video/* MIME 인지. */
function isVideoType(value) {
  return /^video\//i.test(String(value || '').split(';')[0].trim());
}

/** .mp4·.mov·.webm·.mkv·.avi·.m4v 등 영상 확장자인지. */
function isVideoFilename(value) {
  return VIDEO_EXT_RE.test(String(value == null ? '' : value).trim());
}

/** 영상 MIME 이거나 영상 확장자면 400 video_not_allowed 로 막는다. */
function rejectVideo({ type, filename } = {}) {
  if (isVideoType(type) || isVideoFilename(filename)) {
    throw new ApiError(400, 'video_not_allowed', VIDEO_BLOCKED_MESSAGE);
  }
}

function mediaKind(type) {
  const entry = MEDIA_TYPES[mediaType(type)];
  return entry ? entry.kind : '';
}

function mediaExt(type) {
  const entry = MEDIA_TYPES[mediaType(type)];
  return entry ? entry.ext : '';
}

function safeFilename(value, fallback = 'file') {
  const name = String(value == null ? '' : value)
    .replace(/[\\/\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return name || fallback;
}

/** 스토리지 파일명(uuid.ext)만 허용 — 방 경로 밖으로 나가는 값은 모두 거른다. */
function safeMediaFile(value) {
  const file = String(value || '').trim();
  return MEDIA_FILE_RE.test(file) ? file : '';
}

function mediaPath(roomId, file) {
  return `rooms/${roomId}/${file}`;
}

/** 비서 사진 경로(avatars/<파일>)만 허용 — 그 밖의 하위 경로는 거른다. */
function safeAvatarPath(value) {
  const path = String(value == null ? '' : value).trim();
  const m = /^avatars\/(.+)$/.exec(path);
  if (!m) return '';
  return AVATAR_FILE_RE.test(m[1]) ? `avatars/${m[1]}` : '';
}

/** 첨부 파일(uuid.ext) 또는 비서 사진(avatars/<비서 id>-<버전>.ext) 경로. */
function safeMediaPath(value) {
  const raw = String(value == null ? '' : value).trim();
  if (/^avatars\//.test(raw)) return safeAvatarPath(raw);
  return safeMediaFile(raw);
}

function avatarType(value) {
  const raw = String(value || '').split(';')[0].trim().toLowerCase();
  const type = raw === 'image/jpg' ? 'image/jpeg' : raw;
  return AVATAR_TYPES[type] ? type : '';
}

/** 사진 알맹이가 실제로 PNG·JPG·WebP 인지 앞부분 바이트로 확인한다. */
function looksLikeImage(buffer, type) {
  if (!buffer || buffer.length < 12) return false;
  if (type === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (type === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (type === 'image/webp') {
    return buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

/** 사진 파일 이름 — 비서 id + 짧은 버전 토큰. */
function avatarFileName(assistantId, type) {
  const ext = AVATAR_TYPES[type] || 'png';
  return `${String(assistantId).toLowerCase()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
}

/** 비서 한 명을 화면·API에 내려줄 모양으로. 사진이 없으면 avatar_url 은 null. */
function publicAssistant(roomId, row) {
  if (!row) return null;
  const path = safeAvatarPath(row.avatar_path);
  const status = ASSISTANT_STATUSES.includes(row.status) ? row.status : 'idle';
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    key_hint: row.key_hint,
    last_seen: row.last_seen,
    avatar_url: path ? `/api/rooms/${roomId}/media?a=${encodeURIComponent(path)}` : null,
    status,
    current_task: row.current_task || '',
    quota_remaining: row.quota_remaining == null ? null : Number(row.quota_remaining),
    status_updated_at: row.status_updated_at || null,
    check_interval: parseCheckInterval(row.check_interval),
  };
}

/** 확인 주기 — 한 줄로 다듬어 최대 30자. 비어 있으면 null(미확인). */
function parseCheckInterval(value) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.slice(0, ASSISTANT_INTERVAL_MAX);
}

function newMediaFile(type) {
  return `${crypto.randomUUID()}.${mediaExt(type)}`;
}

async function storageFetch(path, opts = {}) {
  const { method = 'GET', body, headers } = opts;
  const res = await fetch(`${SB_URL}/storage/v1/${path}`, {
    method,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      ...headers,
    },
    body,
  });
  return res;
}

/** 서명 업로드 URL — 브라우저/비서가 함수 본문 한도 없이 스토리지로 직접 올린다. */
async function signedUpload(path) {
  const res = await storageFetch(`object/upload/sign/${SB_BUCKET}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.url) {
    throw new ApiError(502, 'storage_error', '업로드 주소를 만들지 못했습니다.');
  }
  return { url: `${SB_URL}/storage/v1${data.url}`, token: data.token || '', expiresIn: 7200 };
}

async function signedDownload(path, expiresIn = 7200, downloadName = '') {
  const res = await storageFetch(`object/sign/${SB_BUCKET}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.signedURL) return '';
  // Supabase는 download를 본문이 아니라 서명 URL의 쿼리로 받는다(붙이면 Content-Disposition: attachment).
  const suffix = downloadName ? `&download=${encodeURIComponent(downloadName)}` : '';
  return `${SB_URL}/storage/v1${data.signedURL}${suffix}`;
}

async function storageHead(path) {
  const res = await storageFetch(`object/authenticated/${SB_BUCKET}/${path}`, { method: 'HEAD' });
  if (!res.ok) return null;
  return {
    contentType: res.headers.get('content-type') || '',
    size: Number(res.headers.get('content-length') || 0),
  };
}

async function storagePut(path, buffer, contentType) {
  const res = await storageFetch(`object/${SB_BUCKET}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': contentType || 'application/octet-stream', 'x-upsert': 'false' },
    body: buffer,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ApiError(502, 'storage_error', `파일을 저장하지 못했습니다. ${text.slice(0, 160)}`.trim());
  }
}

async function storageDelete(path) {
  await storageFetch(`object/${SB_BUCKET}/${path}`, { method: 'DELETE' }).catch(() => null);
}

async function readRawBody(req, limit = MEDIA_MAX_BYTES) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'binary');
  if (req.body && typeof req.body === 'object') return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, 'too_large', '파일이 너무 큽니다.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Mailbox-Key, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return {};
}

function bearer(req) {
  const header = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m ? m[1].trim() : '';
}

function assistantKey(req, query) {
  const header = req.headers['x-mailbox-key'];
  const value = Array.isArray(header) ? header[0] : header;
  return String(value || query.key || '').trim();
}

function withApi(handler) {
  return async function wrapped(req, res) {
    if (req.method === 'OPTIONS') return sendJson(res, 204, {});
    try {
      return await handler(req, res);
    } catch (err) {
      if (err instanceof ApiError) {
        return sendJson(res, err.status, { ok: false, error: err.code, message: err.message });
      }
      console.error('[mailbox] unexpected', err && err.stack ? err.stack : err);
      return sendJson(res, 500, { ok: false, error: 'server_error', message: '잠시 후 다시 시도해 주세요.' });
    }
  };
}

async function getRoom(roomId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(roomId || ''))) throw new ApiError(404, 'room_not_found');
  const rows = await db(`mailbox_rooms?id=eq.${roomId}&select=*&limit=1`);
  if (!rows || !rows.length) throw new ApiError(404, 'room_not_found', '방을 찾을 수 없습니다.');
  return rows[0];
}

async function getSpace(spaceId) {
  const rows = await db(`mailbox_spaces?id=eq.${spaceId}&select=*&limit=1`);
  if (!rows || !rows.length) throw new ApiError(404, 'space_not_found', '공간을 찾을 수 없습니다.');
  return rows[0];
}

async function listAssistants(roomId) {
  return (await db(`mailbox_assistants?room_id=eq.${roomId}&select=id,name,role,key_hint,created_at,last_seen,avatar_path,status,current_task,quota_remaining,status_updated_at,check_interval&order=created_at.asc`)) || [];
}

/**
 * 사람(방장·세션·초대 링크) 인증. room에 대한 접근 권한이 있으면 사용자 정보를 돌려준다.
 */
async function resolveHuman(req, room, { allowGuest = true } = {}) {
  const token = bearer(req) || String((req.query && req.query.token) || '');
  if (!token) return null;

  const space = await getSpace(room.space_id);
  const tokenHash = sha256(token);

  if (tokenHash === space.owner_hash) {
    return { kind: 'owner', space, name: space.owner_name || '방장', canManage: true };
  }

  const sessions = await db(`mailbox_sessions?token_hash=eq.${tokenHash}&space_id=eq.${room.space_id}&select=id,space_id&limit=1`);
  if (sessions && sessions.length) {
    await db(`mailbox_sessions?id=eq.${sessions[0].id}`, { method: 'PATCH', body: { last_seen: new Date().toISOString() } });
    return { kind: 'session', space, name: space.owner_name || '방장', canManage: true };
  }

  if (allowGuest && token === room.invite_code) {
    return { kind: 'guest', space, name: '', canManage: false };
  }
  return null;
}

async function resolveAssistant(req, room) {
  const key = assistantKey(req, req.query || {});
  if (!key || !key.startsWith('mbx_')) return null;
  const rows = await db(`mailbox_assistants?key_hash=eq.${sha256(key)}&room_id=eq.${room.id}&select=*&limit=1`);
  return rows && rows.length ? rows[0] : null;
}

/** 사람(방장·세션·초대) 또는 비서 열쇠로 방 접근을 확인한다. 둘 다 아니면 401. */
async function resolveRoomViewer(req, room) {
  const human = await resolveHuman(req, room);
  if (human) return { human, assistant: null };
  const assistant = await resolveAssistant(req, room);
  if (assistant) return { human: null, assistant };
  throw new ApiError(401, 'unauthorized', 'X-Mailbox-Key 헤더나 방 열쇠가 필요합니다.');
}

function publicAttachment(roomId, item) {
  if (!item || typeof item !== 'object') return null;
  const file = safeMediaFile(item.id);
  if (!file) return null;
  return {
    id: file,
    name: safeFilename(item.name, file),
    type: mediaType(item.type) || String(item.type || ''),
    kind: item.kind === 'video' ? 'video' : 'image',
    size: Number(item.size) || 0,
    url: `/api/rooms/${roomId}/media?a=${encodeURIComponent(file)}`,
  };
}

function publicAttachments(row) {
  const list = Array.isArray(row.attachments) ? row.attachments : [];
  return list.map((item) => publicAttachment(row.room_id, item)).filter(Boolean);
}

function publicMessage(row) {
  const attachments = publicAttachments(row);
  const preview = row._reply_preview || null;
  return {
    id: Number(row.id),
    author: row.author_name,
    is_bot: row.author_kind === 'assistant',
    text: row.text,
    reply_to: row.reply_to == null ? null : Number(row.reply_to),
    created_at: row.created_at,
    relayed_by: row.relayed_by || null,
    assistant_id: row.assistant_id || null,
    attachments,
    reply_preview: preview
      ? {
        id: Number(preview.id),
        author: preview.author_name,
        is_bot: preview.author_kind === 'assistant',
        text: cleanText(preview.text, 200),
        kind: preview.kind || '',
      }
      : null,
  };
}

/** 답장 원문 요약을 한 번의 조회로 붙인다. 원문이 100개 밖에 있어도 인용이 보인다. */
async function attachReplyPreviews(rows) {
  if (!rows || !rows.length) return rows;
  const ids = Array.from(new Set(rows.map((row) => row.reply_to).filter((id) => id != null)));
  if (!ids.length) return rows;
  const parents = (await db(`mailbox_messages?id=in.(${ids.join(',')})&select=id,author_name,author_kind,text,attachments`)) || [];
  const map = new Map(parents.map((p) => [String(p.id), p]));
  for (const row of rows) {
    if (row.reply_to == null) continue;
    const parent = map.get(String(row.reply_to));
    if (!parent) continue;
    const list = Array.isArray(parent.attachments) ? parent.attachments : [];
    row._reply_preview = {
      ...parent,
      kind: list.length ? (list[0].kind === 'video' ? 'video' : 'image') : '',
    };
  }
  return rows;
}

module.exports = {
  ApiError,
  db,
  ASSISTANT_STATUSES,
  ASSISTANT_TASK_MAX,
  ASSISTANT_INTERVAL_MAX,
  parseCheckInterval,
  SB_BUCKET,
  MEDIA_MAX_BYTES,
  MEDIA_MAX_FILES,
  VIDEO_BLOCKED_MESSAGE,
  isVideoType,
  isVideoFilename,
  rejectVideo,
  mediaType,
  mediaKind,
  mediaExt,
  safeFilename,
  safeMediaFile,
  safeMediaPath,
  safeAvatarPath,
  avatarType,
  avatarFileName,
  looksLikeImage,
  AVATAR_MAX_BYTES,
  publicAssistant,
  mediaPath,
  newMediaFile,
  signedUpload,
  signedDownload,
  storageHead,
  storagePut,
  storageDelete,
  readRawBody,
  randomToken,
  randomCode,
  sha256,
  hashPassword,
  verifyPassword,
  cleanText,
  requireText,
  sendJson,
  readBody,
  bearer,
  withApi,
  getRoom,
  getSpace,
  listAssistants,
  resolveHuman,
  resolveAssistant,
  resolveRoomViewer,
  publicMessage,
  attachReplyPreviews,
};
