// 로컬 확인용 서버: Vercel의 api/*.js 함수를 그대로 불러와 돌립니다.
// 사용: node tests/dev-server.mjs [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const envPath = process.env.HQ_ENV_FILE || path.resolve(root, '../.secrets-hq/env.json');
const env = JSON.parse(fs.readFileSync(envPath, 'utf8'));
process.env.SUPABASE_URL = env.SUPABASE_URL;
process.env.SUPABASE_SECRET_KEY = env.SUPABASE_SECRET_KEY;

const handlers = {
  'health': require(path.join(root, 'api/health.js')),
  'spaces': require(path.join(root, 'api/spaces.js')),
  'login': require(path.join(root, 'api/login.js')),
  'spaces-id-rooms': require(path.join(root, 'api/spaces/[id]/rooms.js')),
  'room': require(path.join(root, 'api/rooms/[id]/index.js')),
  'messages': require(path.join(root, 'api/rooms/[id]/messages.js')),
  'upload': require(path.join(root, 'api/rooms/[id]/upload.js')),
  'media': require(path.join(root, 'api/rooms/[id]/media.js')),
  'avatars': require(path.join(root, 'api/rooms/[id]/avatars.js')),
  'participants': require(path.join(root, 'api/rooms/[id]/participants.js')),
  'status': require(path.join(root, 'api/rooms/[id]/status.js')),
};

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (!raw.length) return resolve(undefined);
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (type === 'application/json' || type === 'text/plain' || type === '') {
        const text = raw.toString('utf8');
        try { return resolve(JSON.parse(text)); } catch { return resolve(text); }
      }
      return resolve(raw);
    });
  });
}

function match(pathname) {
  const parts = pathname.replace(/^\/api\//, '').split('/').filter(Boolean);
  if (parts[0] === 'health') return { handler: handlers.health, query: {} };
  if (parts[0] === 'login') return { handler: handlers.login, query: {} };
  if (parts[0] === 'spaces' && parts[2] === 'rooms') return { handler: handlers['spaces-id-rooms'], query: { id: parts[1] } };
  if (parts[0] === 'spaces' && parts.length === 1) return { handler: handlers.spaces, query: {} };
  if (parts[0] === 'rooms' && parts.length === 2) return { handler: handlers.room, query: { id: parts[1] } };
  if (parts[0] === 'rooms' && parts[2] === 'messages') return { handler: handlers.messages, query: { id: parts[1] } };
  if (parts[0] === 'rooms' && parts[2] === 'upload') return { handler: handlers.upload, query: { id: parts[1] } };
  if (parts[0] === 'rooms' && parts[2] === 'media') return { handler: handlers.media, query: { id: parts[1] } };
  if (parts[0] === 'rooms' && parts[2] === 'avatars') return { handler: handlers.avatars, query: { id: parts[1] } };
  if (parts[0] === 'rooms' && parts[2] === 'participants') return { handler: handlers.participants, query: { id: parts[1] } };
  if (parts[0] === 'rooms' && parts[2] === 'status') return { handler: handlers.status, query: { id: parts[1] } };
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    const route = match(url.pathname);
    if (!route) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    }
    const query = { ...route.query };
    for (const [k, v] of url.searchParams) query[k] = v;
    req.query = query;
    req.body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    try {
      await route.handler(req, res);
    } catch (err) {
      console.error(err);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: 'server_error', message: String(err && err.message) }));
    }
    return;
  }

  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  if (file.includes('..')) { res.statusCode = 400; return res.end('bad path'); }
  const full = path.join(root, file);
  if (!full.startsWith(root) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('not found');
  }
  res.setHeader('Content-Type', types[path.extname(full)] || 'application/octet-stream');
  fs.createReadStream(full).pipe(res);
});

const port = Number(process.argv[2] || process.env.PORT || 8791);
server.listen(port, '127.0.0.1', () => {
  console.log(`HQ dev server on http://127.0.0.1:${port}`);
});
