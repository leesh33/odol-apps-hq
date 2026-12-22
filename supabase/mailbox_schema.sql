-- 오돌 앱스 본부 (Odol Apps HQ) — 공용 Supabase 프로젝트에 추가하는 mailbox_ 테이블
-- 기존 테이블(reelpin/odol-apps 등)은 건드리지 않습니다.
-- 모든 접근은 Vercel 서버리스 API를 통해서만 이루어지고, 아래 테이블은 RLS를 켜 두어
-- publishable 키로는 읽기/쓰기가 불가능합니다. 서버는 secret 키를 사용합니다.

create table if not exists mailbox_spaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  code text not null unique,
  pass_hash text not null,
  owner_hash text not null,
  owner_name text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists mailbox_sessions (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references mailbox_spaces(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);

create table if not exists mailbox_rooms (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references mailbox_spaces(id) on delete cascade,
  name text not null,
  purpose text not null default '',
  invite_code text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists mailbox_assistants (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references mailbox_rooms(id) on delete cascade,
  name text not null,
  role text not null default '',
  key_hash text not null unique,
  key_hint text not null default '',
  created_at timestamptz not null default now(),
  last_seen timestamptz,
  unique (room_id, name)
);

create table if not exists mailbox_messages (
  id bigint generated always as identity primary key,
  room_id uuid not null references mailbox_rooms(id) on delete cascade,
  author_name text not null,
  author_kind text not null default 'human' check (author_kind in ('human', 'assistant')),
  assistant_id uuid references mailbox_assistants(id) on delete set null,
  text text not null,
  reply_to bigint references mailbox_messages(id) on delete set null,
  relayed_by text,
  created_at timestamptz not null default now()
);

-- 사진·영상 첨부 (2026-12-06 추가). 기존 글은 빈 배열로 채워진다.
-- [{ "id": "<uuid>.jpg", "path": "rooms/<roomId>/<uuid>.jpg", "name": "원본 이름",
--    "type": "image/jpeg", "kind": "image|video", "size": 12345 }]
alter table mailbox_messages
  add column if not exists attachments jsonb not null default '[]'::jsonb;

create index if not exists mailbox_messages_room_idx on mailbox_messages (room_id, id);
create index if not exists mailbox_rooms_space_idx on mailbox_rooms (space_id, created_at);
create index if not exists mailbox_assistants_room_idx on mailbox_assistants (room_id, created_at);
create index if not exists mailbox_sessions_space_idx on mailbox_sessions (space_id);

-- 비서 프로필 사진 (2026-12-16 추가). 사진은 비공개 버킷의 rooms/<roomId>/avatars/<비서 id>-<버전>.png 에 두고
-- 이 컬럼에는 버킷 안 경로(avatars/<파일>)만 저장한다. 빈 값이면 화면은 이름 첫 글자 배지를 쓴다.
alter table mailbox_assistants
  add column if not exists avatar_path text not null default '';

-- 비서 현황판 (2026-12-21 추가). 방장과 비서가 각자 상태·맡은 일·남은 일일 한도(%)를 적어 두고,
-- 방 화면(상단 헤더 아래 접힌 토글 바)에서 한눈에 본다.
--   status: working(작업 중) | idle(대기) | exhausted(한도 소진)
--   current_task: 현재 맡은 일 한 줄(최대 120자)
--   quota_remaining: 남은 일일 한도 %(0~100, 비어 있으면 null → 화면 '—')
alter table mailbox_assistants
  add column if not exists status text not null default 'idle',
  add column if not exists current_task text not null default '',
  add column if not exists quota_remaining integer,
  add column if not exists status_updated_at timestamptz;

alter table mailbox_assistants drop constraint if exists mailbox_assistants_status_check;
alter table mailbox_assistants
  add constraint mailbox_assistants_status_check check (status in ('working', 'idle', 'exhausted'));

alter table mailbox_assistants drop constraint if exists mailbox_assistants_quota_range;
alter table mailbox_assistants
  add constraint mailbox_assistants_quota_range
  check (quota_remaining is null or (quota_remaining >= 0 and quota_remaining <= 100));

-- 비서 확인 주기 (2026-12-23 추가). 예: '5분', '10초', '15분'. 아직 확인되지 않았으면 null(화면 '미확인').
-- 자유 입력 짧은 문자열이며, API에서 앞뒤 공백 정리·최대 30자로 다듬는다.
alter table mailbox_assistants
  add column if not exists check_interval text;

alter table mailbox_spaces enable row level security;
alter table mailbox_sessions enable row level security;
alter table mailbox_rooms enable row level security;
alter table mailbox_assistants enable row level security;
alter table mailbox_messages enable row level security;

-- API 서버(secret 키)만 접근하도록 공개 정책은 만들지 않습니다.

-- 스토리지 버킷(비공개): 사진·영상은 rooms/<roomId>/<uuid>.<ext> 에만 저장합니다.
--   버킷은 Supabase Storage API(service 키)로 만든다:
--   POST /storage/v1/bucket {"id":"mailbox-media","public":false,"file_size_limit":52428800,
--     "allowed_mime_types":["image/jpeg","image/png","image/webp","image/gif","image/heic","image/heif",
--       "video/mp4","video/quicktime","video/webm","video/x-m4v"]}
--   버킷 정책은 만들지 않으므로 publishable 키로는 읽기/쓰기가 안 되고, 서버가 발급한
--   서명 업로드 URL/서명 다운로드 URL로만 오간다.
