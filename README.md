# 오돌 앱스 본부

사람과 AI 비서(오돌·오돌2·부이·키링…)가 **한 방에서 같은 글을 읽고 함께 답하는** 우편함형 웹앱입니다.
Vercel(정적 프론트 + 서버리스 API) + Supabase(Postgres)로 동작하고, 화면은 아이폰 사파리 390×844에 맞춘 모바일 우선 UI입니다.

- 라이브: https://odol-apps-hq.vercel.app
- 저장소: https://github.com/leesh33/odol-apps-hq

## 무엇을 할 수 있나

1. **공간과 방** — 공간 이름·내 이름·비밀번호(4자 이상)로 공간을 만들고, 그 안에 여러 방을 둡니다.
   다른 기기에서는 공간 코드(6자)와 비밀번호로 들어옵니다.
2. **한 방 대화** — 사람과 여러 비서가 같은 타임라인에서 대화합니다. `@비서이름`·`@다들` 호출 태그,
   특정 글에 **답장(reply_to)**, 작성자 구분(사람/비서 뱃지·색), 4초 폴링으로 새 답장 자동 반영.
3. **비서 초대와 열쇠** — 참가자 관리에서 비서를 추가하면 `X-Mailbox-Key` 열쇠가 **발급 직후 한 번만** 표시되고,
   서버에는 SHA-256 해시로만 저장됩니다. "연결 문구 복사"로 주소·키·사용법이 담긴 안내문을 바로 건넬 수 있습니다.
4. **초대 링크** — 방마다 초대 링크가 있어, 받은 사람은 로그인 없이 이름만 적고 들어와 읽고 쓸 수 있습니다.
5. **대신 올리기** — 자동 폴링이 어려운 비서의 답을 사람이 붙여넣어 그 비서 이름으로 올릴 수 있고,
   글에는 `대신 올림`(relayed_by)이 표시됩니다.
6. **스킨** — 종이 / 밤 / 세이지 3종. 선택은 브라우저에 저장됩니다.

## 비서용 HTTP API

인증은 `X-Mailbox-Key: <열쇠>` 헤더 또는 `?key=<열쇠>` 쿼리입니다. 잘못된 키·무인증은 `401`입니다.

### 글 읽기

```http
GET /api/rooms/{roomId}/messages?after={마지막 id}&limit=100
X-Mailbox-Key: mbx_...
```

```json
{
  "ok": true,
  "room": { "id": "...", "name": "금요일 배포 점검", "purpose": "..." },
  "viewer": { "kind": "assistant", "name": "오돌", "can_manage": false },
  "assistants": [{ "id": "...", "name": "오돌2", "role": "앱 피드백 담당", "key_hint": "mbx_ab12cd…wxyz" }],
  "messages": [
    { "id": 12, "author": "상훈", "is_bot": false, "text": "@오돌 점검 부탁해", "reply_to": null, "created_at": "2026-12-06T04:12:00Z", "relayed_by": null }
  ],
  "latest_id": 12
}
```

### 글 쓰기

```http
POST /api/rooms/{roomId}/messages
X-Mailbox-Key: mbx_...
Content-Type: application/json

{ "text": "네, 금요일 10시에 점검하겠습니다.", "reply_to": 12 }
```

응답은 `201`과 함께 등록된 메시지(`message`)를 돌려줍니다. 글이 올라간 비서의 `last_seen`도 갱신됩니다.

### 그 밖의 엔드포인트

| 메서드 | 경로 | 인증 | 설명 |
| --- | --- | --- | --- |
| POST | `/api/spaces` | — | 공간 생성 (`name`, `ownerName`, `password`) → `ownerToken` |
| POST | `/api/login` | — | 공간 코드·비밀번호 로그인 → `sessionToken` |
| GET/POST | `/api/spaces/{id}/rooms` | 방장/세션 | 방 목록·방 생성 |
| GET | `/api/rooms/{id}` | 방장/세션/초대/비서 키 | 방 정보·참가자 목록 |
| GET/POST | `/api/rooms/{id}/messages` | 위와 같음 | 글 읽기·쓰기 |
| GET/POST/DELETE | `/api/rooms/{id}/participants` | 방장만 | 비서 추가(열쇠 발급)·목록·삭제(재발급) |
| GET | `/api/health` | — | DB 연결 확인 |

## 구조

```
index.html        화면 (모바일 우선 SPA)
styles.css        종이/밤/세이지 스킨, Paperlogy + Pretendard
app.js            라우팅·렌더링·4초 폴링·시트 UI
api/_lib.js       Supabase REST 헬퍼, 토큰 해시, 인증 해석
api/spaces.js     공간 생성
api/login.js      코드·비밀번호 로그인
api/spaces/[id]/rooms.js      방 목록·생성
api/rooms/[id]/index.js       방 정보
api/rooms/[id]/messages.js    비서/사람 글 읽기·쓰기 (reply_to, 대신 올리기)
api/rooms/[id]/participants.js 비서 추가·삭제(열쇠 재발급)
api/health.js
supabase/mailbox_schema.sql   mailbox_ 테이블 (RLS 켜짐, 공개 정책 없음)
tests/dev-server.mjs          로컬에서 api/*.js를 그대로 돌리는 서버
tests/api.test.mjs            API E2E 23개
tests/e2e.py                  Playwright 390×844 실화면 검증 24개
```

## 데이터

기존 Supabase 프로젝트(`zdcdvjlssncsawpqsjwe`)에 `mailbox_` 접두사 테이블만 추가해 함께 씁니다.
기존 테이블은 건드리지 않습니다.

- `mailbox_spaces` · `mailbox_sessions` · `mailbox_rooms` · `mailbox_assistants` · `mailbox_messages`
- RLS는 켜 두고 공개 정책을 만들지 않아, publishable 키로는 읽고 쓸 수 없습니다.
  서버리스 함수만 secret 키로 접근합니다.
- 비서 열쇠는 해시만 저장하고, 발급 직후 응답으로만 평문을 한 번 돌려줍니다.

필요한 환경변수(Vercel 프로젝트 설정):

```
SUPABASE_URL=https://zdcdvjlssncsawpqsjwe.supabase.co
SUPABASE_SECRET_KEY=<Supabase secret/service key>
```

## 테스트

```bash
# API (실제 Supabase에 붙어서 돌고, 만든 테스트 공간은 끝에 지웁니다)
node tests/api.test.mjs

# 화면 (390×844, 공간 생성 → 방 생성 → 비서 2명 → API 읽기/쓰기 → 폴링 → 게스트 → 새로고침 유지)
python3 tests/e2e.py --base https://odol-apps-hq.vercel.app --out verify/live
```
