(() => {
  'use strict';

  const appEl = document.getElementById('app');
  const sheetEl = document.getElementById('sheet');
  const toastEl = document.getElementById('toast');

  const LS_SESSION = 'hq.session.v1';
  const LS_GUEST = 'hq.guest.v1';
  const LS_THEME = 'hq.theme.v1';
  const POLL_MS = 4000;
  const BOTTOM_SLACK = 120;
  let stick = false;            // 맨 아래를 따라가는 중인지
  let stickGuardUntil = 0;      // 방 진입 직후 높이 변화는 '위로 올림'으로 보지 않는다
  const MAX_FILES = 5;
  const MAX_BYTES = 50 * 1024 * 1024;
  // 2026-12-30 영상 업로드 전면 차단(Supabase 무료 Cached Egress 초과 재발 방지) — 사진만 첨부.
  const VIDEO_BLOCKED_TEXT = '본부 방에는 영상 파일을 업로드할 수 없습니다. 유튜브 등 외부 링크로 공유해 주세요.';
  const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpg|mpeg|3gp|ogv)$/i;
  function isVideoFile(file) {
    const type = String((file && file.type) || '').toLowerCase();
    const name = String((file && file.name) || '');
    return type.startsWith('video/') || VIDEO_EXT_RE.test(name);
  }
  const SB_STATUS = {
    working: { label: '작업 중' },
    idle: { label: '대기' },
    exhausted: { label: '한도 소진' },
  };
  const SB_ORDER = ['working', 'idle', 'exhausted'];
  const SB_TASK_MAX = 120;

  const state = {
    theme: 'paper',
    session: null,
    rooms: [],
    room: null,
    viewer: null,
    assistants: [],
    messages: [],
    myName: '',
    replyTo: null,
    pending: [],
    guest: null,
    homeView: null,
    lastId: 0,
    hasOlder: false,
    loadingOlder: false,
    editingAssistant: null,
    avatarTarget: null,
    statusOpen: false,
    pollTimer: null,
    loadingRoom: false,
    pollErrorShown: false,
  };

  /* ---------------- 방 화면 높이·스크롤 잠금 ---------------- */
  // iOS는 키보드가 열리면 layout viewport(100dvh)는 그대로 두고 visualViewport만 줄어든다.
  // 그 높이를 --vvh로 넘겨 방 화면과 입력창이 보이는 영역에 딱 맞게 한다.
  function setViewportHeight() {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    if (!h) return;
    document.documentElement.style.setProperty('--vvh', `${h}px`);
  }

  function lockRoomViewport(active) {
    document.documentElement.classList.toggle('room-mode', !!active);
    document.body.classList.toggle('room-mode', !!active);
    if (active) {
      setViewportHeight();
      window.scrollTo(0, 0);
    } else {
      document.documentElement.style.removeProperty('--vvh');
    }
  }

  function onViewportChange() {
    setViewportHeight();
    if (!document.body.classList.contains('room-mode')) return;
    // 포커스·키보드 때문에 문서가 밀려 있으면 제자리로 돌린다.
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    if (stick && state.room) scrollToBottom();
  }

  /* ---------------- 공통 유틸 ---------------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function initial(name) {
    const t = String(name || '').trim();
    if (!t) return '·';
    return esc(t.slice(0, 1));
  }

  /* ---------------- 비서 프로필 사진 ---------------- */
  const AVATAR_MAX_BYTES = 4 * 1024 * 1024;
  const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

  /** 서버가 준 사진 주소(/api/rooms/<id>/media?a=avatars/...)에 방 열쇠를 붙인다. */
  function avatarSrc(assistant) {
    if (!assistant || !assistant.avatar_url) return '';
    const token = roomToken();
    if (!token) return assistant.avatar_url;
    const sep = assistant.avatar_url.includes('?') ? '&' : '?';
    return `${assistant.avatar_url}${sep}token=${encodeURIComponent(token)}`;
  }

  /** 사진이 있으면 <img>, 없으면 이름 첫 글자 배지. */
  function avatarInner(name, assistant) {
    const src = avatarSrc(assistant);
    if (!src) return initial(name);
    return `<img src="${esc(src)}" alt="" data-initial="${initial(name)}" loading="lazy" decoding="async">`;
  }

  function assistantForMessage(msg) {
    if (!msg) return null;
    if (msg.assistant_id) {
      const byId = state.assistants.find((a) => a.id === msg.assistant_id);
      if (byId) return byId;
    }
    return state.assistants.find((a) => a.name === msg.author) || null;
  }

  /** 방 상단바 참가자 버튼의 아바타 스택(최대 3명). */
  function participantsAvatarsHtml(limit = 3) {
    const list = state.assistants.slice(0, limit).map((a) =>
      `<span class="a${a.avatar_url ? ' has-img' : ''}" style="--hue:${nameHue(a.name)}" title="${esc(a.name)}">${avatarInner(a.name, a)}</span>`);
    return list.join('') || '<span class="a">＋</span>';
  }

  function paintAvatar(el, name, assistant) {
    if (!el) return;
    const has = !!(assistant && assistant.avatar_url);
    el.classList.toggle('has-img', has);
    el.innerHTML = avatarInner(name, has ? assistant : null);
  }

  /** 사진을 바꾼 뒤 화면에 있는 모든 아바타(대화·참가자 스택)를 제자리에서 갱싱한다. */
  function refreshAvatarViews() {
    $$('.msg.bot', appEl).forEach((row) => {
      const msg = state.messages.find((m) => String(m.id) === row.getAttribute('data-msg'));
      if (!msg) return;
      paintAvatar($('.avatar', row), msg.author, assistantForMessage(msg));
    });
    const btn = $('[data-act="participants"]', appEl);
    const stack = btn ? $('.avatars', btn) : null;
    if (stack) stack.innerHTML = participantsAvatarsHtml();
  }

  function fmtTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function fmtDay(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const same = d.toDateString() === now.toDateString();
    if (same) return '오늘';
    return `${d.getMonth() + 1}월 ${d.getDate()}일`;
  }

  function dayKey(iso) {
    const d = new Date(iso);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
    return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)}MB`;
  }

  function mediaSrc(att) {
    const token = roomToken();
    const base = `/api/rooms/${encodeURIComponent(state.room.id)}/media?a=${encodeURIComponent(att.id)}`;
    return token ? `${base}&token=${encodeURIComponent(token)}` : base;
  }

  function mediaDownloadSrc(att) {
    return `${mediaSrc(att)}&dl=${encodeURIComponent(att.name || att.id)}`;
  }

  function msgSummary(msg) {
    if (!msg) return '';
    const text = String(msg.text || '').replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 60);
    const list = msg.attachments || [];
    if (list.length) return list[0].kind === 'video' ? '🎬 영상' : '📷 사진';
    return '';
  }

  function nameHue(name) {
    let h = 0;
    const text = String(name || '');
    for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) % 360;
    return (h + 150) % 360;
  }

  function linkify(text) {
    return esc(text).replace(/@([가-힣A-Za-z0-9_]{1,20})/g, '<span class="mention">@$1</span>');
  }

  /* ---------------- 비서 현황판 ---------------- */
  function boardStatusOf(a) {
    return a && SB_STATUS[a.status] ? a.status : 'idle';
  }

  function boardCounts() {
    const counts = { working: 0, idle: 0, exhausted: 0 };
    state.assistants.forEach((a) => { counts[boardStatusOf(a)] += 1; });
    return counts;
  }

  function fmtSeen(iso) {
    if (!iso) return '기록 없음';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '기록 없음';
    const diff = Date.now() - d.getTime();
    if (diff < 60000) return '방금 전';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}분 전`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}시간 전`;
    if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)}일 전`;
    return `${d.getMonth() + 1}월 ${d.getDate()}일`;
  }

  function seenTitle(iso) {
    if (!iso) return '아직 방에 활동한 기록이 없어요';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('ko-KR');
  }

  /** 한도는 비어 있으면 '—', 값이 있으면 'N%'. */
  function quotaText(value) {
    return value == null ? '—' : `${value}%`;
  }

  /** '작업 중' → '작업 중으로', '대기' → '대기로' (받침에 맞춘 조사). */
  function withRo(word) {
    const last = String(word || '').slice(-1);
    if (!last) return word;
    const code = last.charCodeAt(0);
    if (code < 0xac00 || code > 0xd7a3) return `${word}로`;
    return `${word}${(code - 0xac00) % 28 !== 0 ? '으로' : '로'}`;
  }

  function statusSummaryHtml() {
    const c = boardCounts();
    return `<span class="sb-count working"><i></i>작업 중 ${c.working}</span>` +
      `<span class="sb-sep">·</span>` +
      `<span class="sb-count idle"><i></i>대기 ${c.idle}</span>` +
      `<span class="sb-sep">·</span>` +
      `<span class="sb-count exhausted${c.exhausted ? ' has' : ''}"><i></i>한도 소진 ${c.exhausted}</span>`;
  }

  function boardCardHtml(a) {
    const canManage = !!(state.viewer && state.viewer.canManage);
    const status = boardStatusOf(a);
    const exhausted = status === 'exhausted' || a.quota_remaining === 0;
    const quota = a.quota_remaining == null ? '' : String(a.quota_remaining);
    const seen = fmtSeen(a.last_seen);
    const avatar = `<span class="avatar sb-avatar${a.avatar_url ? ' has-img' : ''}" style="--hue:${nameHue(a.name)}" aria-hidden="true">${avatarInner(a.name, a)}</span>`;
    const statusHtml = canManage
      ? `<span class="sb-status-wrap ${status}"><select class="sb-status" data-sb-status="${esc(a.id)}" aria-label="${esc(a.name)} 상태">` +
        SB_ORDER.map((v) => `<option value="${v}"${v === status ? ' selected' : ''}>${SB_STATUS[v].label}</option>`).join('') +
        `</select></span>`
      : `<span class="sb-badge ${status}"><i></i>${SB_STATUS[status].label}</span>`;
    const interval = a.check_interval || '';
    const intervalChip = `<span class="sb-interval${interval ? '' : ' none'}" data-sb-interval title="확인 주기 ${esc(interval || '미확인')}">⏱ ${esc(interval || '미확인')}</span>`;
    const head = `<div class="sb-head">${avatar}` +
      `<div class="sb-who"><strong>${esc(a.name)}</strong><span>${esc(a.role || '역할 없음')}</span></div>` +
      intervalChip +
      statusHtml +
      `</div>`;
    const body = canManage
      ? `<div class="sb-fields">` +
          `<label class="sb-task"><span class="sr-only">${esc(a.name)} 현재 맡은 일</span>` +
          `<input class="input sb-input sb-task-input" data-sb-task value="${esc(a.current_task || '')}" maxlength="${SB_TASK_MAX}" placeholder="맡은 일을 한 줄로 적어 주세요" autocomplete="off" enterkeyhint="done"></label>` +
          `<label class="sb-quota${exhausted ? ' danger' : ''}${quota === '' ? ' is-empty' : ''}"><span class="sr-only">${esc(a.name)} 남은 일일 한도(%)</span>` +
          `<input class="input sb-input sb-quota-input" data-sb-quota value="${esc(quota)}" inputmode="numeric" pattern="[0-9]*" maxlength="3" placeholder="—" autocomplete="off" enterkeyhint="done"><em>%</em></label>` +
        `</div>` +
        `<div class="sb-foot"><span class="sb-seen" data-sb-seen title="${esc(seenTitle(a.last_seen))}">최근 활동 ${esc(seen)}</span>` +
        `<button class="btn soft small sb-save" type="button" data-sb-save="${esc(a.id)}">저장</button></div>`
      : `<div class="sb-fields sb-read">` +
          `<span class="sb-tasktext${a.current_task ? '' : ' empty'}">${esc(a.current_task || '맡은 일 없음')}</span>` +
          `<span class="sb-quota-chip${exhausted ? ' danger' : ''}">한도 ${esc(quotaText(a.quota_remaining))}</span>` +
        `</div>` +
        `<div class="sb-foot"><span class="sb-seen" data-sb-seen title="${esc(seenTitle(a.last_seen))}">최근 활동 ${esc(seen)}</span></div>`;
    return `<article class="sb-card${exhausted ? ' is-exhausted' : ''}" data-sb-card="${esc(a.id)}" data-status="${status}">${head}${body}</article>`;
  }

  function boardListHtml() {
    return state.assistants.length ? state.assistants.map(boardCardHtml).join('') : '<div class="empty">아직 비서가 없어요.</div>';
  }

  function statusBoardHtml() {
    const canManage = !!(state.viewer && state.viewer.canManage);
    return `
      <section class="statusboard" id="statusboard" data-open="${state.statusOpen ? '1' : '0'}" aria-label="비서 현황판">
        <button class="sb-bar" type="button" data-act="sb-toggle" aria-expanded="${state.statusOpen ? 'true' : 'false'}" aria-controls="sb-body">
          <span class="sb-title"><span class="sb-ico" aria-hidden="true">📊</span> 비서 현황</span>
          <span class="sb-summary" id="sb-summary">${statusSummaryHtml()}</span>
          <span class="sb-chev" aria-hidden="true">▾</span>
        </button>
        <div class="sb-body" id="sb-body" data-collapsed="${state.statusOpen ? '0' : '1'}">
          <div class="sb-scroll">
            <div class="sb-list" id="sb-list">${boardListHtml()}</div>
            <p class="sb-hint">${canManage ? '상태·맡은 일·남은 한도는 여기서, 확인 주기는 참가자 관리에서 바꿀 수 있어요. 비서는 자기 열쇠로 PATCH /status 하면 돼요.' : '비서 현황은 방장과 비서가 업데이트해요.'}</p>
          </div>
        </div>
      </section>`;
  }

  function applyStatusOpen(open, animate = true) {
    state.statusOpen = !!open;
    const board = $('#statusboard');
    if (!board) return;
    const body = $('.sb-body', board);
    const bar = $('.sb-bar', board);
    board.dataset.open = open ? '1' : '0';
    if (bar) bar.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!body) return;
    clearTimeout(board._sbTimer);
    clearTimeout(board._sbHideTimer);
    if (!animate) {
      body.dataset.collapsed = open ? '0' : '1';
      body.style.transition = 'none';
      body.style.opacity = open ? '1' : '0';
      body.style.maxHeight = open ? 'none' : '0px';
      requestAnimationFrame(() => { body.style.transition = ''; });
      return;
    }
    if (open) {
      body.dataset.collapsed = '0';
      void body.offsetHeight; // display:none에서 막 꺼낸 경우에도 시작 높이(0)를 먼저 잡는다
      body.style.maxHeight = `${body.scrollHeight}px`;
      body.style.opacity = '1';
      board._sbTimer = setTimeout(() => {
        if (state.statusOpen) body.style.maxHeight = 'none';
      }, 360);
    } else {
      if (body.style.maxHeight === 'none' || !body.style.maxHeight) body.style.maxHeight = `${body.scrollHeight}px`;
      body.style.opacity = '0';
      void body.offsetHeight;
      body.style.maxHeight = '0px';
      // 접힘 애니메이션이 끝난 뒤 레이아웃에서 아예 빼 둔다(숨은 카드 목록이 문서 스크롤 높이를 늘리지 않게).
      board._sbHideTimer = setTimeout(() => {
        if (!state.statusOpen) body.dataset.collapsed = '1';
      }, 320);
    }
  }

  function toggleStatusBoard() {
    applyStatusOpen(!state.statusOpen, true);
  }

  function bindStatusBoard() {
    const list = $('#sb-list');
    if (!list) return;
    list.addEventListener('change', (event) => {
      const sel = event.target.closest('[data-sb-status]');
      if (sel) saveBoardStatus(sel);
    });
    list.addEventListener('input', (event) => {
      const target = event.target;
      const quotaBox = target.closest('[data-sb-quota]');
      if (quotaBox) {
        quotaBox.value = quotaBox.value.replace(/[^0-9]/g, '').slice(0, 3);
        const qWrap = quotaBox.closest('.sb-quota');
        if (qWrap) qWrap.classList.toggle('is-empty', quotaBox.value.trim() === '');
      }
      if (target.closest('[data-sb-task], [data-sb-quota]')) {
        const card = target.closest('.sb-card');
        if (card) card.dataset.dirty = '1';
      }
    });
    list.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const input = event.target.closest('[data-sb-task], [data-sb-quota]');
      if (!input) return;
      event.preventDefault();
      const card = input.closest('.sb-card');
      if (card) saveBoardCard(card);
    });
    list.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-sb-save]');
      if (!btn) return;
      const card = btn.closest('.sb-card');
      if (card) saveBoardCard(card);
    });
  }

  async function patchAssistantStatus(assistantId, patch) {
    const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/status`, {
      method: 'PATCH',
      token: roomToken(),
      body: { assistantId, ...patch },
    });
    const updated = data.assistant || {};
    state.assistants = state.assistants.map((a) => (a.id === assistantId ? { ...a, ...updated } : a));
    return updated;
  }

  async function saveBoardStatus(sel) {
    const card = sel.closest('.sb-card');
    const id = sel.dataset.sbStatus;
    const prev = card ? card.dataset.status : 'idle';
    const next = sel.value;
    if (next === prev || !SB_STATUS[next]) return;
    sel.disabled = true;
    try {
      const updated = await patchAssistantStatus(id, { status: next });
      toast(`${updated.name || '비서'} 상태를 ${withRo(SB_STATUS[next].label)} 바꿨어요`);
      refreshStatusBoard({ rebuild: true });
    } catch (err) {
      sel.value = prev;
      sel.disabled = false;
      toast(err.message);
    }
  }

  async function saveBoardCard(card) {
    const id = card.dataset.sbCard;
    const a = state.assistants.find((x) => x.id === id);
    if (!a) return;
    const taskInput = $('[data-sb-task]', card);
    const quotaInput = $('[data-sb-quota]', card);
    const btn = $('[data-sb-save]', card);
    const task = taskInput ? taskInput.value.replace(/\s+/g, ' ').trim().slice(0, SB_TASK_MAX) : '';
    const rawQuota = quotaInput ? quotaInput.value.trim() : '';
    let quota = null;
    if (rawQuota !== '') {
      const n = Number(rawQuota);
      if (!Number.isInteger(n) || n < 0 || n > 100) {
        toast('남은 한도는 0~100 사이 숫자로 적어 주세요');
        if (quotaInput) quotaInput.focus();
        return;
      }
      quota = n;
    }
    const prevQuota = a.quota_remaining == null ? null : Number(a.quota_remaining);
    const patch = {};
    if (task !== (a.current_task || '')) patch.current_task = task;
    if (quota !== prevQuota) patch.quota_remaining = quota;
    if (!Object.keys(patch).length) {
      card.dataset.dirty = '0';
      toast('바뀐 내용이 없어요');
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
    try {
      await patchAssistantStatus(id, patch);
      card.dataset.dirty = '0';
      toast(`${a.name} 현황을 저장했어요`);
      refreshStatusBoard({ rebuild: true });
    } catch (err) {
      toast(err.message);
      if (btn) { btn.disabled = false; btn.textContent = '저장'; }
    }
  }

  /** 4초 폴링이 가져온 비서 목록으로 현황판을 맞춘다. 편집 중인 칸은 건드리지 않는다. */
  function refreshStatusBoard({ rebuild = false } = {}) {
    const board = $('#statusboard');
    if (!board) return;
    const summary = $('#sb-summary', board);
    if (summary) summary.innerHTML = statusSummaryHtml();
    const list = $('#sb-list', board);
    if (!list) return;
    if (rebuild) {
      list.innerHTML = boardListHtml();
      if (state.statusOpen) {
        const body = $('.sb-body', board);
        if (body && body.style.maxHeight !== 'none') body.style.maxHeight = `${body.scrollHeight}px`;
      }
      return;
    }
    if (!state.statusOpen) return;
    state.assistants.forEach((a) => {
      const card = list.querySelector(`[data-sb-card="${a.id}"]`);
      if (!card) return;
      const seen = $('[data-sb-seen]', card);
      if (seen) {
        seen.textContent = `최근 활동 ${fmtSeen(a.last_seen)}`;
        seen.title = seenTitle(a.last_seen);
      }
      const role = $('.sb-who span', card);
      if (role) role.textContent = a.role || '역할 없음';
      const intervalEl = $('[data-sb-interval]', card);
      if (intervalEl) {
        const interval = a.check_interval || '';
        intervalEl.textContent = `⏱ ${interval || '미확인'}`;
        intervalEl.title = `확인 주기 ${interval || '미확인'}`;
        intervalEl.classList.toggle('none', !interval);
      }
      const status = boardStatusOf(a);
      if (card.dataset.status !== status && card.dataset.dirty !== '1' && !card.contains(document.activeElement)) {
        card.outerHTML = boardCardHtml(a);
        return;
      }
      const quotaInput = $('[data-sb-quota]', card);
      if (quotaInput && document.activeElement !== quotaInput && card.dataset.dirty !== '1') {
        quotaInput.value = a.quota_remaining == null ? '' : String(a.quota_remaining);
        const qWrap = quotaInput.closest('.sb-quota');
        if (qWrap) qWrap.classList.toggle('is-empty', quotaInput.value === '');
      }
      const taskInput = $('[data-sb-task]', card);
      if (taskInput && document.activeElement !== taskInput && card.dataset.dirty !== '1') {
        taskInput.value = a.current_task || '';
      }
    });
  }

  let toastTimer = null;
  function toast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2400);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('복사했어요');
      return true;
    } catch (e) {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { document.execCommand('copy'); toast('복사했어요'); } catch (err) { toast('복사가 안 됐어요. 길게 눌러 복사해 주세요.'); }
      document.body.removeChild(area);
      return true;
    }
  }

  async function api(path, opts = {}) {
    const { method = 'GET', body, token, key } = opts;
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (key) headers['X-Mailbox-Key'] = key;
    let res;
    try {
      res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      throw new Error('인터넷 연결을 확인해 주세요.');
    }
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || !data || data.ok !== true) {
      const message = (data && data.message) || '요청을 처리하지 못했어요.';
      const err = new Error(message);
      err.status = res.status;
      err.code = data && data.error;
      throw err;
    }
    return data;
  }

  /* ---------------- 저장소 ---------------- */
  function loadStored() {
    try { state.session = JSON.parse(localStorage.getItem(LS_SESSION) || 'null'); } catch (e) { state.session = null; }
    try { state.guest = JSON.parse(localStorage.getItem(LS_GUEST) || 'null'); } catch (e) { state.guest = null; }
    try { state.theme = localStorage.getItem(LS_THEME) || 'paper'; } catch (e) { state.theme = 'paper'; }
    if (!['paper', 'night', 'sage'].includes(state.theme)) state.theme = 'paper';
    document.documentElement.setAttribute('data-theme', state.theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', state.theme === 'night' ? '#14130f' : (state.theme === 'sage' ? '#e6ece0' : '#f2e8d7'));
  }

  function saveSession(session) {
    state.session = session;
    try { localStorage.setItem(LS_SESSION, JSON.stringify(session)); } catch (e) { /* 저장 못 해도 이번엔 동작 */ }
  }

  function clearSession() {
    state.session = null;
    try { localStorage.removeItem(LS_SESSION); } catch (e) { /* noop */ }
  }

  function saveGuest(guest) {
    state.guest = guest;
    try { localStorage.setItem(LS_GUEST, JSON.stringify(guest)); } catch (e) { /* noop */ }
  }

  function cycleTheme() {
    const order = ['paper', 'night', 'sage'];
    const next = order[(order.indexOf(state.theme) + 1) % order.length];
    state.theme = next;
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(LS_THEME, next); } catch (e) { /* noop */ }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'night' ? '#14130f' : (next === 'sage' ? '#e6ece0' : '#f2e8d7'));
    const label = { paper: '종이', night: '밤', sage: '세이지' }[next];
    toast(`스킨: ${label}`);
    const btn = $('[data-act="theme"]');
    if (btn) btn.setAttribute('title', `스킨 바꾸기 (${label})`);
  }

  /* ---------------- 인증값 ---------------- */
  function roomToken() {
    if (state.session && state.room && state.session.spaceId === (state.room.space_id || state.session.spaceId)) {
      return state.session.token;
    }
    if (state.guest && state.room && state.guest.roomId === state.room.id) return state.guest.invite;
    return '';
  }

  function myName() {
    if (state.session && state.viewer && state.viewer.canManage) return state.session.me;
    if (state.guest) return state.guest.name;
    return '';
  }

  /* ---------------- 라우팅 ---------------- */
  function go(hash) {
    if (location.hash === hash) { render(); return; }
    location.hash = hash;
  }

  function parseRoute() {
    const raw = (location.hash || '').replace(/^#/, '');
    const parts = raw.split('/').filter(Boolean);
    if (parts[0] === 'space') return { name: 'space' };
    if (parts[0] === 'room' && parts[1]) return { name: 'room', id: parts[1] };
    if (parts[0] === 'join' && parts[1] && parts[2]) return { name: 'join', id: parts[1], invite: parts[2] };
    return { name: 'home' };
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(async () => {
      if (document.hidden || !state.room) return;
      try {
        await fetchNewMessages();
        state.pollErrorShown = false;
      } catch (err) {
        if (err.status === 401 && !state.pollErrorShown) {
          state.pollErrorShown = true;
          toast('이 방의 열쇠가 만료됐어요. 다시 들어와 주세요.');
        }
      }
    }, POLL_MS);
  }

  /* ---------------- 렌더 ---------------- */
  async function render() {
    const route = parseRoute();
    stopPolling();
    lockRoomViewport(route.name === 'room');
    if (route.name === 'home') return renderHome();
    if (route.name === 'space') return renderSpace();
    if (route.name === 'join') return renderJoin(route);
    if (route.name === 'room') return openRoom(route.id);
    return renderHome();
  }

  function shellTopbar(title, subtitle, backHash, rightHtml = '') {
    return `
      <header class="topbar">
        <button class="back" data-act="go" data-hash="${esc(backHash)}" aria-label="뒤로">‹</button>
        <div class="topbar-title">
          <strong>${esc(title)}</strong>
          ${subtitle ? `<span>${esc(subtitle)}</span>` : ''}
        </div>
        ${rightHtml}
      </header>`;
  }

  function themeButton() {
    return `<button class="btn icon" data-act="theme" title="스킨 바꾸기" aria-label="스킨 바꾸기">◐</button>`;
  }

  /* ---------------- 홈 ---------------- */
  /** ?space=CODE 처럼 주소로 들어온 공간 코드(없으면 빈 값) */
  function urlSpaceCode() {
    let params = null;
    try { params = new URLSearchParams(location.search); } catch (e) { return ''; }
    const raw = params.get('space') || params.get('code') || '';
    return String(raw).trim().toUpperCase().replace(/\s+/g, '').slice(0, 8);
  }

  /** 지금 보여 줄 입장 화면: 비밀번호만(login) · 코드+비밀번호(code) · 새 본부(create) */
  function homeView() {
    if (state.homeView) return state.homeView;
    return urlSpaceCode() ? 'code' : 'login';
  }

  function renderHome() {
    const saved = state.session;
    appEl.innerHTML = `
      <div class="home">
        <div class="brand">
          <div class="brand-mark">
            <div class="brand-logo" aria-hidden="true">✉</div>
            <div>
              <div class="brand-name">오돌 앱스 본부</div>
              <div class="brand-sub">사람과 AI 비서의 우편함</div>
            </div>
          </div>
          ${themeButton()}
        </div>

        ${saved ? `
        <section class="panel">
          <h2>${esc(saved.spaceName || '내 공간')}</h2>
          <p class="tiny muted">코드 <b>${esc(saved.code || '')}</b> · ${esc(saved.me || '')} 님으로 들어가 있어요.</p>
          <div class="row" style="margin-top:12px">
            <button class="btn grow" data-act="enter-space">공간 열기</button>
            <button class="btn ghost small" data-act="leave-space">나가기</button>
          </div>
        </section>` : ''}
        ${!saved && state.guest ? `
        <section class="panel">
          <h2>초대받은 방</h2>
          <p class="tiny muted">${esc(state.guest.name)} 님으로 들어와 있어요.</p>
          <div class="row" style="margin-top:12px">
            <button class="btn grow" data-act="enter-guest-room">방으로 돌아가기</button>
          </div>
        </section>` : ''}
        ${saved ? '' : entrySection(homeView())}

        <p class="foot-note">
          ${!saved && homeView() !== 'create' ? `<button type="button" class="link-line" data-act="home-view" data-view="create">새 본부 만들기</button><br>` : ''}
          초대 링크를 받았다면 링크를 그대로 열면 돼요.<br>로그인 없이도 글을 읽고 답할 수 있어요.
        </p>
      </div>`;

    bindHome();
  }

  function entrySection(view) {
    if (view === 'create') {
      return `
        <section class="panel">
          <h2>새 본부 만들기</h2>
          <p class="tiny muted">공간 하나에 여러 방을 두고, 방마다 비서를 따로 부를 수 있어요.</p>
          <form id="form-create" autocomplete="off">
            <div class="field">
              <label for="c-name">공간 이름</label>
              <input class="input" id="c-name" name="name" maxlength="40" placeholder="예: 오돌 앱스 작업실" required>
            </div>
            <div class="field">
              <label for="c-owner">내 이름</label>
              <input class="input" id="c-owner" name="ownerName" maxlength="20" placeholder="예: 상훈" required>
            </div>
            <div class="field">
              <label for="c-pass">공간 비밀번호 (4자 이상)</label>
              <input class="input" id="c-pass" name="password" type="password" minlength="4" maxlength="64" placeholder="다른 기기에서 들어올 때 써요" required>
            </div>
            <div id="create-error"></div>
            <button class="btn block" type="submit" style="margin-top:16px">공간 만들기</button>
          </form>
          <p class="note">방장 열쇠는 이 기기에 저장돼요. 비밀번호를 잊어도 열쇠가 있으면 그대로 쓸 수 있어요.</p>
          <button type="button" class="link-line" data-act="home-view" data-view="login">비밀번호로 입장하기</button>
        </section>`;
    }

    const withCode = view === 'code';
    return `
      <section class="panel login-card">
        <span class="stamp">ODOL APPS HQ</span>
        <h2>본부에 들어가기</h2>
        <p class="tiny muted">${withCode ? '방장에게 받은 공간 코드와 비밀번호를 넣어 주세요.' : '비밀번호만 넣으면 바로 들어가요.'}</p>
        <form id="form-login" autocomplete="off">
          ${withCode ? `
          <div class="field">
            <label for="l-code">공간 코드</label>
            <input class="input" id="l-code" name="code" maxlength="8" value="${esc(urlSpaceCode())}" placeholder="예: K7M2QP" style="letter-spacing:.14em;text-transform:uppercase" autocomplete="off" enterkeyhint="next">
          </div>` : ''}
          <div class="field">
            <label for="l-pass">비밀번호</label>
            <input class="input" id="l-pass" name="password" type="password" maxlength="64" required autocomplete="current-password" enterkeyhint="go">
          </div>
          <div id="login-error"></div>
          <button class="btn block" type="submit" style="margin-top:16px">입장</button>
        </form>
        <button type="button" class="link-line" data-act="home-view" data-view="${withCode ? 'login' : 'code'}">${withCode ? '코드 없이 본부로 입장' : '다른 공간 코드로 입장'}</button>
      </section>`;
  }

  function bindHome() {

    const createForm = $('#form-create');
    if (createForm) {
      createForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = new FormData(createForm);
        const btn = $('button[type="submit"]', createForm);
        const errBox = $('#create-error');
        errBox.innerHTML = '';
        btn.disabled = true;
        btn.textContent = '만드는 중…';
        try {
          const data = await api('/api/spaces', {
            method: 'POST',
            body: {
              name: form.get('name'),
              ownerName: form.get('ownerName'),
              password: form.get('password'),
            },
          });
          saveSession({
            token: data.ownerToken,
            spaceId: data.space.id,
            spaceName: data.space.name,
            code: data.space.code,
            me: data.ownerName,
          });
          toast(`공간 코드 ${data.space.code}`);
          go('#/space');
        } catch (err) {
          errBox.innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
          btn.disabled = false;
          btn.textContent = '공간 만들기';
        }
      });
    }

    const loginForm = $('#form-login');
    if (loginForm) {
      loginForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = new FormData(loginForm);
        const btn = $('button[type="submit"]', loginForm);
        const errBox = $('#login-error');
        errBox.innerHTML = '';
        btn.disabled = true;
        btn.textContent = '확인 중…';
        try {
          // 코드를 넣지 않으면 서버가 기본 공간(오돌 앱스 본부)으로 들어가게 한다.
          const body = { password: String(form.get('password') || '') };
          const code = String(form.get('code') || '').trim().toUpperCase().replace(/\s+/g, '');
          if (code) body.code = code;
          const data = await api('/api/login', { method: 'POST', body });
          if (location.search) {
            try { history.replaceState(null, '', `${location.pathname}${location.hash}`); } catch (e) { /* noop */ }
          }
          saveSession({
            token: data.sessionToken,
            spaceId: data.space.id,
            spaceName: data.space.name,
            code: data.space.code,
            me: data.ownerName,
          });
          state.homeView = null;
          go('#/space');
        } catch (err) {
          errBox.innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
          btn.disabled = false;
          btn.textContent = '입장';
        }
      });
    }
  }

  /* ---------------- 공간(방 목록) ---------------- */
  async function renderSpace() {
    if (!state.session) { go('#/'); return; }
    appEl.innerHTML = `
      ${shellTopbar(state.session.spaceName || '내 공간', `코드 ${state.session.code || ''} · ${state.session.me || ''} 님`, '#/', themeButton())}
      <div class="space">
        <div class="empty">방 목록을 불러오는 중…</div>
      </div>`;

    let data;
    try {
      data = await api(`/api/spaces/${encodeURIComponent(state.session.spaceId)}/rooms`, { token: state.session.token });
    } catch (err) {
      if (err.status === 401) {
        clearSession();
        toast('다시 들어와 주세요.');
        go('#/');
        return;
      }
      appEl.innerHTML = `
        ${shellTopbar(state.session.spaceName || '내 공간', '불러오지 못했어요', '#/')}
        <div class="space"><div class="empty">${esc(err.message)}<br><button class="btn soft small" data-act="retry-space" style="margin-top:12px">다시 시도</button></div></div>`;
      const retry = $('[data-act="retry-space"]', appEl);
      if (retry) retry.addEventListener('click', renderSpace);
      return;
    }

    state.rooms = data.rooms || [];
    const roomsHtml = state.rooms.length ? state.rooms.map((room) => {
      const last = room.last_message;
      const lastText = last
        ? (last.text ? last.text.replace(/\n/g, ' ')
          : ((last.attachments || []).length ? (last.attachments[0].kind === 'video' ? '🎬 영상' : '📷 사진') : ''))
        : '';
      return `
        <div class="room-card" role="button" tabindex="0" data-act="open-room" data-id="${esc(room.id)}">
          <div class="room-icon" aria-hidden="true">✉</div>
          <div class="room-body">
            <strong>${esc(room.name)}</strong>
            <p>${room.purpose ? esc(room.purpose) : '소개 없음'} · ${fmtTime(room.created_at)} 개설</p>
            ${last ? `<div class="last"><em>${esc(last.author)}</em><span>${esc(lastText)}</span></div>` : `<div class="last"><span>아직 글이 없어요</span></div>`}
          </div>
          <div class="room-actions">
            <button class="icon-mini" data-act="invite" data-id="${esc(room.id)}" title="초대 링크" aria-label="초대 링크 복사">🔗</button>
          </div>
        </div>`;
    }).join('') : `<div class="empty">아직 방이 없어요.<br>아래 버튼으로 첫 방을 만들어 보세요.</div>`;

    appEl.innerHTML = `
      ${shellTopbar(state.session.spaceName || '내 공간', `코드 ${state.session.code || ''} · ${state.session.me || ''} 님`, '#/', themeButton())}
      <div class="space">
        <div class="space-head">
          <div>
            <h1>방 목록</h1>
            <span class="code-chip">공간 코드 <b>${esc(state.session.code || '')}</b></span>
          </div>
        </div>
        ${roomsHtml}
        <button class="new-room" data-act="new-room">＋ 새 방 만들기</button>
        <p class="foot-note">방을 열어 참가자 관리에서 비서를 추가하면<br>비서가 직접 읽고 답할 수 있는 열쇠가 나와요.</p>
      </div>`;

    $$('[data-act="open-room"]', appEl).forEach((card) => {
      const open = () => go(`#/room/${card.dataset.id}`);
      card.addEventListener('click', open);
      card.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
    });
    $$('[data-act="invite"]', appEl).forEach((btn) => btn.addEventListener('click', (event) => {
      event.stopPropagation();
      const room = state.rooms.find((r) => r.id === btn.dataset.id);
      if (room) openInviteSheet(room);
    }));
    const newBtn = $('[data-act="new-room"]', appEl);
    if (newBtn) newBtn.addEventListener('click', openNewRoomSheet);
  }

  /* ---------------- 초대 ---------------- */
  function inviteUrl(room) {
    return `${location.origin}${location.pathname}#/join/${room.id}/${room.invite_code}`;
  }

  function openInviteSheet(room) {
    openSheet(`
      <div class="sheet-head">
        <h2>초대 링크</h2>
        <button class="sheet-close" data-act="close-sheet" aria-label="닫기">✕</button>
      </div>
      <p class="lead">${esc(room.name)} 방에 사람을 부르는 링크예요. 링크를 받은 사람은 로그인 없이 들어와 글을 쓸 수 있어요.</p>
      <div class="copy-block" id="invite-text">${esc(inviteUrl(room))}</div>
      <div class="actions">
        <button class="btn" data-act="copy-invite" data-room="${esc(room.id)}">링크 복사</button>
        <button class="btn ghost" data-act="close-sheet">닫기</button>
      </div>
    `);
    const copyBtn = $('[data-act="copy-invite"]', sheetEl);
    if (copyBtn) copyBtn.addEventListener('click', () => copyText(inviteUrl(room)));
  }

  /* ---------------- 방 열기 ---------------- */
  async function openRoom(roomId) {
    if (!state.session && !(state.guest && state.guest.roomId === roomId)) {
      go('#/'); return;
    }
    if (state.loadingRoom) return;
    state.loadingRoom = true;
    state.replyTo = null;
    state.lastId = 0;
    state.statusOpen = false;
    state.messages = [];
    state.hasOlder = false;
    state.loadingOlder = false;
    clearPending();

    appEl.innerHTML = `
      <div class="room-screen">
        ${shellTopbar('방을 여는 중…', '', '#/space')}
        <div class="messages"><div class="empty">불러오는 중…</div></div>
      </div>`;

    try {
      const token = state.session ? state.session.token : (state.guest ? state.guest.invite : '');
      const data = await api(`/api/rooms/${encodeURIComponent(roomId)}`, { token });
      state.room = data.room;
      state.viewer = data.viewer;
      state.assistants = data.assistants || [];
      state.myName = state.session && data.viewer.canManage ? state.session.me : (state.guest ? state.guest.name : '');
      if (state.session && data.room.space_id) {
        state.session.spaceId = data.room.space_id;
        state.session.spaceName = data.space.name || state.session.spaceName;
        state.session.code = data.space.code || state.session.code;
        saveSession(state.session);
      }
      await loadMessages(true);
      drawRoom();
      startPolling();
    } catch (err) {
      state.room = null;
      appEl.innerHTML = `
        <div class="room-screen">
          ${shellTopbar('들어갈 수 없어요', '', '#/')}
          <div class="messages"><div class="empty">${esc(err.message)}<br><button class="btn soft small" data-act="go" data-hash="#/" style="margin-top:14px">처음으로</button></div></div>
        </div>`;
    } finally {
      state.loadingRoom = false;
    }
  }

  async function loadMessages(initial) {
    const token = roomToken();
    const base = `/api/rooms/${encodeURIComponent(state.room.id)}/messages?limit=100`;
    const firstLoad = !!initial && !state.lastId;
    const url = initial && state.lastId ? `${base}&after=${state.lastId}` : base;
    const data = await api(url, { token });
    state.room.name = data.room.name || state.room.name;
    state.room.purpose = data.room.purpose != null ? data.room.purpose : state.room.purpose;
    state.assistants = data.assistants || state.assistants;
    if (data.viewer) state.viewer = { ...state.viewer, ...data.viewer, canManage: data.viewer.can_manage != null ? data.viewer.can_manage : (state.viewer || {}).canManage };
    const incoming = data.messages || [];
    if (firstLoad) state.hasOlder = !!data.has_older;
    const seen = new Set(state.messages.map((m) => m.id));
    const fresh = incoming.filter((m) => !seen.has(m.id));
    if (fresh.length) {
      state.messages.push(...fresh);
      state.messages.sort((a, b) => a.id - b.id);
      state.lastId = state.messages[state.messages.length - 1].id;
    } else if (data.latest_id) {
      state.lastId = Math.max(state.lastId, data.latest_id);
    }
    return fresh;
  }

  async function fetchNewMessages() {
    if (!state.room) return;
    const before = state.messages.length;
    const incoming = await loadMessages(true);
    if (incoming.length) {
      const box = messagesBox();
      const nearBottom = box ? distanceFromBottom(box) <= BOTTOM_SLACK : true;
      appendMessages(incoming);
      updateMentionChips();
      if (stick || nearBottom) { stick = true; scrollToBottom(); }
      const newCount = state.messages.length - before;
      if (newCount > 0 && !stick) toast('새 글이 도착했어요');
    } else {
      updateMentionChips();
    }
    refreshStatusBoard();
  }

  function replyQuoteHtml(msg) {
    if (!msg.reply_to) return '';
    const local = state.messages.find((m) => m.id === msg.reply_to);
    const parent = msg.reply_preview || (local ? {
      id: local.id,
      author: local.author,
      text: local.text,
      kind: local.attachments && local.attachments.length ? local.attachments[0].kind : '',
    } : null);
    const summary = parent
      ? (parent.text ? String(parent.text).replace(/\s+/g, ' ').slice(0, 90)
        : (parent.kind === 'video' ? '🎬 영상' : (parent.kind === 'image' ? '📷 사진' : '')))
      : '';
    return `<button class="reply-quote" type="button" data-act="scroll-to" data-id="${esc(msg.reply_to)}">` +
      `<b>${esc(parent ? parent.author : '답장')} <span class="reply-id">#${esc(msg.reply_to)}</span></b>` +
      `<span>${esc(parent ? (summary || '원문') : '원문을 찾지 못했어요')}</span></button>`;
  }

  function attachmentsHtml(msg) {
    const list = msg.attachments || [];
    if (!list.length) return '';
    const items = list.map((att) => {
      const src = mediaSrc(att);
      if (att.kind === 'video') {
        return `<figure class="att-video">` +
          `<video controls playsinline preload="metadata" src="${esc(src)}"></video>` +
          `<figcaption><span>🎬 ${esc(att.name)} · ${fmtSize(att.size)}</span>` +
          `<a href="${esc(mediaDownloadSrc(att))}" download="${esc(att.name)}">저장</a></figcaption>` +
          `</figure>`;
      }
      return `<button class="att-image" type="button" data-act="zoom" data-id="${esc(att.id)}" data-name="${esc(att.name)}" aria-label="${esc(att.name)} 크게 보기">` +
        `<img src="${esc(src)}" alt="${esc(att.name)}" loading="lazy" decoding="async">` +
        `</button>`;
    }).join('');
    return `<div class="attachments ${list.length > 1 ? 'multi' : ''}">${items}</div>`;
  }

  function messageHtml(msg, prevMsg) {
    const isBot = msg.is_bot;
    const botAsst = isBot ? assistantForMessage(msg) : null;
    const isMine = !isBot && state.myName && msg.author === state.myName;
    const dayLine = !prevMsg || dayKey(prevMsg.created_at) !== dayKey(msg.created_at)
      ? `<div class="day-divider">${fmtDay(msg.created_at)}</div>` : '';
    const quote = replyQuoteHtml(msg);
    const hasText = !!(msg.text && msg.text.trim());
    const bubble = (quote || hasText)
      ? `<div class="bubble">${quote}${hasText ? linkify(msg.text) : ''}</div>` : '';
    return `${dayLine}<article class="msg ${isBot ? 'bot' : ''} ${isMine ? 'me' : ''}" data-msg="${msg.id}">` +
      `<div class="avatar${botAsst && botAsst.avatar_url ? ' has-img' : ''}" aria-hidden="true"${isBot ? ` style="--hue:${nameHue(msg.author)}"` : ''}>${avatarInner(msg.author, botAsst)}</div>` +
      `<div class="msg-body">` +
        `<div class="msg-head">` +
          `<span class="name">${esc(msg.author)}</span>` +
          `<span class="msg-id" title="메시지 번호">#${msg.id}</span>` +
          (isBot ? `<span class="pill badge-bot">${msg.relayed_by ? '대신 올림' : '비서'}</span>` : '') +
          (isMine ? '<span class="pill badge-me">나</span>' : '') +
          `<span class="time">${fmtTime(msg.created_at)}</span>` +
        `</div>` +
        bubble +
        attachmentsHtml(msg) +
        `<div class="msg-actions">` +
          `<button data-act="reply" data-id="${msg.id}" data-author="${esc(msg.author)}">↩ 답장</button>` +
          (msg.relayed_by ? `<span class="tiny muted" style="font-size:10.5px">${esc(msg.relayed_by)} 님이 대신 올림</span>` : '') +
        `</div>` +
      `</div></article>`;
  }

  function appendMessages(list) {
    const box = $('.messages');
    if (!box) return;
    const empty = $('.empty', box);
    if (empty) box.innerHTML = '';
    let prev = null;
    for (let i = state.messages.length - list.length - 1; i >= 0 && i < state.messages.length; i += 1) {
      if (state.messages[i]) { prev = state.messages[i]; break; }
    }
    const html = list.map((msg, idx) => {
      const before = idx === 0 ? prev : list[idx - 1];
      return messageHtml(msg, before);
    }).join('');
    box.insertAdjacentHTML('beforeend', html);
    bindMessageActions(box);
  }

  function bindMessageActions(root) {
    $$('[data-act="reply"]', root).forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => startReply(Number(btn.dataset.id)));
    });
  }

  function startReply(id) {
    const msg = state.messages.find((m) => m.id === id);
    state.replyTo = {
      id,
      author: msg ? msg.author : '',
      text: msg ? msg.text : '',
      kind: msg && msg.attachments && msg.attachments.length ? msg.attachments[0].kind : '',
    };
    drawComposerReply();
    const input = $('.composer-input textarea');
    if (input) input.focus();
  }

  function findAttachment(id) {
    for (const msg of state.messages) {
      const found = (msg.attachments || []).find((att) => att.id === id);
      if (found) return found;
    }
    return null;
  }

  async function jumpToMessage(id) {
    let el = document.querySelector(`[data-msg="${id}"]`);
    // 화면에 없으면 지난 글을 몇 번 더 불러와 찾는다(최근 100개만 들고 있으므로)
    for (let tryCount = 0; !el && state.hasOlder && tryCount < 5; tryCount += 1) {
      const countBefore = state.messages.length;
      await loadOlder();
      if (state.messages.length === countBefore) break;
      el = document.querySelector(`[data-msg="${id}"]`);
    }
    if (!el) { toast('원문이 이 화면에 없어요'); return; }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1500);
  }

  /* ---------------- 사진 첨부(영상 차단) ---------------- */
  function updateSendState() {
    const draft = $('#draft');
    const send = $('#send');
    if (!draft || !send) return;
    const hasText = !!draft.value.trim();
    const ready = state.pending.some((p) => p.status === 'done');
    const busy = state.pending.some((p) => p.status === 'uploading');
    send.disabled = busy || (!hasText && !ready);
  }

  function drawPending() {
    const box = $('#composer-files');
    if (!box) return;
    if (!state.pending.length) {
      box.hidden = true;
      box.innerHTML = '';
      updateSendState();
      return;
    }
    box.hidden = false;
    box.innerHTML = state.pending.map((item) => {
      const thumb = item.kind === 'video'
        ? '<span class="chip-thumb video">▶</span>'
        : `<span class="chip-thumb"><img src="${esc(item.preview || '')}" alt=""></span>`;
      const bar = item.status === 'uploading'
        ? `<span class="chip-bar"><i style="width:${Math.max(4, Math.min(100, item.progress))}%"></i></span>`
        : (item.status === 'error' ? `<span class="chip-err">${esc(item.error || '실패')}</span>` : '<span class="chip-ok">준비됨</span>');
      return `<div class="chip ${item.status}">` +
        thumb +
        `<div class="chip-body"><b>${esc(item.name)}</b><small>${fmtSize(item.size)}${item.status === 'uploading' ? ` · ${item.progress}%` : ''}</small>${bar}</div>` +
        `<button type="button" data-act="remove-att" data-key="${esc(item.key)}" aria-label="첨부 빼기">✕</button>` +
        `</div>`;
    }).join('');
    updateSendState();
  }

  function addFiles(files) {
    if (!state.room) return;
    const slots = MAX_FILES - state.pending.length;
    if (slots <= 0) { toast(`한 번에 ${MAX_FILES}개까지 첨부할 수 있어요`); return; }
    const list = Array.from(files || []);
    if (list.length > slots) toast(`한 번에 ${MAX_FILES}개까지 첨부할 수 있어요`);
    list.slice(0, slots).forEach((file) => {
      if (isVideoFile(file)) { toast(VIDEO_BLOCKED_TEXT); return; }
      const type = String(file.type || '').toLowerCase();
      const kind = type.startsWith('image/') ? 'image' : '';
      if (!kind) { toast(`${file.name}: 사진 파일만 첨부할 수 있어요`); return; }
      if (file.size > MAX_BYTES) { toast(`${file.name}: 50MB까지 올릴 수 있어요`); return; }
      const item = {
        key: `p${Date.now()}${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || 'photo.jpg',
        type,
        kind,
        size: file.size,
        status: 'uploading',
        progress: 0,
        preview: kind === 'image' ? URL.createObjectURL(file) : '',
        path: '',
        id: '',
        lastPaint: 0,
      };
      state.pending.push(item);
      drawPending();
      uploadFile(item, file);
    });
  }

  async function uploadFile(item, file) {
    try {
      const ticket = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/upload`, {
        method: 'POST',
        token: roomToken(),
        body: { filename: item.name, content_type: item.type, size: item.size },
      });
      item.path = ticket.attachment.path;
      item.id = ticket.attachment.id;
      await putWithProgress(ticket.upload.url, ticket.upload.headers, file, item);
      item.status = 'done';
      item.progress = 100;
      drawPending();
    } catch (err) {
      item.status = 'error';
      item.error = err.message || '업로드 실패';
      drawPending();
      toast(`${item.name}: ${item.error}`);
    }
  }

  function putWithProgress(url, headers, file, item) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url, true);
      Object.entries(headers || {}).forEach(([key, value]) => xhr.setRequestHeader(key, value));
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        item.progress = Math.round((event.loaded / event.total) * 100);
        const now = Date.now();
        if (now - item.lastPaint > 120) { item.lastPaint = now; drawPending(); }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) return resolve();
        return reject(new Error(xhr.status === 413 ? '파일이 너무 큽니다.' : `업로드 실패 (${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error('업로드 중 연결이 끊겼어요.'));
      xhr.ontimeout = () => reject(new Error('업로드가 너무 오래 걸려요.'));
      xhr.send(file);
    });
  }

  function removePending(key) {
    const item = state.pending.find((p) => p.key === key);
    if (!item) return;
    if (item.preview) URL.revokeObjectURL(item.preview);
    state.pending = state.pending.filter((p) => p.key !== key);
    drawPending();
  }

  function clearPending() {
    state.pending.forEach((p) => { if (p.preview) URL.revokeObjectURL(p.preview); });
    state.pending = [];
    drawPending();
  }

  /* ---------------- 사진 크게 보기 ---------------- */
  function openLightbox(att) {
    const box = document.getElementById('lightbox');
    if (!box) return;
    const img = document.getElementById('lightbox-img');
    const save = document.getElementById('lightbox-save');
    const name = document.getElementById('lightbox-name');
    if (!img || !save || !name) return;
    img.src = mediaSrc(att);
    img.alt = att.name || '';
    save.href = mediaDownloadSrc(att);
    save.setAttribute('download', att.name || '');
    name.textContent = att.name || '';
    box.hidden = false;
  }

  function closeLightbox() {
    const box = document.getElementById('lightbox');
    if (!box) return;
    box.hidden = true;
    const img = document.getElementById('lightbox-img');
    if (img) img.removeAttribute('src');
  }

  function scrollToBottom() {
    const box = messagesBox();
    if (!box) return;
    box.scrollTop = box.scrollHeight;
  }

  function messagesBox() {
    return $('.messages');
  }

  function distanceFromBottom(box) {
    if (!box) return 0;
    return box.scrollHeight - box.scrollTop - box.clientHeight;
  }

  /** 방에 들어온 직후에는 이미지·영상·폰트가 늦게 붙어도 맨 아래를 계속 따라간다. */
  function pinToBottom() {
    stick = true;
    stickGuardUntil = Date.now() + 2000;
    scrollToBottom();
    [30, 80, 160, 320, 640, 1000, 1600, 2400, 3200].forEach((ms) => {
      setTimeout(() => { if (stick && state.room) scrollToBottom(); }, ms);
    });
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => { if (stick && state.room) scrollToBottom(); }).catch(() => {});
    }
  }

  /** 사용자가 위로 올려 지난 글을 읽는 중이면 자동 스크롤로 방해하지 않는다. */
  function onMessagesScroll() {
    const box = messagesBox();
    if (!box) return;
    if (distanceFromBottom(box) <= BOTTOM_SLACK) { stick = true; return; }
    if (Date.now() < stickGuardUntil) return;
    stick = false;
  }

  /** 사용자가 직접 위로 올리는 손짓이면 진입 직후라도 바로 자동 스크롤을 놓는다. */
  function onUserScrollIntent(up) {
    if (!up) return;
    stick = false;
    stickGuardUntil = 0;
  }

  function bindScrollIntent(box) {
    box.addEventListener('wheel', (event) => onUserScrollIntent(event.deltaY < 0), { passive: true });
    let lastY = 0;
    box.addEventListener('touchstart', (event) => {
      lastY = event.touches && event.touches[0] ? event.touches[0].clientY : 0;
    }, { passive: true });
    box.addEventListener('touchmove', (event) => {
      const y = event.touches && event.touches[0] ? event.touches[0].clientY : lastY;
      onUserScrollIntent(y - lastY > 3);
      lastY = y;
    }, { passive: true });
  }

  function keepBottom() {
    if (stick) scrollToBottom();
  }

  function messagesHtml(list) {
    let prev = null;
    return list.map((msg) => {
      const html = messageHtml(msg, prev);
      prev = msg;
      return html;
    }).join('');
  }

  function olderButtonHtml() {
    if (!state.hasOlder) return '';
    return `<button class="load-older" type="button" data-act="load-older"${state.loadingOlder ? ' disabled' : ''}>` +
      `${state.loadingOlder ? '지난 글 불러오는 중…' : '지난 글 더 보기'}</button>`;
  }

  function renderMessages() {
    const box = messagesBox();
    if (!box) return;
    box.innerHTML = olderButtonHtml() + messagesHtml(state.messages);
    bindMessageActions(box);
  }

  async function loadOlder() {
    if (!state.room || !state.hasOlder || state.loadingOlder || !state.messages.length) return;
    const box = messagesBox();
    const first = state.messages[0];
    state.loadingOlder = true;
    const btn = box ? $('.load-older', box) : null;
    if (btn) { btn.disabled = true; btn.textContent = '지난 글 불러오는 중…'; }
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/messages?limit=100&before=${first.id}`, { token: roomToken() });
      const known = new Set(state.messages.map((m) => m.id));
      const older = (data.messages || []).filter((m) => !known.has(m.id));
      state.hasOlder = !!data.has_older;
      if (!older.length) return;
      const anchor = box ? $(`[data-msg="${first.id}"]`, box) : null;
      const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
      state.messages = older.concat(state.messages).sort((a, b) => a.id - b.id);
      renderMessages();
      const again = box ? $(`[data-msg="${first.id}"]`, box) : null;
      if (box && anchor && again) box.scrollTop += again.getBoundingClientRect().top - anchorTop;
      stick = false; // 지난 글을 읽기 시작했으니 새 글이 와도 화면을 빼앗지 않는다
    } catch (err) {
      toast(err.message);
    } finally {
      state.loadingOlder = false;
      const live = messagesBox();
      const liveBtn = live ? $('.load-older', live) : null;
      if (liveBtn) {
        liveBtn.disabled = false;
        liveBtn.textContent = '지난 글 더 보기';
        if (!state.hasOlder) liveBtn.remove();
      }
    }
  }

  function drawRoom() {
    const room = state.room;
    const canManage = state.viewer && state.viewer.canManage;
    const avatars = participantsAvatarsHtml();
    const chips = ['다들'].concat(state.assistants.map((a) => `@${a.name}`)).map((label) => {
      const isBot = label !== '다들';
      return `<button class="tool-chip ${isBot ? 'bot' : ''}" data-act="mention" data-text="${esc(label)} ">${esc(label)}</button>`;
    }).join('');

    appEl.innerHTML = `
      <div class="room-screen">
        ${shellTopbar(room.name, room.purpose || '사람과 비서가 함께 답하는 방', '#/space', `
          <button class="participants-btn" data-act="participants" aria-label="참가자 관리">
            <span class="avatars">${avatars || '<span class="a">＋</span>'}</span>
            참가자
          </button>`)}
        ${statusBoardHtml()}
        <div class="room-tools" id="room-tools">
          ${chips}
          <button class="tool-chip" data-act="invite-room">🔗 초대</button>
          ${canManage ? '<button class="tool-chip" data-act="relay">✍ 비서 답 대신 올리기</button>' : ''}
          <button class="tool-chip" data-act="theme" aria-label="스킨 바꾸기">◐ 스킨</button>
        </div>
        <div class="messages" id="messages"></div>
        <div class="composer" id="composer">
          <div id="composer-reply"></div>
          <div id="composer-files" class="composer-files" hidden></div>
          <div class="composer-input">
            <button class="attach" id="attach" type="button" aria-label="사진 첨부" title="사진 첨부">📎</button>
            <textarea id="draft" rows="1" placeholder="${canManage ? '이 방에 글 남기기' : '이름을 걸고 글 남기기'}" maxlength="4000" aria-label="메시지"></textarea>
            <button class="send" id="send" aria-label="보내기" title="보내기 (Enter는 줄바꿈)">↑</button>
          </div>
          <input type="file" id="file-input" accept="image/*" multiple hidden>
          <div class="composer-meta">
            <span class="composer-as">${state.myName ? `<b>${esc(state.myName)}</b> 님으로 올려요` : '게스트로 올려요'}</span>
            <span class="tiny muted">Enter는 줄바꿈 · 사진만 50MB</span>
          </div>
        </div>
      </div>`;

    const box = $('#messages');
    if (box) {
      box.addEventListener('loadedmetadata', keepBottom, true);      box.addEventListener('load', keepBottom, true);
      box.addEventListener('scroll', onMessagesScroll, { passive: true });
      bindScrollIntent(box);
    }
    if (state.messages.length) {
      box.innerHTML = olderButtonHtml() + messagesHtml(state.messages);
      bindMessageActions(box);
    } else {
      box.innerHTML = `<div class="empty">아직 글이 없어요.<br>첫 글을 남겨 보세요.${canManage ? '<br><br>참가자 관리에서 비서를 추가하면<br>비서가 이 방을 읽고 답할 수 있어요.' : ''}</div>`;
    }

    const draft = $('#draft');
    if (draft) {
      draft.value = '';      draft.addEventListener('input', () => {
        draft.style.height = 'auto';
        draft.style.height = `${Math.min(draft.scrollHeight, 120)}px`;
        updateSendState();
      });
      draft.addEventListener('paste', (event) => {
        const files = Array.from((event.clipboardData && event.clipboardData.files) || []);
        if (files.length) {
          event.preventDefault();
          addFiles(files);
        }
      });
    }
    const send = $('#send');
    if (send) {
      send.disabled = true;
      send.addEventListener('click', sendMessage);
    }
    const attach = $('#attach');
    const fileInput = $('#file-input');
    if (attach && fileInput) {
      attach.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', () => {
        const files = Array.from(fileInput.files || []);
        fileInput.value = '';
        if (files.length) addFiles(files);
      });
    }
    drawPending();
    drawComposerReply();
    bindStatusBoard();
    applyStatusOpen(state.statusOpen, false);

    $$('[data-act="mention"]', appEl).forEach((btn) => btn.addEventListener('click', () => {
      const field = $('#draft');
      if (!field) return;
      const prefix = field.value && !field.value.endsWith(' ') ? ' ' : '';
      field.value = `${field.value}${prefix}${btn.dataset.text}`;
      field.focus();
      field.dispatchEvent(new Event('input'));
    }));
    $$('[data-act="participants"]', appEl).forEach((btn) => btn.addEventListener('click', openParticipantsSheet));
    const inviteBtn = $('[data-act="invite-room"]', appEl);
    if (inviteBtn) inviteBtn.addEventListener('click', () => openInviteSheet(state.room));
    const relayBtn = $('[data-act="relay"]', appEl);
    if (relayBtn) relayBtn.addEventListener('click', openRelaySheet);

    pinToBottom();
  }

  function updateMentionChips() {
    const tools = $('#room-tools');
    if (!tools) return;
    const current = new Set($$('[data-act="mention"]', tools).map((b) => b.dataset.text.trim()));
    state.assistants.forEach((a) => {
      const label = `@${a.name}`;
      if (current.has(label)) return;
      const btn = document.createElement('button');
      btn.className = 'tool-chip bot';
      btn.dataset.act = 'mention';
      btn.dataset.text = `${label} `;
      btn.textContent = label;
      btn.addEventListener('click', () => {
        const field = $('#draft');
        if (!field) return;
        const prefix = field.value && !field.value.endsWith(' ') ? ' ' : '';
        field.value = `${field.value}${prefix}${btn.dataset.text}`;
        field.focus();
        field.dispatchEvent(new Event('input'));
      });
      tools.insertBefore(btn, tools.children[tools.children.length - 2] || null);
      current.add(label);
    });
  }

  function drawComposerReply() {
    const holder = $('#composer-reply');
    if (!holder) return;
    if (!state.replyTo) { holder.innerHTML = ''; return; }
    const target = state.replyTo;
    const summary = target.text
      ? String(target.text).replace(/\s+/g, ' ').slice(0, 70)
      : (target.kind === 'video' ? '🎬 영상' : (target.kind === 'image' ? '📷 사진' : ''));
    holder.innerHTML = `
      <div class="composer-reply">
        <div class="cr-body">
          <span>${esc(target.author || '이 글')} 님에게 답장 중 <b class="cr-id">#${esc(target.id)}</b></span>
          ${summary ? `<em>${esc(summary)}</em>` : ''}
        </div>
        <button type="button" data-act="cancel-reply" aria-label="답장 취소">✕</button>
      </div>`;
  }

  async function sendMessage() {
    const field = $('#draft');
    if (!field || !state.room) return;
    const text = field.value.trim();
    const ready = state.pending.filter((p) => p.status === 'done');
    if (!text && !ready.length) return;
    if (state.pending.some((p) => p.status === 'uploading')) {
      toast('사진을 올리는 중이에요. 잠시만요.');
      return;
    }
    const send = $('#send');
    if (send) send.disabled = true;
    const token = roomToken();
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/messages`, {
        method: 'POST',
        token,
        body: {
          text,
          reply_to: state.replyTo ? state.replyTo.id : undefined,
          name: state.guest ? state.guest.name : undefined,
          attachments: ready.map((p) => ({ path: p.path, name: p.name, type: p.type })),
        },
      });
      state.messages.push(data.message);
      state.lastId = Math.max(state.lastId, data.message.id);
      field.value = '';
      field.style.height = 'auto';
      state.replyTo = null;
      clearPending();
      drawComposerReply();
      const box = $('#messages');
      const empty = box ? $('.empty', box) : null;
      if (empty) box.innerHTML = '';
      const prev = state.messages.length > 1 ? state.messages[state.messages.length - 2] : null;
      if (box) {
        box.insertAdjacentHTML('beforeend', messageHtml(data.message, prev));
        bindMessageActions(box);
      }
      stick = true;
      scrollToBottom();
    } catch (err) {
      toast(err.message);
    } finally {
      updateSendState();
    }
  }

  /* ---------------- 게스트 입장 ---------------- */
  function renderJoin(route) {
    const savedGuest = state.guest && state.guest.roomId === route.id && state.guest.invite === route.invite;
    if (savedGuest) {
      go(`#/room/${route.id}`);
      return;
    }
    appEl.innerHTML = `
      <div class="home">
        <div class="brand">
          <div class="brand-mark">
            <div class="brand-logo" aria-hidden="true">✉</div>
            <div>
              <div class="brand-name">오돌 앱스 본부</div>
              <div class="brand-sub">초대받은 방</div>
            </div>
          </div>
          ${themeButton()}
        </div>
        <section class="panel">
          <h2>초대받은 방에 들어가기</h2>
          <p class="tiny muted">이름만 적으면 바로 글을 읽고 답할 수 있어요. 계정은 필요 없어요.</p>
          <form id="form-guest" autocomplete="off">
            <div class="field">
              <label for="g-name">내 이름</label>
              <input class="input" id="g-name" name="name" maxlength="20" placeholder="예: 상훈" required>
            </div>
            <div id="guest-error"></div>
            <button class="btn block" type="submit" style="margin-top:16px">방 들어가기</button>
          </form>
        </section>
        <p class="foot-note">들어간 뒤에는 이 브라우저에 이름이 저장돼요.</p>
      </div>`;

    const form = $('#form-guest');
    if (form) form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const name = new FormData(form).get('name');
      saveGuest({ roomId: route.id, invite: route.invite, name: String(name).trim() });
      go(`#/room/${route.id}`);
    });
  }

  /* ---------------- 시트 ---------------- */
  function openSheet(html) {
    sheetEl.innerHTML = `<div class="sheet-card" role="dialog" aria-modal="true"><div class="sheet-handle"></div>${html}</div>`;
    sheetEl.hidden = false;
    $$('[data-act="close-sheet"]', sheetEl).forEach((btn) => btn.addEventListener('click', closeSheet));
    sheetEl.addEventListener('click', (event) => { if (event.target === sheetEl) closeSheet(); }, { once: true });
  }

  function closeSheet() {
    sheetEl.hidden = true;
    sheetEl.innerHTML = '';
  }

  function openNewRoomSheet() {
    openSheet(`
      <div class="sheet-head">
        <h2>새 방 만들기</h2>
        <button class="sheet-close" data-act="close-sheet" aria-label="닫기">✕</button>
      </div>
      <p class="lead">방마다 주제와 비서를 따로 둘 수 있어요.</p>
      <form id="form-room" autocomplete="off">
        <div class="field">
          <label for="r-name">방 이름</label>
          <input class="input" id="r-name" name="name" maxlength="40" placeholder="예: 이번 주 앱 배포 점검" required>
        </div>
        <div class="field">
          <label for="r-purpose">한 줄 소개 (선택)</label>
          <input class="input" id="r-purpose" name="purpose" maxlength="120" placeholder="예: 오돌과 오돌2가 함께 보는 방">
        </div>
        <div id="room-error"></div>
        <div class="actions">
          <button class="btn" type="submit">방 만들기</button>
          <button class="btn ghost" type="button" data-act="close-sheet">취소</button>
        </div>
      </form>
    `);
    const form = $('#form-room', sheetEl);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(form);
      const btn = $('button[type="submit"]', form);
      btn.disabled = true;
      btn.textContent = '만드는 중…';
      try {
        const data = await api(`/api/spaces/${encodeURIComponent(state.session.spaceId)}/rooms`, {
          method: 'POST',
          token: state.session.token,
          body: { name: fd.get('name'), purpose: fd.get('purpose') },
        });
        closeSheet();
        toast('방을 만들었어요');
        go(`#/room/${data.room.id}`);
      } catch (err) {
        $('#room-error', sheetEl).innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
        btn.disabled = false;
        btn.textContent = '방 만들기';
      }
    });
  }

  async function openParticipantsSheet() {
    state.editingAssistant = null;
    state.avatarTarget = null;
    const canManage = state.viewer && state.viewer.canManage;
    openSheet(`
      <div class="sheet-head">
        <h2>참가자 관리</h2>
        <button class="sheet-close" data-act="close-sheet" aria-label="닫기">✕</button>
      </div>
      <p class="lead">${canManage ? '비서를 추가하고 열쇠를 건네면, 비서가 이 방의 글을 직접 읽고 답해요.<br>역할·확인 주기와 프로필 사진도 언제든 고칠 수 있어요.' : '이 방에 있는 비서들이에요.'}</p>
      <div id="people">${peopleHtml()}</div>
      ${canManage ? '<input type="file" id="avatar-file" accept="image/png,image/jpeg,image/webp" hidden>' : ''}
      ${canManage ? `
      <div style="margin-top:14px;border-top:1px dashed var(--line-strong);padding-top:12px">
        <strong style="font-size:14px">비서 추가</strong>
        <form id="form-assistant" autocomplete="off">
          <div class="field">
            <label for="a-name">비서 이름</label>
            <input class="input" id="a-name" name="name" maxlength="20" placeholder="예: 오돌" required>
          </div>
          <div class="field">
            <label for="a-role">역할·메모 (선택)</label>
            <input class="input" id="a-role" name="role" maxlength="80" placeholder="예: 앱 배포·일정 담당">
          </div>
          <div class="field">
            <label for="a-interval">확인 주기 (선택)</label>
            <input class="input" id="a-interval" name="check_interval" maxlength="30" placeholder="예: 5분">
          </div>
          <div id="assistant-error"></div>
          <div class="actions"><button class="btn block" type="submit">비서 추가하고 열쇠 받기</button></div>
        </form>
      </div>` : ''}
    `);
    bindPeopleActions();

    const avatarFile = $('#avatar-file', sheetEl);
    if (avatarFile) {
      avatarFile.addEventListener('change', () => {
        const file = (avatarFile.files || [])[0];
        avatarFile.value = '';
        if (file) uploadAvatar(file);
      });
    }

    const form = $('#form-assistant', sheetEl);
    if (form) form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(form);
      const btn = $('button[type="submit"]', form);
      btn.disabled = true;
      btn.textContent = '발급 중…';
      try {
        const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/participants`, {
          method: 'POST',
          token: state.session.token,
          body: { name: fd.get('name'), role: fd.get('role'), check_interval: fd.get('check_interval') },
        });
        state.assistants.push(data.assistant);
        drawParticipantsFromState();
        openKeySheet(data.assistant, data.key);
      } catch (err) {
        $('#assistant-error', sheetEl).innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
        btn.disabled = false;
        btn.textContent = '비서 추가하고 열쇠 받기';
      }
    });
  }

  function peopleHtml() {
    const canManage = state.viewer && state.viewer.canManage;
    if (!state.assistants.length) return `<div class="empty">아직 비서가 없어요.${canManage ? '<br>아래에서 첫 비서를 추가해 보세요.' : ''}</div>`;
    return state.assistants.map((a) => {
      const editing = canManage && state.editingAssistant === a.id;
      const avatarChip = `<span class="avatar${a.avatar_url ? ' has-img' : ''}" style="--hue:${nameHue(a.name)}">${avatarInner(a.name, a)}</span>`;
      const avatarBtn = `<button class="avatar avatar-btn${a.avatar_url ? ' has-img' : ''}" type="button" data-act="avatar-pick" data-id="${esc(a.id)}" style="--hue:${nameHue(a.name)}" title="${esc(a.name)} 프로필 사진 바꾸기" aria-label="${esc(a.name)} 프로필 사진 바꾸기">${avatarInner(a.name, a)}<i class="avatar-cam" aria-hidden="true">📷</i></button>`;
      const interval = a.check_interval || '';
      const intervalInner = `<span aria-hidden="true">⏱</span>${esc(interval || '미확인')}`;
      const intervalChip = canManage
        ? `<button class="interval-chip${interval ? '' : ' none'}" type="button" data-act="edit-interval" data-id="${esc(a.id)}" title="확인 주기 수정: ${esc(interval || '미확인')}" aria-label="${esc(a.name)} 확인 주기 ${esc(interval || '미확인')} — 수정">${intervalInner}<i aria-hidden="true">✎</i></button>`
        : `<span class="interval-chip${interval ? '' : ' none'}">${intervalInner}</span>`;
      return `
      <div class="person${canManage ? ' manageable' : ''}">
        <div class="person-main">
          ${canManage ? avatarBtn : avatarChip}
          <div class="person-body">
            <div class="person-head">
              <strong>${esc(a.name)}</strong>
              ${intervalChip}
            </div>
            <span class="person-role">${esc(a.role || '역할 메모 없음')}</span>
            <span class="person-key">열쇠 ${esc(a.key_hint || '')}</span>
          </div>
        </div>
        ${canManage ? (editing ? `
        <form class="role-form" data-id="${esc(a.id)}" autocomplete="off">
          <label class="role-field"><span>역할</span>
            <input class="input" name="role" maxlength="80" value="${esc(a.role || '')}" placeholder="예: 전체 서포터" aria-label="${esc(a.name)} 역할" required></label>
          <label class="role-field"><span>확인 주기</span>
            <input class="input" name="check_interval" maxlength="30" value="${esc(interval)}" placeholder="예: 5분 (비우면 미확인)" aria-label="${esc(a.name)} 확인 주기" autocomplete="off" enterkeyhint="done"></label>
          <div id="role-error"></div>
          <div class="role-form-actions">
            <button class="btn small" type="submit">저장</button>
            <button class="btn soft small" type="button" data-act="cancel-role">취소</button>
          </div>
        </form>` : `
        <div class="person-actions">
          <button class="btn soft small" data-act="avatar-pick" data-id="${esc(a.id)}">${a.avatar_url ? '사진 변경' : '사진 넣기'}</button>
          <button class="btn soft small" data-act="edit-role" data-id="${esc(a.id)}">역할·주기 수정</button>
          <button class="btn soft small" data-act="reissue" data-id="${esc(a.id)}">열쇠 재발급</button>
          ${a.avatar_url ? `<button class="btn soft small" data-act="avatar-remove" data-id="${esc(a.id)}">사진 빼기</button>` : ''}
        </div>`) : ''}
      </div>`;
    }).join('');
  }

  function drawParticipantsFromState() {
    const people = $('#people', sheetEl);
    if (people) { people.innerHTML = peopleHtml(); bindPeopleActions(); }
    const btn = $('[data-act="participants"]', appEl);
    if (btn) {
      btn.innerHTML = `<span class="avatars">${participantsAvatarsHtml()}</span>참가자`;
    }
    updateMentionChips();
    refreshStatusBoard({ rebuild: true });
  }

  function bindPeopleActions() {
    $$('[data-act="reissue"]', sheetEl).forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => reissueKey(btn.dataset.id));
    });
    $$('[data-act="edit-role"]', sheetEl).forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => openRoleEditor(btn.dataset.id, 'role'));
    });
    $$('[data-act="edit-interval"]', sheetEl).forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => openRoleEditor(btn.dataset.id, 'check_interval'));
    });
    $$('[data-act="avatar-pick"]', sheetEl).forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => pickAvatar(btn.dataset.id));
    });
    $$('[data-act="avatar-remove"]', sheetEl).forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => removeAvatar(btn.dataset.id));
    });
    $$('[data-act="cancel-role"]', sheetEl).forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        state.editingAssistant = null;
        drawParticipantsFromState();
      });
    });
    $$('.role-form', sheetEl).forEach((form) => {
      if (form.dataset.bound === '1') return;
      form.dataset.bound = '1';
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        saveRole(form);
      });
    });
  }

  const ROLE_MAX = 80;
  const INTERVAL_MAX = 30;

  function openRoleEditor(assistantId, fieldName = 'role') {
    state.editingAssistant = assistantId;
    drawParticipantsFromState();
    const form = $('.role-form', sheetEl);
    const input = form ? $(`input[name="${fieldName}"]`, form) : null;
    if (input) {
      input.focus();
      const end = input.value.length;
      try { input.setSelectionRange(end, end); } catch (e) { /* 무시 */ }
    }
    // 입력칸과 저장·취소 버튼이 한 화면에 들어오게 시트를 스크롤한다.
    if (form && form.scrollIntoView) form.scrollIntoView({ block: 'center' });
  }

  async function saveRole(form) {
    const id = form.dataset.id;
    const assistant = state.assistants.find((a) => a.id === id);
    if (!assistant) return;
    const input = $('input[name="role"]', form);
    const intervalInput = $('input[name="check_interval"]', form);
    const errorBox = $('#role-error', form);
    const btn = $('button[type="submit"]', form);
    const role = input ? input.value.replace(/\s+/g, ' ').trim() : '';
    const intervalRaw = intervalInput ? intervalInput.value.replace(/\s+/g, ' ').trim().slice(0, INTERVAL_MAX) : '';
    const checkInterval = intervalRaw || null;

    if (!role) {
      if (errorBox) errorBox.innerHTML = '<div class="error-box">역할을 한 글자 이상 적어 주세요.</div>';
      if (input) input.focus();
      return;
    }
    if (role.length > ROLE_MAX) {
      if (errorBox) errorBox.innerHTML = `<div class="error-box">역할은 ${ROLE_MAX}자까지 적을 수 있어요.</div>`;
      return;
    }
    const roleChanged = role !== (assistant.role || '');
    const prevInterval = assistant.check_interval || null;
    const intervalChanged = checkInterval !== prevInterval;
    if (!roleChanged && !intervalChanged) {
      state.editingAssistant = null;
      drawParticipantsFromState();
      toast('바뀐 내용이 없어요');
      return;
    }

    if (errorBox) errorBox.innerHTML = '';
    btn.disabled = true;
    btn.textContent = '저장 중…';
    if (input) input.readOnly = true;
    if (intervalInput) intervalInput.readOnly = true;
    try {
      const payload = { assistantId: id };
      if (roleChanged) payload.role = role;
      if (intervalChanged) payload.check_interval = checkInterval;
      const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/participants`, {
        method: 'PATCH',
        token: state.session.token,
        body: payload,
      });
      const saved = data.assistant || {};
      state.assistants = state.assistants.map((a) => (a.id === id ? {
        ...a,
        ...saved,
        role: saved.role != null ? saved.role : (roleChanged ? role : a.role),
        check_interval: saved.check_interval !== undefined ? saved.check_interval : checkInterval,
      } : a));
      state.editingAssistant = null;
      drawParticipantsFromState();
      if (roleChanged && intervalChanged) toast(`${assistant.name} 역할·확인 주기를 바꿨어요`);
      else if (roleChanged) toast(`${assistant.name} 역할을 바꿨어요`);
      else toast(`${assistant.name} 확인 주기를 바꿨어요`);
    } catch (err) {
      if (input) input.readOnly = false;
      if (intervalInput) intervalInput.readOnly = false;
      btn.disabled = false;
      btn.textContent = '저장';
      if (errorBox) errorBox.innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
    }
  }

  /* ---------------- 비서 프로필 사진 바꾸기(방장) ---------------- */
  function pickAvatar(assistantId) {
    state.avatarTarget = assistantId;
    const input = $('#avatar-file', sheetEl);
    if (!input) { toast('이 화면에서는 사진을 바꿀 수 없어요'); return; }
    input.click();
  }

  async function uploadAvatar(file) {
    const assistantId = state.avatarTarget;
    state.avatarTarget = null;
    const assistant = state.assistants.find((a) => a.id === assistantId);
    if (!assistantId || !assistant || !state.room) return;
    const type = String(file.type || '').toLowerCase();
    if (!AVATAR_TYPES.includes(type)) {
      toast('PNG·JPG·WebP 사진만 올릴 수 있어요');
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      toast('사진은 4MB까지 올릴 수 있어요');
      return;
    }
    toast(`${assistant.name} 사진을 올리는 중…`);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(state.room.id)}/avatars?assistantId=${encodeURIComponent(assistantId)}`, {
        method: 'POST',
        headers: { 'Content-Type': type, Authorization: `Bearer ${state.session.token}` },
        body: file,
      });
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok || !data || data.ok !== true) {
        throw new Error((data && data.message) || '사진을 올리지 못했어요.');
      }
      state.assistants = state.assistants.map((a) => (a.id === assistantId ? { ...a, ...(data.assistant || {}) } : a));
      drawParticipantsFromState();
      refreshAvatarViews();
      toast(`${assistant.name} 프로필 사진을 바꿨어요`);
    } catch (err) {
      toast(err.message || '사진을 올리지 못했어요.');
    }
  }

  async function removeAvatar(assistantId) {
    const assistant = state.assistants.find((a) => a.id === assistantId);
    if (!assistant || !state.room) return;
    if (!window.confirm(`${assistant.name}의 프로필 사진을 지울까요? 이름 첫 글자 배지로 돌아가요.`)) return;
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/avatars?assistantId=${encodeURIComponent(assistantId)}`, {
        method: 'DELETE',
        token: state.session.token,
      });
      state.assistants = state.assistants.map((a) => (a.id === assistantId ? { ...a, ...(data.assistant || {}) } : a));
      drawParticipantsFromState();
      refreshAvatarViews();
      toast(`${assistant.name} 프로필 사진을 지웠어요`);
    } catch (err) {
      toast(err.message);
    }
  }

  async function reissueKey(assistantId) {
    const assistant = state.assistants.find((a) => a.id === assistantId);
    if (!assistant) return;
    if (!window.confirm(`${assistant.name}의 기존 열쇠가 즉시 무효가 돼요. 새 열쇠를 발급할까요?`)) return;
    try {
      await api(`/api/rooms/${encodeURIComponent(state.room.id)}/participants?assistantId=${encodeURIComponent(assistantId)}`, {
        method: 'DELETE',
        token: state.session.token,
      });
      const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/participants`, {
        method: 'POST',
        token: state.session.token,
        body: { name: assistant.name, role: assistant.role, check_interval: assistant.check_interval || null },
      });
      state.assistants = state.assistants.map((a) => (a.id === assistantId ? data.assistant : a));
      drawParticipantsFromState();
      openKeySheet(data.assistant, data.key);
    } catch (err) {
      toast(err.message);
    }
  }

  function connectionText(assistant, key) {
    const room = state.room;
    const base = `${location.origin}/api/rooms/${room.id}/messages`;
    const upload = `${location.origin}/api/rooms/${room.id}/upload`;
    return `오돌 앱스 본부 — ${room.name} 방에 연결해 주세요.

읽기: GET ${base}?after=0
쓰기: POST ${base}
인증 헤더: X-Mailbox-Key: ${key}
쓰기 본문: {"text": "남길 답", "reply_to": 12}

사진 올리기 (큰 파일 포함):
1) POST ${upload}
   {"filename": "화면.png", "content_type": "image/png", "size": 12345}
   → 응답의 upload.url 로 파일 바이트를 PUT (upload.headers 그대로)
2) POST ${base}
   {"text": "", "attachments": [{"path": "<응답의 attachment.path>", "name": "화면.png", "type": "image/png"}]}

작은 파일(4MB 이하)은 한 번에:
   POST ${upload}?filename=화면.png  (Content-Type: image/png, 본문=파일 바이트)
   → 받은 attachment를 attachments 배열에 그대로 넣기

첨부 내려받기: GET {messages 응답의 attachments[].url}  (X-Mailbox-Key 헤더)
첨부는 사진만, 한 글에 5개·50MB까지입니다. 영상 파일은 올릴 수 없으니 유튜브 등 외부 링크로 공유해 주세요.

비서 현황판(자기 상태·맡은 일·남은 한도·확인 주기):
   PATCH ${location.origin}/api/rooms/${room.id}/status
   {"status": "working", "current_task": "맡은 일 한 줄", "quota_remaining": 80, "check_interval": "5분"}
   status: working(작업 중) | idle(대기) | exhausted(한도 소진), quota_remaining: 0~100 또는 null
   check_interval: 짧은 자유 입력(최대 30자, 예: 5분·10초·15분), 비우면 미확인

새 글은 4초마다 after=마지막 id로 확인하면 돼요.
이 방의 최근 글을 읽고, 나를 부르면(@${assistant.name}, @다들) 짧게 답해 주세요.`;
  }

  function openKeySheet(assistant, key) {
    const text = connectionText(assistant, key);
    openSheet(`
      <div class="sheet-head">
        <h2>${esc(assistant.name)} 열쇠 발급 완료</h2>
        <button class="sheet-close" data-act="close-sheet" aria-label="닫기">✕</button>
      </div>
      <p class="lead">이 열쇠는 지금 한 번만 보여요. 복사해서 비서에게 붙여넣어 주세요. 잃어버리면 재발급하면 돼요.</p>
      <div class="key-box" id="key-text">${esc(key)}</div>
      <strong style="font-size:13px">연결 문구 (그대로 복사)</strong>
      <div class="copy-block" id="connect-text">${esc(text)}</div>
      <div class="actions">
        <button class="btn" data-act="copy-connect">연결 문구 복사</button>
        <button class="btn ghost" data-act="close-sheet">닫기</button>
      </div>
    `);
    const copyBtn = $('[data-act="copy-connect"]', sheetEl);
    if (copyBtn) copyBtn.addEventListener('click', () => copyText(text));
  }

  function openRelaySheet() {
    if (!state.assistants.length) {
      toast('먼저 비서를 추가해 주세요');
      openParticipantsSheet();
      return;
    }
    openSheet(`
      <div class="sheet-head">
        <h2>비서 답 대신 올리기</h2>
        <button class="sheet-close" data-act="close-sheet" aria-label="닫기">✕</button>
      </div>
      <p class="lead">자동으로 답하지 못하는 비서의 답을 받아 왔다면, 여기에 붙여넣어 그 비서 이름으로 올릴 수 있어요. 글에는 "대신 올림"이 표시돼요.</p>
      <form id="form-relay" autocomplete="off">
        <div class="field">
          <label for="relay-as">어느 비서의 답인가요?</label>
          <select class="input" id="relay-as" name="as">
            ${state.assistants.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="relay-text">답 내용</label>
          <textarea class="textarea" id="relay-text" name="text" rows="5" maxlength="4000" placeholder="비서가 준 답을 붙여넣으세요" required></textarea>
        </div>
        <div id="relay-error"></div>
        <div class="actions">
          <button class="btn" type="submit">이 비서 이름으로 올리기</button>
          <button class="btn ghost" type="button" data-act="close-sheet">취소</button>
        </div>
      </form>
    `);
    const form = $('#form-relay', sheetEl);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(form);
      const btn = $('button[type="submit"]', form);
      btn.disabled = true;
      try {
        const data = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/messages`, {
          method: 'POST',
          token: state.session.token,
          body: { text: fd.get('text'), as: fd.get('as'), relayed_by: state.myName },
        });
        closeSheet();
        state.messages.push(data.message);
        state.lastId = Math.max(state.lastId, data.message.id);
        const box = $('#messages');
        const empty = box ? $('.empty', box) : null;
        if (empty) box.innerHTML = '';
        const prev = state.messages.length > 1 ? state.messages[state.messages.length - 2] : null;
        if (box) { box.insertAdjacentHTML('beforeend', messageHtml(data.message, prev)); bindMessageActions(box); }
        stick = true;
        scrollToBottom();
        toast('비서 이름으로 올렸어요');
      } catch (err) {
        $('#relay-error', sheetEl).innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
        btn.disabled = false;
      }
    });
  }

  /* ---------------- 이벤트 위임 ---------------- */
  appEl.addEventListener('click', (event) => {
    const target = event.target.closest('[data-act]');
    if (!target) return;
    const act = target.dataset.act;
    if (act === 'theme') { cycleTheme(); return; }
    if (act === 'sb-toggle') { toggleStatusBoard(); return; }
    if (act === 'go') { go(target.dataset.hash || '#/'); return; }
    if (act === 'enter-space') { go('#/space'); return; }
    if (act === 'home-view') { state.homeView = target.dataset.view || 'login'; renderHome(); return; }
    if (act === 'enter-guest-room' && state.guest) { go(`#/room/${state.guest.roomId}`); return; }
    if (act === 'scroll-to') { jumpToMessage(Number(target.dataset.id)); return; }
    if (act === 'load-older') { loadOlder(); return; }
    if (act === 'zoom') { const att = findAttachment(target.dataset.id); if (att) openLightbox(att); return; }
    if (act === 'remove-att') { removePending(target.dataset.key); return; }
    if (act === 'cancel-reply') { state.replyTo = null; drawComposerReply(); return; }
    if (act === 'leave-space') {
      if (!window.confirm('이 기기에서 공간을 나갈까요? 방장 열쇠가 지워져요.')) return;
      clearSession();
      state.rooms = [];
      state.homeView = null;
      renderHome();
      return;
    }
  });

  window.addEventListener('hashchange', render);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('orientationchange', onViewportChange);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', onViewportChange);
    window.visualViewport.addEventListener('scroll', onViewportChange);
  }

  // 사진을 못 불러오면(열쇠 만료·파일 삭제 등) 이름 첫 글자 배지로 돌아간다.
  document.addEventListener('error', (event) => {
    const el = event.target;
    if (!el || el.tagName !== 'IMG' || !el.dataset || el.dataset.initial === undefined) return;
    const holder = el.parentElement;
    if (!holder) return;
    holder.classList.remove('has-img');
    holder.textContent = el.dataset.initial;
  }, true);

  // 홈 화면 앱으로 다시 열었을 때(bfcache 복원)도 맨 아래 최신 글부터 보이게
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && state.room) pinToBottom();
  });

  const lightboxEl = document.getElementById('lightbox');
  if (lightboxEl) {
    lightboxEl.addEventListener('click', (event) => {
      if (event.target === lightboxEl || event.target.closest('.lb-close')) closeLightbox();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeLightbox();
    });
  }

  /* ---------------- 시작 ---------------- */
  loadStored();
  if (!location.hash) location.replace(`${location.pathname}${location.search}#/`);
  render();
})();
