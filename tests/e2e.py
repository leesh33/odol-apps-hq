"""오돌 앱스 본부 모바일(390×844) 실화면 검증.

사용:
  python3 tests/e2e.py --base http://127.0.0.1:8791 --out verify/local
  python3 tests/e2e.py --base https://odol-apps-hq.vercel.app --out verify/live

실제로 공간 생성 → 방 생성 → 비서(오돌, 오돌2) 추가 → 키 발급 → 사람 글 작성 →
비서 API 읽기/쓰기 → 폴링 반영 → 게스트 초대 입장까지 수행하고 스크린샷을 남긴다.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

VIEWPORT = {"width": 390, "height": 844}


def api(base, path, method="GET", body=None, key=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method)
    if body is not None:
        req.add_header("Content-Type", "application/json")
    if key:
        req.add_header("X-Mailbox-Key", key)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")


def shot(page, out, name):
    path = os.path.join(out, name)
    page.screenshot(path=path)
    print(f"    shot {path}")
    return path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8791")
    ap.add_argument("--out", default="verify/local")
    ap.add_argument("--keep", action="store_true", help="테스트 공간을 지우지 않음")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    checks = []
    space_code = None
    room_id = None

    def check(name, cond, extra=""):
        checks.append((name, bool(cond), extra))
        print(("  ✓ " if cond else "  ✗ ") + name + (f" — {extra}" if extra else ""))

    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=2, is_mobile=True, has_touch=True,
                                  locale="ko-KR", timezone_id="Asia/Seoul",
                                  user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
        page = ctx.new_page()
        page.on("dialog", lambda d: d.accept())
        errors = []
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(str(e)))

        page.goto(args.base + "/", wait_until="networkidle")
        time.sleep(0.8)
        check("홈 렌더", page.locator("text=오돌 앱스 본부").first.is_visible())
        check("Paperlogy 로드", page.evaluate("Array.from(document.fonts).some(f=>f.family.includes('Paperlogy')&&f.status==='loaded')"))

        # 비밀번호만으로 들어가는 첫 화면 (틀린 비밀번호 401은 일부러 내므로 별도 페이지에서 확인)
        pre_ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=2, is_mobile=True, has_touch=True, locale="ko-KR")
        pre = pre_ctx.new_page()
        pre_errors = []
        pre.on("console", lambda m: pre_errors.append(m.text) if m.type == "error" else None)
        pre.on("pageerror", lambda e: pre_errors.append(str(e)))
        pre.goto(args.base + "/", wait_until="networkidle")
        time.sleep(0.8)
        check("첫 화면에 비밀번호 칸", pre.locator("#l-pass").is_visible())
        check("첫 화면에 공간 코드 칸 없음", pre.locator("#l-code").count() == 0)
        check("입장 버튼 표시", pre.locator("#form-login button[type=submit]").inner_text().strip() == "입장")
        shot(pre, args.out, "01-home.png")

        # 다른 공간 코드로 입장 → 비밀번호만으로 되돌리기
        pre.click('[data-act="home-view"][data-view="code"]')
        pre.wait_for_selector("#l-code")
        check("보조 링크로 코드 칸 열기", pre.locator("#l-code").is_visible())
        shot(pre, args.out, "01b-code-mode.png")
        pre.click('[data-act="home-view"][data-view="login"]')
        pre.wait_for_selector("#l-pass")
        check("코드 없이 입장 화면으로 복귀", pre.locator("#l-code").count() == 0)

        # 잘못된 비밀번호 → 코드 문구 없이 비밀번호 안내
        pre.fill("#l-pass", "wrong-pass-0000")
        pre.click("#form-login button[type=submit]")
        pre.wait_for_selector(".error-box", timeout=15000)
        login_err = pre.locator(".error-box").inner_text()
        check("틀린 비밀번호 안내", "비밀번호가 맞지 않습니다" in login_err and "공간 코드" not in login_err, login_err)
        check("비밀번호 칸 유지·재입력 가능", pre.evaluate("() => !document.querySelector('#form-login button[type=submit]').disabled"))
        shot(pre, args.out, "01c-login-error.png")
        unexpected = [e for e in pre_errors if "401" not in e]
        check("입장 화면 콘솔 오류 없음(예상한 401 제외)", len(unexpected) == 0, f"{unexpected[:2]}")
        pre_ctx.close()

        # 공간 만들기
        page.click('[data-act="home-view"][data-view="create"]')
        page.wait_for_selector("#form-create")
        page.fill("#c-name", "오돌 앱스 작업실")
        page.fill("#c-owner", "상훈")
        page.fill("#c-pass", "hqtest1234")
        page.click("#form-create button[type=submit]")
        page.wait_for_selector("text=방 목록", timeout=15000)
        time.sleep(0.6)
        space_code = page.locator(".code-chip b").inner_text()
        check("공간 생성 후 방 목록", True, f"코드 {space_code}")
        shot(page, args.out, "02-space-empty.png")

        # 방 만들기
        page.click('[data-act="new-room"]')
        page.fill("#r-name", "금요일 배포 점검")
        page.fill("#r-purpose", "오돌과 오돌2가 함께 보는 방")
        page.click('#form-room button[type=submit]')
        page.wait_for_selector(".composer-input textarea", timeout=15000)
        time.sleep(0.6)
        room_hash = page.url.split("#")[1]
        room_id = room_hash.split("/")[-1]
        check("방 생성 후 대화 화면", True, room_id)
        shot(page, args.out, "03-room-empty.png")

        # 비서 1: 오돌
        page.click('[data-act="participants"]')
        page.wait_for_selector("#form-assistant")
        page.fill("#a-name", "오돌")
        page.fill("#a-role", "일정·배포 담당")
        page.click('#form-assistant button[type=submit]')
        page.wait_for_selector("#key-text")
        time.sleep(1.0)
        key1 = page.locator("#key-text").inner_text().strip()
        connect_text = page.locator("#connect-text").inner_text()
        check("비서 열쇠 1회 표시", key1.startswith("mbx_"), key1[:12] + "…")
        check("연결 문구에 키 포함", key1 in connect_text)
        box = page.locator('[data-act="copy-connect"]').bounding_box()
        check("열쇠 화면 복사 버튼이 화면 안", bool(box) and box["y"] + box["height"] <= VIEWPORT["height"], f"{box['y']:.0f}+{box['height']:.0f}" if box else "없음")
        shot(page, args.out, "04-key-issued.png")
        page.click('[data-act="close-sheet"]')
        time.sleep(0.25)

        # 비서 2: 오돌2
        page.click('[data-act="participants"]')
        page.wait_for_selector("#form-assistant")
        page.fill("#a-name", "오돌2")
        page.fill("#a-role", "앱 피드백 담당")
        page.click('#form-assistant button[type=submit]')
        page.wait_for_selector("#key-text")
        key2 = page.locator("#key-text").inner_text().strip()
        page.click('[data-act="close-sheet"]')
        check("비서 2명 등록", page.locator(".avatars .a").count() == 2)

        # ---- 비서 현황판 (접힘 기본 → 펼침 → 상태·맡은 일·한도 수정 → 접기) ----
        check("현황판 토글 바 표시", page.locator(".statusboard .sb-bar").is_visible())
        sb_default = page.evaluate("""() => {
          const b = document.querySelector('.statusboard');
          const body = b.querySelector('.sb-body');
          return { open: b.dataset.open, h: Math.round(body.getBoundingClientRect().height),
                   summary: b.querySelector('.sb-summary').innerText.replace(/\\s+/g, ' ').trim(),
                   cards: b.querySelectorAll('.sb-card').length };
        }""")
        check("기본 상태 접힘(본문 높이 0)", sb_default["open"] == "0" and sb_default["h"] == 0, f'{sb_default["open"]} / {sb_default["h"]}px')
        check("접힌 요약: 작업 중 0 · 대기 2 · 한도 소진 0", "작업 중 0" in sb_default["summary"] and "대기 2" in sb_default["summary"] and "한도 소진 0" in sb_default["summary"], sb_default["summary"])
        shot(page, args.out, "06a-status-collapsed.png")

        page.click(".statusboard .sb-bar")
        page.wait_for_function("() => document.querySelector('.statusboard').dataset.open === '1'", timeout=3000)
        time.sleep(0.45)
        sb_open = page.evaluate("""() => {
          const b = document.querySelector('.statusboard');
          const body = b.querySelector('.sb-body');
          const cards = Array.from(b.querySelectorAll('.sb-card'));
          const doc = document.documentElement;
          return { open: b.dataset.open, h: Math.round(body.getBoundingClientRect().height),
                   cards: cards.length, names: cards.map(c => c.querySelector('.sb-who strong').innerText.trim()),
                   selects: b.querySelectorAll('.sb-status').length, tasks: b.querySelectorAll('[data-sb-task]').length,
                   quotas: b.querySelectorAll('[data-sb-quota]').length, seen: b.querySelectorAll('[data-sb-seen]').length,
                   role: cards[0] ? cards[0].querySelector('.sb-who span').innerText.trim() : '',
                   avatar: cards[0] ? !!cards[0].querySelector('.sb-avatar') : false,
                   intervals: b.querySelectorAll('[data-sb-interval]').length,
                   intervalText: cards[0] && cards[0].querySelector('[data-sb-interval]') ? cards[0].querySelector('[data-sb-interval]').innerText.replace(/\s+/g, ' ').trim() : '',
                   overflow: cards.filter(c => c.getBoundingClientRect().right > doc.clientWidth + 1).length,
                   scrollW: doc.scrollWidth, clientW: doc.clientWidth };
        }""")
        check("누르면 부드럽게 펼쳐짐", sb_open["open"] == "1" and sb_open["h"] > 60, f'{sb_open["h"]}px')
        check("비서 2명 카드(아바타·이름·역할)", sb_open["cards"] == 2 and sb_open["names"] == ["오돌", "오돌2"] and sb_open["avatar"] and sb_open["role"] == "일정·배포 담당", f'{sb_open["names"]} / {sb_open["role"]}')
        check("카드마다 상태·맡은 일·한도·최근 활동", sb_open["selects"] == 2 and sb_open["tasks"] == 2 and sb_open["quotas"] == 2 and sb_open["seen"] == 2)
        check("카드마다 확인 주기 표시(미확인)", sb_open["intervals"] == 2 and "미확인" in sb_open["intervalText"], sb_open["intervalText"])
        check("펼침 상태 가로 넘침 없음", sb_open["overflow"] == 0 and sb_open["scrollW"] <= sb_open["clientW"] + 1, f'{sb_open["scrollW"]}/{sb_open["clientW"]} 넘침 {sb_open["overflow"]}')
        shot(page, args.out, "06b-status-expanded.png")

        first_card = page.locator(".sb-card").nth(0)
        first_card.locator(".sb-status").select_option("exhausted")
        page.wait_for_function("() => document.querySelector('.sb-card').classList.contains('is-exhausted')", timeout=8000)
        time.sleep(0.3)
        sb_status = page.evaluate("""() => {
          const b = document.querySelector('.statusboard');
          const c = b.querySelector('.sb-card');
          return { summary: b.querySelector('.sb-summary').innerText.replace(/\\s+/g, ' ').trim(),
                   exhausted: c.classList.contains('is-exhausted'),
                   quotaDanger: c.querySelector('.sb-quota').classList.contains('danger') };
        }""")
        check("상태 '한도 소진' 선택 시 요약·강조 반영", "한도 소진 1" in sb_status["summary"] and sb_status["exhausted"] and sb_status["quotaDanger"], sb_status["summary"])
        st, st_info = api(args.base, f"/api/rooms/{room_id}", key=key1)
        check("상태 변경이 DB에 저장", [a for a in st_info.get("assistants", []) if a["name"] == "오돌"][0]["status"] == "exhausted")

        first_card.locator("[data-sb-task]").fill("금요일 배포 점검")
        first_card.locator("[data-sb-quota]").fill("35")
        first_card.locator("[data-sb-save]").click()
        page.wait_for_function("() => (document.querySelector('#toast').textContent || '').includes('현황을 저장했어요')", timeout=8000)
        time.sleep(0.3)
        st, st_info2 = api(args.base, f"/api/rooms/{room_id}", key=key1)
        a1_now = [a for a in st_info2.get("assistants", []) if a["name"] == "오돌"][0]
        check("맡은 일·남은 한도 저장", a1_now["current_task"] == "금요일 배포 점검" and a1_now["quota_remaining"] == 35, f'{a1_now["current_task"]} / {a1_now["quota_remaining"]}')
        check("저장 후 카드에 값 유지", first_card.locator("[data-sb-task]").input_value() == "금요일 배포 점검" and first_card.locator("[data-sb-quota]").input_value() == "35")
        shot(page, args.out, "06c-status-saved.png")

        first_card.locator("[data-sb-quota]").fill("150")
        first_card.locator("[data-sb-save]").click()
        page.wait_for_function("() => (document.querySelector('#toast').textContent || '').includes('0~100')", timeout=5000)
        st, st_info3 = api(args.base, f"/api/rooms/{room_id}", key=key1)
        check("한도 100 초과는 저장하지 않고 안내", [a for a in st_info3.get("assistants", []) if a["name"] == "오돌"][0]["quota_remaining"] == 35)

        page.click(".statusboard .sb-bar")
        time.sleep(0.45)
        sb_closed = page.evaluate("() => ({ open: document.querySelector('.statusboard').dataset.open, h: Math.round(document.querySelector('.statusboard .sb-body').getBoundingClientRect().height) })")
        check("다시 누르면 접힘", sb_closed["open"] == "0" and sb_closed["h"] == 0, f'{sb_closed["open"]} / {sb_closed["h"]}px')
        shot(page, args.out, "06d-status-collapsed-again.png")

        # 사람 글
        page.fill("#draft", "오돌아, 이번 주 금요일 배포 점검 부탁해. @오돌")
        page.click("#send")
        page.wait_for_selector(".msg.me", timeout=10000)
        time.sleep(0.6)
        check("사람 글 작성·표시", page.locator(".msg .bubble").count() >= 1)
        shot(page, args.out, "05-room-human.png")

        # Enter는 줄바꿈, 보내기 버튼만 전송
        before_count = page.locator(".msg").count()
        page.click("#draft")
        page.keyboard.type("첫 줄")
        page.keyboard.press("Enter")
        page.keyboard.type("둘째 줄")
        time.sleep(0.4)
        draft_value = page.input_value("#draft")
        check("Enter는 줄바꿈(전송 안 됨)", "\n" in draft_value and page.locator(".msg").count() == before_count, draft_value.replace("\n", "⏎"))
        send_enabled = page.evaluate("() => !document.getElementById('send').disabled")
        check("입력 중 보내기 버튼 활성", send_enabled)
        page.click("#send")
        page.wait_for_function(f"() => document.querySelectorAll('.msg').length > {before_count}", timeout=10000)
        last_text = page.locator(".msg .bubble").last.inner_text()
        check("보내기 버튼으로 전송(줄바꿈 유지)", "첫 줄" in last_text and "둘째 줄" in last_text)
        shot(page, args.out, "05b-enter-newline.png")

        # API: 비서가 읽고 답하기
        st, data = api(args.base, f"/api/rooms/{room_id}/messages?after=0", key=key1)
        check("비서 API 읽기(200)", st == 200 and data.get("room", {}).get("name") == "금요일 배포 점검", f"status {st}")
        human_msg_id = data["messages"][-1]["id"] if data.get("messages") else None
        st2, d2 = api(args.base, f"/api/rooms/{room_id}/messages", "POST",
                      {"text": "네, 금요일 10시에 점검하겠습니다. 심사 중인 빌드는 건드리지 않을게요.", "reply_to": human_msg_id}, key=key1)
        check("비서 API 쓰기(201)", st2 == 201 and d2.get("message", {}).get("author") == "오돌", f"status {st2}")
        st3, d3 = api(args.base, f"/api/rooms/{room_id}/messages", "POST",
                      {"text": "@다들 저도 확인했어요. 스토어 문구는 제가 볼게요."}, key=key2)
        check("오돌2 API 쓰기(201)", st3 == 201 and d3.get("message", {}).get("author") == "오돌2", f"status {st3}")
        st4, d4 = api(args.base, f"/api/rooms/{room_id}/messages", key="mbx_wrong_key_000")
        check("잘못된 키 401", st4 == 401, f"status {st4}")

        # 폴링 반영
        page.wait_for_function("document.querySelectorAll('.msg.bot').length >= 2", timeout=12000)
        time.sleep(0.8)
        check("4초 폴링으로 비서 답 반영", page.locator(".msg.bot").count() == 2)
        ids = page.eval_on_selector_all(".msg", "els => els.map(e => e.getAttribute('data-msg'))")
        print("    DOM message ids:", ids)
        check("비서 뱃지 표시", page.locator(".pill.badge-bot").count() >= 2)
        check("답장 인용 표시", page.locator(".reply-quote").count() >= 1)
        shot(page, args.out, "06-room-bot-replies.png")

        # ---- 사진 첨부 (입력창 → 업로드 → 전송 → 미리보기/확대) ----
        fixture_dir = os.path.join(os.path.dirname(__file__), "..", "verify", "fixtures")
        photo = os.path.abspath(os.path.join(fixture_dir, "photo.png"))
        photo2 = os.path.abspath(os.path.join(fixture_dir, "photo2.jpg"))
        clip = os.path.abspath(os.path.join(fixture_dir, "clip.webm"))
        page.set_input_files("#file-input", [photo, photo2])
        page.wait_for_function("() => document.querySelectorAll('.composer-files .chip.done').length === 2", timeout=30000)
        time.sleep(0.4)
        shot(page, args.out, "12-photo-ready.png")
        page.fill("#draft", "이번 주 화면 캡처예요")
        page.click("#send")
        page.wait_for_selector(".att-image img", timeout=20000)
        page.wait_for_function("() => { const img = document.querySelector('.att-image img'); return img && img.complete && img.naturalWidth > 0; }", timeout=20000)
        check("사진 첨부 전송·이미지 표시", True)
        check("사진 2장은 2열로 표시", page.locator(".attachments.multi .att-image").count() == 2)
        check("첨부 파일 칩 정리", page.locator(".composer-files .chip").count() == 0)
        page.click(".att-image")
        page.wait_for_selector("#lightbox:not([hidden])", timeout=8000)
        lb_ok = page.evaluate("() => { const img = document.getElementById('lightbox-img'); return !!img && img.complete && img.naturalWidth > 0; }")
        check("사진 탭하면 크게 보기", lb_ok)
        shot(page, args.out, "13-photo-lightbox.png")
        page.click(".lb-close")
        page.wait_for_selector("#lightbox", state="hidden", timeout=5000)
        check("확대 화면 닫기", True)

        # ---- 영상 첨부 (인라인 재생) ----
        page.set_input_files("#file-input", clip)
        page.wait_for_selector(".composer-files .chip.done", timeout=30000)
        page.click("#send")
        page.wait_for_selector(".att-video video", timeout=20000)
        page.wait_for_function("() => { const v = document.querySelector('.att-video video'); return v && v.readyState >= 1 && v.duration > 0; }", timeout=25000)
        video_meta = page.evaluate("() => { const v = document.querySelector('.att-video video'); return { duration: v.duration, w: v.videoWidth, h: v.videoHeight, controls: v.controls, playsinline: v.hasAttribute('playsinline') }; }")
        check("영상 첨부·인라인 재생 준비", video_meta["duration"] > 0 and video_meta["controls"] and video_meta["playsinline"], f"{video_meta['duration']:.2f}s {video_meta['w']}x{video_meta['h']}")
        page.evaluate("() => { const v = document.querySelector('.att-video video'); v.muted = true; return v.play().catch(()=>{}); }")
        time.sleep(0.6)
        playing = page.evaluate("() => { const v = document.querySelector('.att-video video'); return !v.paused && v.currentTime > 0; }")
        check("영상 실제 재생", playing)
        check("영상 저장 링크", page.locator(".att-video figcaption a[download]").count() >= 1)
        shot(page, args.out, "14-video-attached.png")

        # ---- 답장 (배너 → 전송 → 카드 상단 원문 → 원문으로 이동) ----
        target = page.locator(".msg").first
        target_id = target.get_attribute("data-msg")
        target.locator('[data-act="reply"]').click()
        page.wait_for_selector(".composer-reply", timeout=5000)
        banner = page.locator(".composer-reply").inner_text()
        check("답장 배너 표시", "답장 중" in banner, banner.replace("\n", " / "))
        shot(page, args.out, "15-reply-banner.png")
        page.fill("#draft", "첫 글에 답장합니다")
        page.click("#send")
        page.wait_for_function("() => { const el = Array.from(document.querySelectorAll('.msg')).pop(); return el && el.querySelector('.reply-quote'); }", timeout=15000)
        last = page.locator(".msg").last
        quote_text = last.locator(".reply-quote").inner_text()
        check("전송된 답장에 원문 요약", "첫 글에 답장합니다" in last.inner_text(), quote_text.replace("\n", " / "))
        page.wait_for_selector(".composer-reply", state="detached", timeout=5000)
        last.locator(".reply-quote").click()
        page.wait_for_selector(".msg.flash", timeout=5000)
        check("원문 클릭 시 해당 글로 이동", page.evaluate("() => document.querySelector('.msg.flash')?.getAttribute('data-msg')") == target_id)
        shot(page, args.out, "16-reply-sent.png")

        # 참가자 시트
        page.click('[data-act="participants"]')
        page.wait_for_selector(".person")
        time.sleep(1.0)
        check("참가자 시트에 비서 2명", page.locator(".person").count() == 2)
        chips = page.eval_on_selector_all(".person .interval-chip", "els => els.map(e => e.innerText.replace(/\\s+/g, ' ').trim())")
        check("참가자마다 확인 주기 배지(기본 미확인)", len(chips) == 2 and all("미확인" in c for c in chips), str(chips))
        shot(page, args.out, "07-participants.png")

        # ---- 비서 역할 수정 (방장) ----
        check("참가자마다 역할 수정 버튼", page.locator('[data-act="edit-role"]').count() == 2)
        page.locator(".person").nth(0).locator('[data-act="edit-role"]').click()
        page.wait_for_selector(".role-form", timeout=5000)
        check("역할 수정 폼: 기존 역할이 채워짐", page.input_value(".role-form input[name=role]") == "일정·배포 담당", page.input_value(".role-form input[name=role]"))
        check("역할 입력칸에 바로 초점", page.evaluate("() => !!document.activeElement && document.activeElement.name === 'role'"))
        shot(page, args.out, "07b-role-edit.png")

        # 빈 값은 저장하지 않고 안내
        page.fill(".role-form input[name=role]", "   ")
        page.click(".role-form button[type=submit]")
        page.wait_for_selector(".role-form .error-box", timeout=5000)
        check("빈 역할: 안내 문구", "역할을 한 글자 이상" in page.locator(".role-form .error-box").inner_text())
        st, info_pre = api(args.base, f"/api/rooms/{room_id}", key=key1)
        pre_role = [a for a in info_pre.get("assistants", []) if a["name"] == "오돌"][0]["role"]
        check("빈 역할은 DB에도 저장 안 됨", pre_role == "일정·배포 담당", pre_role)
        shot(page, args.out, "07c-role-empty.png")

        # 새 역할 저장 → 화면·DB 동시 반영
        page.fill(".role-form input[name=role]", "총괄, 릴스핀·삼국한턴·인생한턴 담당")
        page.click(".role-form button[type=submit]")
        page.wait_for_selector(".role-form", state="detached", timeout=10000)
        time.sleep(0.6)
        row_text = page.locator(".person").nth(0).inner_text()
        check("저장 즉시 화면에 새 역할", "릴스핀·삼국한턴·인생한턴" in row_text, row_text.replace("\n", " / "))
        check("저장 완료 안내(토스트)", "역할을 바꿨어요" in (page.locator("#toast").text_content() or ""))
        st, info_post = api(args.base, f"/api/rooms/{room_id}", key=key1)
        saved_role = [a for a in info_post.get("assistants", []) if a["name"] == "오돌"][0]["role"]
        check("DB에 저장된 역할", saved_role == "총괄, 릴스핀·삼국한턴·인생한턴 담당", saved_role)
        check("저장 후 열쇠 재발급 버튼 유지", page.locator('[data-act="reissue"]').count() == 2)
        sheet_metrics = page.evaluate("""() => {
          const doc = document.documentElement;
          const card = document.querySelector('.sheet-card');
          const btns = Array.from(document.querySelectorAll('.person-actions .btn, .role-form-actions .btn')).map(b => b.getBoundingClientRect());
          const fields = Array.from(document.querySelectorAll('.role-form .input')).map(i => i.getBoundingClientRect());
          return {
            scrollW: doc.scrollWidth, clientW: doc.clientWidth,
            cardScrollW: card ? card.scrollWidth : 0, cardClientW: card ? card.clientWidth : 0,
            btnOverflow: btns.filter(b => b.right > doc.clientWidth + 1 || b.left < -1).length,
            fieldOverflow: fields.filter(b => b.right > doc.clientWidth + 1 || b.left < -1).length,
            btnCount: btns.length, fieldCount: fields.length
          };
        }""")
        check("역할 수정 UI 가로 넘침 없음",
              sheet_metrics["scrollW"] <= sheet_metrics["clientW"] + 1 and sheet_metrics["cardScrollW"] <= sheet_metrics["cardClientW"] + 1
              and sheet_metrics["btnOverflow"] == 0 and sheet_metrics["fieldOverflow"] == 0,
              f'{sheet_metrics["scrollW"]}/{sheet_metrics["clientW"]} 카드 {sheet_metrics["cardScrollW"]}/{sheet_metrics["cardClientW"]} 버튼 {sheet_metrics["btnCount"]}')
        shot(page, args.out, "07d-role-saved.png")

        # 취소하면 저장되지 않는다
        page.locator(".person").nth(1).locator('[data-act="edit-role"]').click()
        page.wait_for_selector(".role-form", timeout=5000)
        page.fill(".role-form input[name=role]", "저장하면 안 되는 역할")
        page.click('[data-act="cancel-role"]')
        page.wait_for_selector(".role-form", state="detached", timeout=5000)
        time.sleep(0.3)
        check("취소하면 저장 안 됨", "저장하면 안 되는 역할" not in page.locator(".person").nth(1).inner_text())
        st, info_cancel = api(args.base, f"/api/rooms/{room_id}", key=key1)
        cancel_role = [a for a in info_cancel.get("assistants", []) if a["name"] == "오돌2"][0]["role"]
        check("취소 후 DB 역할 그대로", cancel_role == "앱 피드백 담당", cancel_role)

        # ---- 확인 주기 수정 (방장) ----
        page.locator(".person").nth(0).locator('[data-act="edit-interval"]').click()
        page.wait_for_selector(".role-form", timeout=5000)
        check("확인 주기 배지 클릭 → 주기 입력칸에 초점", page.evaluate("() => !!document.activeElement && document.activeElement.name === 'check_interval'"))
        check("수정 폼에 확인 주기 입력칸(빈 값)", page.input_value(".role-form input[name=check_interval]") == "")
        shot(page, args.out, "07e-interval-edit.png")
        page.fill(".role-form input[name=check_interval]", "5분")
        page.click(".role-form button[type=submit]")
        page.wait_for_selector(".role-form", state="detached", timeout=10000)
        time.sleep(0.6)
        chip0 = page.locator(".person").nth(0).locator(".interval-chip").inner_text().replace("\n", " ").strip()
        check("저장 즉시 참가자 행에 확인 주기 배지(5분)", "5분" in chip0, chip0)
        check("저장 완료 안내(토스트)", "확인 주기를 바꿨어요" in (page.locator("#toast").text_content() or ""))
        st, info_interval = api(args.base, f"/api/rooms/{room_id}", key=key1)
        saved_interval = [a for a in info_interval.get("assistants", []) if a["name"] == "오돌"][0].get("check_interval")
        check("DB에 저장된 확인 주기", saved_interval == "5분", str(saved_interval))
        shot(page, args.out, "07f-interval-saved.png")

        # ---- 비서 프로필 사진 (방장) ----
        avatar_photo = os.path.abspath(os.path.join(fixture_dir, "photo.png"))
        check("참가자마다 사진 버튼", page.locator('[data-act="avatar-pick"]').count() >= 2, f"{page.locator('[data-act=\"avatar-pick\"]').count()}개")
        first_name = page.locator(".person").nth(0).locator(".person-body strong").inner_text().strip()
        with page.expect_file_chooser() as fc:
            page.locator(".person").nth(0).locator('[data-act="avatar-pick"]').first.click()
        fc.value.set_files(avatar_photo)
        page.wait_for_function("() => { const img = document.querySelector('.person .avatar img'); return img && img.complete && img.naturalWidth > 0; }", timeout=30000)
        time.sleep(0.6)
        shot(page, args.out, "07e-avatar-set.png")
        av = page.evaluate("""() => {
          const doc = document.documentElement;
          const imgs = Array.from(document.querySelectorAll('.person .avatar img'));
          const stack = Array.from(document.querySelectorAll('.participants-btn .avatars .a'));
          const personBtns = Array.from(document.querySelectorAll('.person-actions .btn')).map(b => b.getBoundingClientRect());
          return {
            personImgs: imgs.length,
            natural: imgs.map(i => i.naturalWidth),
            cover: imgs.length ? getComputedStyle(imgs[0]).objectFit : '',
            stackImgs: stack.filter(s => s.querySelector('img')).length,
            stackInitials: stack.filter(s => !s.querySelector('img')).map(s => s.textContent.trim()),
            msgImgs: Array.from(document.querySelectorAll('.msg.bot .avatar img')).filter(i => i.complete && i.naturalWidth > 0).length,
            overflow: personBtns.filter(b => b.right > doc.clientWidth + 1 || b.left < -1).length,
            scrollW: doc.scrollWidth, clientW: doc.clientWidth,
          };
        }""")
        check("참가자 시트에 사진 표시(naturalWidth>0)", av["personImgs"] == 1 and all(w > 0 for w in av["natural"]), f'{av["personImgs"]}장 {av["natural"]}')
        check("사진은 object-fit: cover", av["cover"] == "cover", av["cover"])
        check("상단 참가자 스택에도 사진·나머진 이니셜", av["stackImgs"] >= 1 and len(av["stackInitials"]) >= 1, f'사진 {av["stackImgs"]} 이니셜 {av["stackInitials"]}')
        check("대화 목록 비서 아바타도 사진", av["msgImgs"] >= 1, f'{av["msgImgs"]}개')
        check("사진 UI 가로 넘침 없음", av["overflow"] == 0 and av["scrollW"] <= av["clientW"] + 1, f'{av["scrollW"]}/{av["clientW"]} 넘침 {av["overflow"]}')
        st, room_avatar = api(args.base, f"/api/rooms/{room_id}/messages", key=key1)
        saved = [a for a in room_avatar.get("assistants", []) if a["name"] == first_name][0]
        check("비서 시점에도 사진 주소 내려옴", bool(saved.get("avatar_url")), str(saved.get("avatar_url"))[:60])

        # 사진 지우기 → 이니셜 배지로 복귀
        page.locator(".person").nth(0).locator('[data-act="avatar-remove"]').click()
        page.wait_for_function("() => document.querySelectorAll('.person .avatar img').length === 0", timeout=15000)
        time.sleep(0.4)
        check("사진 지우면 이니셜 배지로 복귀", page.locator(".person .avatar img").count() == 0 and page.locator('[data-act="avatar-pick"]').count() >= 2)
        st, room_avatar2 = api(args.base, f"/api/rooms/{room_id}/messages", key=key1)
        cleared = [a for a in room_avatar2.get("assistants", []) if a["name"] == first_name][0]
        check("지운 사진은 DB에서도 비움", cleared.get("avatar_url") is None, str(cleared.get("avatar_url")))

        page.click('[data-act="close-sheet"]')
        time.sleep(0.25)

        # 레이아웃: 가로 스크롤/겹침
        metrics = page.evaluate("""() => {
          const doc = document.documentElement;
          const composer = document.querySelector('.composer').getBoundingClientRect();
          const box = document.querySelector('.messages').getBoundingClientRect();
          const toolbar = document.querySelector('.room-tools').getBoundingClientRect();
          const bubbles = Array.from(document.querySelectorAll('.bubble')).map(b => b.getBoundingClientRect());
          return {
            scrollW: doc.scrollWidth, clientW: doc.clientWidth,
            composerBottom: Math.round(composer.bottom), vh: window.innerHeight,
            messagesTop: Math.round(box.top), messagesBottom: Math.round(box.bottom),
            toolbarBottom: Math.round(toolbar.bottom),
            bubbleOverflow: bubbles.filter(b => b.right > doc.clientWidth + 1 || b.left < -1).length,
            bubbleCount: bubbles.length
          };
        }""")
        check("가로 스크롤 없음", metrics["scrollW"] <= metrics["clientW"] + 1, f'{metrics["scrollW"]}/{metrics["clientW"]}')
        check("말풍선 화면 밖 넘침 없음", metrics["bubbleOverflow"] == 0, f'{metrics["bubbleCount"]}개 확인')
        check("작성창 화면 안에 있음", metrics["composerBottom"] <= metrics["vh"] + 1, f'{metrics["composerBottom"]}/{metrics["vh"]}')
        media_metrics = page.evaluate("""() => {
          const doc = document.documentElement;
          const els = Array.from(document.querySelectorAll('.att-image, .att-video'));
          return { count: els.length, overflow: els.filter(e => e.getBoundingClientRect().right > doc.clientWidth + 1).length };
        }""")
        check("첨부 미디어 화면 밖 넘침 없음", media_metrics["overflow"] == 0, f'{media_metrics["count"]}개 확인')

        # 스킨 전환 (밤)
        page.click('[data-act="theme"]')
        time.sleep(0.4)
        theme = page.evaluate("document.documentElement.getAttribute('data-theme')")
        check("스킨 전환", theme == "night", theme)
        shot(page, args.out, "08-room-night.png")
        page.click('[data-act="theme"]')
        page.click('[data-act="theme"]')

        # 게스트 초대
        page.click('[data-act="participants"]')
        page.click('[data-act="close-sheet"]')
        st, room_info = api(args.base, f"/api/rooms/{room_id}", key=key1)
        invite = room_info.get("room", {}).get("invite_code")
        guest_ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=2, is_mobile=True, has_touch=True, locale="ko-KR")
        guest = guest_ctx.new_page()
        guest.goto(f"{args.base}/#/join/{room_id}/{invite}", wait_until="networkidle")
        guest.wait_for_selector("#form-guest", timeout=10000)
        time.sleep(0.4)
        shot(guest, args.out, "09-guest-join.png")
        guest.fill("#g-name", "희연")
        guest.click('#form-guest button[type=submit]')
        guest.wait_for_selector(".composer-input textarea", timeout=10000)
        guest.wait_for_function("document.querySelectorAll('.msg').length >= 3", timeout=10000)
        check("초대 링크로 게스트 입장", guest.locator(".msg").count() >= 3)
        guest.fill("#draft", "저도 같이 볼게요!")
        guest.click("#send")
        guest.wait_for_selector(".msg.me", timeout=10000)
        time.sleep(0.5)
        shot(guest, args.out, "10-guest-room.png")
        guest_ctx.close()

        # 새로고침 후에도 남아있는지(영속 저장)
        page.reload(wait_until="networkidle")
        page.wait_for_selector(".msg", timeout=12000)
        check("새로고침 후 대화 유지(영속 저장)", page.locator(".msg").count() >= 4, f'{page.locator(".msg").count()}개')
        sb_reload = page.evaluate("""() => {
          const b = document.querySelector('.statusboard');
          const body = b ? b.querySelector('.sb-body') : null;
          const chip = b ? b.querySelector('[data-sb-interval]') : null;
          return { exists: !!b, open: b ? b.dataset.open : '', h: body ? Math.round(body.getBoundingClientRect().height) : -1,
                   summary: b ? b.querySelector('.sb-summary').innerText.replace(/\\s+/g, ' ').trim() : '',
                   interval: chip ? chip.innerText.replace(/\\s+/g, ' ').trim() : '' };
        }""")
        check("새로고침 후 현황판 기본 접힘·저장값 유지", sb_reload["exists"] and sb_reload["open"] == "0" and sb_reload["h"] == 0 and "한도 소진 1" in sb_reload["summary"], f'{sb_reload["open"]} / {sb_reload["summary"]}')
        check("새로고침 후 현황판 확인 주기 유지", "5분" in sb_reload["interval"], sb_reload["interval"])
        shot(page, args.out, "11-reload-persisted.png")

        check("콘솔 오류 없음", len(errors) == 0, f"{len(errors)}건: {errors[:2]}")
        ctx.close()
        browser.close()

    # 정리: 테스트 공간·첨부 파일 삭제 (요청 시)
    if space_code and not args.keep:
        env_path = os.path.join(os.path.dirname(__file__), "..", "..", ".secrets-hq", "env.json")
        if os.path.exists(env_path):
            env = json.load(open(env_path))
            headers = {"apikey": env["SUPABASE_SECRET_KEY"], "Authorization": f"Bearer {env['SUPABASE_SECRET_KEY']}"}
            if room_id:
                try:
                    req = urllib.request.Request(
                        f"{env['SUPABASE_URL']}/rest/v1/mailbox_messages?room_id=eq.{room_id}&select=attachments",
                        headers=headers,
                    )
                    with urllib.request.urlopen(req, timeout=30) as res:
                        rows = json.loads(res.read().decode())
                    prefixes = [a["path"] for r in rows for a in (r.get("attachments") or []) if a.get("path")]
                    if prefixes:
                        body = json.dumps({"prefixes": prefixes}).encode()
                        req = urllib.request.Request(
                            f"{env['SUPABASE_URL']}/storage/v1/object/mailbox-media",
                            data=body,
                            method="DELETE",
                            headers={**headers, "Content-Type": "application/json"},
                        )
                        with urllib.request.urlopen(req, timeout=30) as res:
                            print(f"  정리: 테스트 첨부 {len(prefixes)}개 삭제 ({res.status})")
                except Exception as e:
                    print(f"  첨부 정리 실패: {e}")
            url = f"{env['SUPABASE_URL']}/rest/v1/mailbox_spaces?code=eq.{space_code}"
            req = urllib.request.Request(url, method="DELETE", headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=30) as res:
                    print(f"  정리: 테스트 공간 {space_code} 삭제 ({res.status})")
            except Exception as e:
                print(f"  정리 실패: {e}")

    passed = sum(1 for _, okk, _ in checks if okk)
    print(f"\n결과: {passed}/{len(checks)} 통과")
    if passed != len(checks):
        sys.exit(1)


if __name__ == "__main__":
    main()
