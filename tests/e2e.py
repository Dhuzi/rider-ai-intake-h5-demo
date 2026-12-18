#!/usr/bin/env python3
"""E2E smoke test for the rider AI intake H5 prototype.

Run: python tests/e2e.py
Starts server.js on a free port, drives Chromium (Chrome/Edge auto-detected),
and writes out/e2e.txt. Requires: pip install playwright.
"""
from __future__ import annotations

import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "out" / "e2e.txt"
os.environ.pop("http_proxy", None)
os.environ.pop("https_proxy", None)
os.environ.pop("HTTP_PROXY", None)
os.environ.pop("HTTPS_PROXY", None)
os.environ.pop("ALL_PROXY", None)
os.environ.pop("all_proxy", None)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def chrome_path() -> str:
    candidates = [
        os.environ.get("CHROME_PATH", ""),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]
    for c in candidates:
        if c and pathlib.Path(c).exists():
            return c
    return ""


def main() -> int:
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    env = dict(os.environ, PORT=str(port))
    proc = subprocess.Popen(["node", "server.js"], cwd=str(ROOT), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    lines: list[str] = []
    failures: list[str] = []

    def ok(name: str, cond: bool, detail: str = "") -> None:
        lines.append(("PASS " if cond else "FAIL ") + name + ((" — " + detail) if detail else ""))
        if not cond:
            failures.append(name)

    try:
        # wait for health
        for _ in range(50):
            try:
                with urllib.request.urlopen(base + "/api/health", timeout=1) as r:
                    if r.status == 200:
                        break
            except Exception:
                time.sleep(0.1)
        else:
            proc.terminate()
            try:
                out = proc.communicate(timeout=2)[0]
            except Exception:
                out = b""
            raise RuntimeError("server did not start: " + out.decode("utf-8", "replace")[:500])

        # ---------- contract v1 mock endpoints (no browser) ----------
        def call(method: str, path: str, body: dict | None = None):
            data = json.dumps(body).encode("utf-8") if body is not None else None
            req = urllib.request.Request(base + path, data=data, method=method, headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=10) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                return e.code, json.loads(e.read().decode("utf-8"))

        st, d = call("POST", "/api/v1/chat/session", {"source_channel": "poster_contract"})
        tok = d.get("session_token", "")
        ok("contract: chat/session issues token", st == 201 and bool(tok))
        st, d = call("POST", "/api/v1/consent", {"session_token": tok, "agreed": True, "version": "2026.12-v1"})
        ok("contract: consent recorded", st == 200 and d.get("data", {}).get("consent", {}).get("agreed") is True)
        answers = ["张三", "13800138000", "杭州市", "科技园站", "本周内", "有", "有"]
        last = {}
        for text in answers:
            st, last = call("POST", "/api/v1/chat/message", {"session_token": tok, "text": text})
        ok("contract: chat/message collects 7 fields", last.get("data", {}).get("done") is True and last.get("data", {}).get("collected") == 7)
        st, d = call("GET", "/api/v1/stations/recommend")
        ok("contract: stations/recommend sorted list", st == 200 and len(d.get("stations", [])) == 3 and d["stations"][0]["id"] == "st_keji")
        slot1 = d["stations"][0]["slots"][0]["slot"]
        slot2 = d["stations"][0]["slots"][1]["slot"]
        st, d = call("POST", "/api/v1/appointments", {"session_token": tok, "station_id": "st_keji", "slot": slot1})
        ap_id = d.get("data", {}).get("appointment", {}).get("id", "")
        ok("contract: appointments POST", st == 201 and bool(ap_id))
        st, d = call("PATCH", "/api/v1/appointments", {"session_token": tok, "id": ap_id, "slot": slot2})
        ok("contract: appointments PATCH reschedule", st == 200 and d.get("data", {}).get("appointment", {}).get("slot") == slot2)
        st, d = call("GET", f"/api/v1/appointments?session_token={tok}")
        ok("contract: appointments GET", st == 200 and len(d.get("data", {}).get("appointments", [])) == 1)
        st, d = call("GET", f"/api/v1/me/pii?session_token={tok}")
        ok("contract: me/pii GET masked", st == 200 and d.get("data", {}).get("profile", {}).get("phone") == "138****8000")
        st, d = call("PATCH", "/api/v1/me/pii", {"session_token": tok, "name": "王五"})
        ok("contract: me/pii PATCH", st == 200 and d.get("data", {}).get("profile", {}).get("name") == "王五")
        st, d = call("DELETE", "/api/v1/me/pii", {"session_token": tok})
        st2, _ = call("GET", f"/api/v1/me/pii?session_token={tok}")
        ok("contract: me/pii DELETE withdraws + deletes", st == 200 and d.get("data", {}).get("deleted") is True and st2 == 404)

        with sync_playwright() as pw:
            exe = chrome_path()
            browser = pw.chromium.launch(executable_path=exe) if exe else pw.chromium.launch()
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, accept_downloads=True)
            page = ctx.new_page()
            page.on("dialog", lambda d: d.accept())
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))

            # ---------- flow ----------
            page.goto(base + "/?source_channel=poster_A", wait_until="load")
            page.wait_for_selector('[data-testid="view-entry"].active')
            ok("entry: AI badge visible", page.locator('[data-testid="ai-badge"]').is_visible())
            ok("entry: source_channel captured", "poster_A" in page.locator("#entry-source").inner_text())
            page.click('[data-testid="btn-start"]')
            page.wait_for_selector('[data-testid="view-consent"].active')
            ok("consent: badge visible on consent", page.locator('[data-testid="ai-badge"]').is_visible())
            ok("consent: agree button disabled before check", page.locator('[data-testid="btn-agree"]').is_disabled())
            page.check('[data-testid="consent-check"]')
            ok("consent: agree button enabled after check", page.locator('[data-testid="btn-agree"]').is_enabled())
            page.click('[data-testid="btn-agree"]')
            page.wait_for_selector('[data-testid="view-chat"].active')
            ok("consent: moved to chat", page.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 0/7")
            ok("chat: AI badge visible", page.locator('[data-testid="ai-badge"]').is_visible())

            # field 1 name
            page.fill('[data-testid="chat-input"]', "张三")
            page.click('[data-testid="btn-send"]')
            ok("chat: progress 1/7 after name", page.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 1/7")
            # field 2 phone: invalid then valid
            page.fill('[data-testid="chat-input"]', "12345")
            page.click('[data-testid="btn-send"]')
            ok("chat: invalid phone rejected", page.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 1/7")
            page.fill('[data-testid="chat-input"]', "13800138000")
            page.click('[data-testid="btn-send"]')
            ok("chat: progress 2/7 after phone", page.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 2/7")
            # field 3 city
            page.locator('[data-testid="quick-replies"] .chip', has_text="杭州市").click()
            ok("chat: progress 3/7 after city", page.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 3/7")

            # policy Q&A with source tag
            page.click('[data-testid="btn-policy"]')
            page.locator("#policy-chips .chip", has_text="健康证").click()
            ok("policy: answer card has source tag", page.locator('[data-testid="policy-source"]').is_visible() and "出处：" in page.locator('[data-testid="policy-source"]').inner_text())

            # offline for 10s then online — progress must persist
            ctx.set_offline(True)
            page.wait_for_timeout(10000)
            ok("offline: banner visible", page.locator('[data-testid="offline-banner"]').is_visible())
            ctx.set_offline(False)
            page.wait_for_timeout(1200)
            ok("offline: banner hidden after reconnect", not page.locator('[data-testid="offline-banner"]').is_visible())
            ok("offline: progress kept at 3/7", page.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 3/7")

            # field 4 station
            page.locator('[data-testid="quick-replies"] .chip', has_text="科技园站").click()
            # field 5 availability
            page.locator('[data-testid="quick-replies"] .chip', has_text="本周内").click()
            # field 6 experience
            page.locator('[data-testid="quick-replies"] .chip').filter(has_text=re.compile(r"^有$")).click()
            # field 7 ebike
            page.locator('[data-testid="quick-replies"] .chip').filter(has_text=re.compile(r"^有$")).click()
            page.wait_for_selector('[data-testid="btn-to-sites"]:not(.hidden)')
            ok("chat: 7/7 progress", page.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 7/7")

            page.click('[data-testid="btn-to-sites"]')
            page.wait_for_selector('[data-testid="view-sites"].active')
            ok("sites: AI badge visible", page.locator('[data-testid="ai-badge"]').is_visible())
            page.click('[data-testid="site-card-st_keji"]')
            page.locator('[data-testid="slot-btn"]').first.click()
            page.wait_for_selector('[data-testid="btn-book"]:not([disabled])')
            ok("sites: book button enabled", page.locator('[data-testid="btn-book"]').is_enabled())
            page.click('[data-testid="btn-book"]')
            page.wait_for_selector('[data-testid="view-result"].active')
            ok("result: AI badge visible", page.locator('[data-testid="ai-badge"]').is_visible())
            rc = page.locator('[data-testid="result-card"]').inner_text()
            ok("result: site + slot shown", "科技园站" in rc and "已预约" in rc)

            # me page: view / edit / export / withdraw
            page.click('[data-testid="btn-me"]')
            page.wait_for_selector('[data-testid="view-me"].active')
            ok("me: AI badge visible", page.locator('[data-testid="ai-badge"]').is_visible())
            mc = page.locator('[data-testid="me-content"]').inner_text()
            ok("me: masked phone shown", "138****8000" in mc and "张三" in mc)
            page.click('[data-testid="btn-edit"]')
            page.fill("#edit-name", "张三丰")
            page.click('[data-testid="btn-save-edit"]')
            page.wait_for_timeout(400)
            ok("me: edit saved", "张三丰" in page.locator('[data-testid="me-content"]').inner_text())
            with page.expect_download() as dl:
                page.click('[data-testid="btn-export"]')
            ok("me: export downloads json", dl.value.suggested_filename.endswith(".json"))

            # responsive widths + 150% font on current view
            for w in (375, 390, 414):
                page.set_viewport_size({"width": w, "height": 844})
                page.wait_for_timeout(120)
                sw = page.evaluate("[document.documentElement.scrollWidth, window.innerWidth]")
                ok(f"layout {w}px: no horizontal overflow", sw[0] <= sw[1] + 1, str(sw))
            page.set_viewport_size({"width": 390, "height": 844})
            page.evaluate("document.documentElement.style.fontSize='150%'")
            page.wait_for_timeout(150)
            sw = page.evaluate("[document.documentElement.scrollWidth, window.innerWidth]")
            ok("layout 150% font: no horizontal overflow", sw[0] <= sw[1] + 1, str(sw))
            page.evaluate("document.documentElement.style.fontSize='100%'")

            # withdraw
            page.click('[data-testid="btn-withdraw"]')
            page.wait_for_timeout(600)
            ok("withdraw: back to entry", page.locator('[data-testid="view-entry"].active').count() == 1)
            ok("withdraw: modal shown", page.locator('[data-testid="modal"].show').count() == 1)
            sid = page.evaluate("JSON.parse(localStorage.getItem('rider_intake_v1')||'{}').sessionId")
            ok("withdraw: local session cleared", sid in (None, ""))
            page.click("#modal-close")

            ok("no page errors", len(errors) == 0, "; ".join(errors[:2]))

            # reload-resume test (new context): mid-chat reload keeps progress from localStorage
            ctx2 = browser.new_context(viewport={"width": 390, "height": 844})
            p2 = ctx2.new_page()
            p2.on("dialog", lambda d: d.accept())
            p2.goto(base + "/?source_channel=poster_B", wait_until="load")
            p2.click('[data-testid="btn-start"]'); p2.check('[data-testid="consent-check"]'); p2.click('[data-testid="btn-agree"]')
            p2.fill('[data-testid="chat-input"]', "李四"); p2.click('[data-testid="btn-send"]')
            p2.fill('[data-testid="chat-input"]', "13900139000"); p2.click('[data-testid="btn-send"]')
            p2.reload(wait_until="load")
            p2.wait_for_selector('[data-testid="view-chat"].active')
            ok("reload: resumes chat with 2/7", p2.locator('[data-testid="progress-text"]').inner_text().strip() == "已收集 2/7")
            ctx2.close()
            browser.close()
    except Exception as e:  # noqa: BLE001
        failures.append("exception: " + repr(e))
        lines.append("EXCEPTION " + repr(e))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()

    lines.append("")
    lines.append(f"RESULT: {'ALL PASS' if not failures else 'FAILED (' + str(len(failures)) + ')'}")
    text = "\n".join(lines)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(text + "\n", encoding="utf-8")
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    print(text)
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
