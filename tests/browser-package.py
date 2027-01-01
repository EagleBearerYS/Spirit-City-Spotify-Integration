"""Offline browser -> packaged app -> actual Spotify adapter -> simulated Connect."""

from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import struct
import subprocess
import sys
import tempfile
from time import monotonic
from playwright.sync_api import sync_playwright, expect

if len(sys.argv) != 2:
    raise SystemExit("Pass the path to a complete extracted Windows package.")
tests = Path(__file__).resolve().parent
pkg = Path(sys.argv[1]).resolve()
with_app = (pkg / "dist" / "spotify-client-id.txt").is_file()
version = json.loads((pkg / "package.json").read_text(encoding="utf-8-sig"))["version"]
if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z_.+-]{0,63}", version):
    raise SystemExit("Invalid package version.")
base = tests.parent / "artifacts" / ("checks-" + version)
base.mkdir(parents=True, exist_ok=True)
art = [
    ("36435b", "ba6e6b", "efc286"),
    ("182b4d", "5b79a7", "c1dafa"),
    ("c6aaaa", "88668e", "ffd5b5"),
    ("214c52", "436d71", "ffe8aa"),
    ("5a2331", "b94832", "fcbd7b"),
    ("441f67", "8062b1", "edbadd"),
    ("c27070", "e19a9a", "ffead2"),
    ("3d556c", "273455", "d7a896"),
    ("334451", "84a08a", "dfddbc"),
    ("255450", "569c81", "eee6b6"),
]


def cover(i):
    a, b, c = art[i]
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="140" height="140" viewBox="0 0 100 100">
      <defs><linearGradient id="d" x1="0" y1="0" x2=".5" y2="1">
      <stop stop-color="#{a}" /><stop offset=".9" stop-color="#{b}"/></linearGradient></defs>
      <rect width="100" height="100" fill="url(#d)"/>
      <circle cx="{25+i*5}" cy="{32+(i%3)*9}" r="{16+i%3*4}" fill="#{c}"/>
      <path d="M0 {59+i%3*8} Q24 59 50 {70-i%4*8} T100 53 V100 H0Z" fill="#{a}" opacity=".75"/>
      <path d="M0 68 Q28 {47+i%4*10} 70 73 L100 59 V100 H0Z" fill="#101f2f" opacity=".48"/>
      <path d="M0 79 L{20+i*5} 72 L100 {90-i*3} V100 H0Z" fill="#0a1225" opacity=".72"/></svg>"""


def custom_save(folder):
    # Synthetic Unreal string property. No real game save is opened.
    address = (folder.as_posix() + "/\0").encode("utf-16le")
    data = b"GVAS"
    for key in (b"ImportFolderAddress\0", b"StrProperty\0"):
        data += struct.pack("<i", len(key)) + key
    return data + struct.pack("<iiBi", 0, 4 + len(address), 0, -(len(address) // 2)) + address + b"None\0\0\0\0\0"


def exercise(origin, work):
    problems = []

    def handle(route):
        u = urlsplit(route.request.url)
        if route.request.url.startswith(origin + "/"):
            return route.continue_()
        if u.hostname == "covers.invalid":
            return route.fulfill(content_type="image/svg+xml", body=cover(int(u.path[1:-4])))
        problems.append("unexpected network request to " + str(u.hostname))
        route.abort()

    def events():
        trace = work / "trace.jsonl"
        return [json.loads(line) for line in trace.read_text(encoding="utf-8").splitlines()] if trace.exists() else []

    def commands():
        return [e for e in events() if e["event"] == "command"]

    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            args=[
                "--disable-background-networking",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            ],
            ignore_default_args=["--hide-scrollbars"],
        )
        ctx = browser.new_context(
            service_workers="block",
            viewport=dict(width=571, height=342),
            locale="en-US",
            reduced_motion="reduce",
        )
        ctx.route("**/*", handle)
        page = ctx.new_page()
        page.set_default_timeout(7000)
        page.on("pageerror", lambda e: problems.append(str(e)))

        def action(selector, cmd):
            n = len(commands())
            with page.expect_response("**/api/player/" + cmd) as result:
                page.click(selector)
            assert result.value.status == 200, (cmd, result.value.text())
            out = commands()
            assert len(out) == n + 1, (cmd, n, out[-2:])
            assert out[-1]["action"] == ("player" if cmd == "device" else cmd)
            return out[-1]

        def capture(name):
            page.mouse.move(2, 2)
            page.screenshot(path=base / ("player-" + name + ".png"))

        def opener(selector, name):
            url = page.url
            event = name + "-requested"
            assert not any(e["event"] == event for e in events())
            with page.expect_response("**/api/open-" + name) as result:
                page.click(selector)
            assert result.value.ok and result.value.request.post_data_json == {}
            assert sum(e["event"] == event for e in events()) == 1
            assert page.url == url and len(ctx.pages) == 1

        def wait_library(source):
            # Poll a completed response, not a JavaScript Promise that may be
            # truthy before its value is ready. A login starts a background writer.
            deadline = monotonic() + 30
            while True:
                reply = page.request.get(origin + "/api/native-library", max_redirects=0)
                assert reply.ok, reply.status
                status = reply.json()
                assert status["state"] != "error", status
                if status["state"] == "ready" and source in status["sources"]:
                    manifest = work / "CustomAudio" / "Spotify" / "manifest.json"
                    playlists = json.loads(manifest.read_text(encoding="utf-8-sig"))["playlists"]
                    assert [p["source"] for p in playlists] == status["sources"]
                    assert sum(len(p["tracks"]) for p in playlists) == status["tracks"]
                    return playlists
                assert monotonic() < deadline, status
                page.wait_for_timeout(150)

        try:
            if with_app:
                page.goto(origin + "/spirit-sync")
                page.wait_for_selector("#connect")
                expect(page.locator("#clientSetup")).to_be_hidden()
                assert not re.search(r"developer|client id|redirect uri", page.locator("#welcome").inner_text(), re.I)
                assert not (work / "fixture.json").exists()
                capture("sign-in")
                opener("#connect", "login")
                auth = ctx.new_page()
                auth.goto(origin + "/login?from=game")
                expect(auth.locator("h1")).to_have_text("Spotify connected")
                auth.close()
                page.wait_for_selector("#welcome", state="hidden")
                assert not any(e["event"] == "dashboard-requested" for e in events())
                assert (work / "fixture.env").read_bytes() == b"ClientID=\r\n"
                print("PASS packaged app, one sign-in, no dashboard or settings edits")
            else:
                page.goto(origin + "/")
                page.wait_for_selector("#clientSetup")
                opener("#openDashboard", "dashboard")
                expect(page.locator("#redirectUri")).to_have_value(origin + "/auth/callback")
                page.fill("#clientId", "a" * 32)
                page.click("#saveClient")
            page.wait_for_selector(".track")
            expect(page.locator("#deviceName")).to_have_text("Phone")
            expect(page.locator("#nowTitle")).to_have_text("Faded Polaroid")
            assert not commands(), commands()
            assert (work / "fixture.json").exists()
            print("PASS fresh setup, PKCE redirect, saved session, player and active phone")
            page.goto(origin + "/spirit-sync")
            page.wait_for_selector(".track")
            page.wait_for_selector("#volumeAlternative")
            page.click("#menuButton")
            expect(page.locator("#appVersion")).to_have_text("Spirit Sync " + version)
            opener("#openReleases", "releases")
            page.wait_for_selector("#menuPanel", state="hidden")
            assert not commands(), commands()
            print("PASS dashboard and release links only open on explicit clicks and preserve the player")
            page.click("#devicesButton")
            page.wait_for_selector("#openDesktop")
            capture("open-desktop")
            page.click("#openDesktop")
            page.wait_for_selector('[data-device-id="pc"]')
            assert not commands()
            assert len([e for e in events() if e["event"] == "desktop-opened"]) == 1
            capture("devices")
            move = action('[data-device-id="pc"]', "device")
            assert move["body"] == {"device_ids": ["pc"], "play": True}, move
            assert (
                move["device"] == "pc"
                and move["playing"] is True
                and move["current"] == 3
                and move["progress"] == 48500
            )
            expect(page.locator("#deviceName")).to_have_text("Studio PC")
            expect(page.locator("#play")).to_have_attribute("title", "Pause")
            expect(page.locator("#volumeValue")).to_have_text("62%")
            assert action("#mute", "volume")["volume"] == 0
            assert action("#mute", "volume")["volume"] == 62
            assert action("#play", "pause")["playing"] is False
            print(
                "PASS Desktop discovery, playing phone to desktop, original progress, mute and restore, pause"
            )
            page.keyboard.press("Control+g")
            page.fill("#songNumber", "1,234")
            page.click("#confirmJump")
            page.wait_for_selector('#songNumber[aria-invalid="true"]')
            page.fill("#songNumber", "2500")
            page.click("#confirmJump")
            page.wait_for_selector(".jump-arrival")
            assert len(commands()) == 4
            state = action(".jump-arrival", "play")
            assert state["body"]["uris"][:2] == ["spotify:track:T2499", "spotify:track:T2500"]
            assert action("#next", "next")["current"] == 2500
            expect(page.locator("#nowTitle")).to_have_text("Window Seat")
            assert action(".hero button.play", "pause")["playing"] is False
            state = action(".hero button.play", "play")
            assert state["body"] is None and state["current"] == 2500
            print("PASS unavailable song, paged queue, Next, pause and resume from header")
            page.click('[data-source="spotify:playlist:PL0"]')
            page.wait_for_selector('.track[data-index="1"]')
            state = action('.track[data-index="1"]', "play")
            assert state["body"]["context_uri"] == "spotify:playlist:PL0"
            assert state["current"] == 1
            assert action("#shuffle", "shuffle")["shuffle"]
            assert action("#repeat", "repeat")["repeat"] != "off"
            expect(page.locator("#nowTitle")).to_have_text("Sunrise at the Pier")
            page.wait_for_selector("#notice", state="hidden")
            page.wait_for_function("() => document.querySelectorAll('.art img').length > 5")
            capture("compact")
            page.set_viewport_size(dict(width=1024, height=576))
            capture("wide")
            page.set_viewport_size(dict(width=320, height=240))
            capture("small")
            assert page.evaluate("document.documentElement.scrollWidth<=320")
            page.set_viewport_size(dict(width=571, height=342))
            print("PASS playlist context, shuffle, repeat and resize without losing the active title")
            page.fill("#search", "Midnight")
            page.wait_for_selector('.track[data-uri="spotify:track:T7"]')
            state = action('.track[data-uri="spotify:track:T7"]', "play")
            assert state["current"] == 7
            paused = action("#play", "pause")
            assert paused["playing"] is False
            page.click("#devicesButton")
            move = action('[data-device-id="phone"]', "device")
            assert move["body"] == {"device_ids": ["phone"], "play": False}, move
            assert move["device"] == "phone" and move["playing"] is False
            assert move["current"] == paused["current"] == 7 and move["progress"] == paused["progress"]
            expect(page.locator("#deviceName")).to_have_text("Phone")
            expect(page.locator("#play")).to_have_attribute("title", "Play")
            page.wait_for_selector("#volumeAlternative")
            playlists = wait_library("spotify:playlist:PL0")
            assert len(playlists) == 5
            assert all(len(p["tracks"]) == 100 for p in playlists)
            print("PASS search without import, paused handoff, automatic 5-list / 500-row native sync")
            previous = len(commands())
            page.click('[data-source="spotify:playlist:PL0"]')
            page.wait_for_selector('.track[data-index="1"]')
            with page.expect_response("**/api/native-library/pin", timeout=30000) as pinned:
                page.click("button.pin")
            assert pinned.value.ok
            assert pinned.value.json()["library"]["customFolderLinked"] is False
            with page.expect_response("**/api/native-library/folder") as link:
                page.click("#linkCustomFolder")
            assert link.value.ok
            assert link.value.headers["cache-control"] == "no-store"
            assert Path(link.value.json()["folder"]) == work / "CustomAudio" / "Spotify"
            page.wait_for_selector("#folderDialog")
            page.wait_for_selector("#copyFolder")
            page.click("#closeFolder")
            page.wait_for_selector("#folderDialog", state="hidden")
            setting = work / "Saved" / "SaveGames" / "SCLS_CustomMusic.sav"
            assert not setting.exists()
            assert previous == len(commands())
            print("PASS unlinked Custom pin offers only its own folder without playback or save changes")
            publishes = sum(e["event"] == "sync-library" for e in events())
            setting.parent.mkdir(parents=True, exist_ok=True)
            linked = custom_save(work / "CustomAudio" / "Spotify")
            setting.write_bytes(linked)
            page.wait_for_selector("#linkCustomFolder", state="detached", timeout=17000)
            assert page.locator("a.pin.pinned").is_visible()
            assert setting.read_bytes() == linked
            assert sum(e["event"] == "check-folder" for e in events()) == 1
            assert sum(e["event"] == "sync-library" for e in events()) == publishes
            assert previous == len(commands())
            print("PASS linked Custom hides the prompt in-session without rewriting or starting playback")
            page.click("#menuButton")
            page.click("#logOut")
            expect(page.locator("#cancelLogout")).to_be_focused()
            page.click("#cancelLogout")
            assert (work / "fixture.json").exists()
            assert not any(e["event"] == "clear-library" for e in events())
            page.click("#menuButton")
            page.click("#logOut")
            with page.expect_response("**/logout", timeout=120000) as result:
                page.click("#confirmLogout")
            assert result.value.ok and result.value.request.post_data_json == {}
            # A successful disconnect reloads the page immediately, invalidating
            # the old CDP body. A warning would leave the dialog open instead.
            assert sum(e["event"] == "clear-library" for e in events()) == 1
            page.wait_for_selector("#connect")
            expect(page.locator("#logoutDialog")).to_have_count(0)
            assert not (work / "fixture.json").exists()
            assert not (work / "prefs.json").exists()
            mirror = work / "CustomAudio" / "Spotify"
            assert not (mirror / "manifest.json").exists()
            assert len(list((mirror / "Spotify").glob("Spotify *.wav"))) == 12
            previous = len(commands())
            with page.expect_response("**/api/open-login"):
                page.click("#connect")
            assert any(e["event"] == "login-requested" for e in events())
            auth = ctx.new_page()
            auth.goto(origin + "/login?from=game")
            expect(auth.locator("h1")).to_have_text("Spotify connected")
            assert auth.locator("script").count() == 0
            auth.close()
            page.wait_for_selector("#welcome", state="hidden")
            page.wait_for_selector(".track")
            expect(page.locator("#deviceName")).to_have_text("Phone")
            playlists = wait_library("spotify:queue")
            assert playlists[0]["source"] == "spotify:queue"
            assert len(playlists[0]["tracks"]) == 3
            assert len(commands()) == previous
            assert not problems, problems
            assert not [e for e in events() if e["event"] == "error"]
            print(
                "PASS logout, in-game sign-in, quiet return to player, zero browser errors or remote requests"
            )
        except Exception:
            print("issues", problems)
            if (work / "trace.jsonl").exists():
                print("recent events", str(events()[-5:])[-800:])
            capture("failure")
            raise
        finally:
            ctx.close()
            browser.close()


with tempfile.TemporaryDirectory(prefix="spirit-sync-check-") as temp:
    instance = subprocess.Popen(
        [str(pkg / "bin" / "node.exe"), str(tests / "browser-package.mjs"), str(pkg)],
        cwd=temp,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    try:
        origin = instance.stdout.readline().strip()
        assert origin.startswith("http://127.0.0.1:"), origin
        exercise(origin, Path(temp))
    finally:
        instance.stdin.close()
        try:
            instance.wait(timeout=10)
        except subprocess.TimeoutExpired:
            instance.terminate()
            instance.wait(timeout=5)
        if instance.returncode or sys.exc_info()[0]:
            print(instance.stdout.read())
        assert instance.returncode == 0, instance.returncode
