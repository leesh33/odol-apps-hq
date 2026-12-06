'use strict';

const crypto = require('crypto');

const SB_URL = process.env.SUPABASE_URL || 'https://zdcdvjlssncsawpqsjwe.supabase.co';
const SB_KEY = process.env.SUPABASE_SECRET_KEY || '';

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

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Mailbox-Key, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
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
  return (await db(`mailbox_assistants?room_id=eq.${roomId}&select=id,name,role,key_hint,created_at,last_seen&order=created_at.asc`)) || [];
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

function publicMessage(row) {
  return {
    id: Number(row.id),
    author: row.author_name,
    is_bot: row.author_kind === 'assistant',
    text: row.text,
    reply_to: row.reply_to == null ? null : Number(row.reply_to),
    created_at: row.created_at,
    relayed_by: row.relayed_by || null,
    assistant_id: row.assistant_id || null,
  };
}

module.exports = {
  ApiError,
  db,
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
  publicMessage,
};
