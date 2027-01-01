"""Offline visual and interaction checks for Spirit Sync.

Run with python tests/ui-layout.py after installing Python Playwright and its
Chromium browser. Pass e.g. 571x342 320x240 for just those viewports. Every
request is fulfilled in memory in an offline, disposable browser context.
"""

import json
from pathlib import Path
import sys
import traceback
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
OUTPUT = ROOT / "artifacts" / ("checks-" + VERSION) / "ui"
ORIGIN = "http://spirit-sync.invalid"
TYPES = {".html": "text/html", ".js": "application/javascript", ".css": "text/css",
         ".svg": "image/svg+xml", ".png": "image/png"}
FILES = {"/" + path.name: path for path in (ROOT / "public").iterdir() if path.suffix in TYPES}
PAGES = {"/spirit-sync": "/ingame.html", "/native-export": "/export.html", "/player": "/index.html"}
SIZES = ("320x240", "360x640", "390x320", "480x270", "490x300", "491x300", "529x335",
         "530x335", "550x335", "571x342", "640x360", "744x444", "800x450", "840x500", "841x561",
         "970x600", "1024x576", "1280x720", "1920x1080")
CAPTURE = {"320x240", "480x270", "571x342", "840x500", "1280x720"}
LONG = "A very long title to verify ellipsis and layout — 音楽・静かな夜 🌿 " * 4


def art(index):
    return f"https://covers.invalid/{index % 7}.svg"


def track(index):
    return {
        "uri": f"spotify:track:T{index}", "title": f"Song {index + 1:,} · {LONG}",
        "artist": "Studio Ensemble · " + LONG, "durationMs": 242000, "image": art(index),
        "contextPosition": index,
    }


def playlist(index):
    return {
        "source": f"spotify:playlist:P{index}", "kind": "playlist",
        "name": f"Playlist {index + 1} · {LONG}", "owner": "Listener · " + LONG,
        "trackCount": 5000, "image": art(index + 1),
    }


class Fixture:
    def __init__(self):
        self.posts = []
        self.errors = []
        self.offsets = []
        self.connected = True
        self.configured = True
        self.mode = "remote"
        self.playing = False
        self.index = 0
        self.selected = ""
        self.active = "pc"
        self.desktop_available = True
        self.phone_available = True
        self.speakers = []
        self.fail_transfer = False
        self.fail_opener = False
        self.folder_linked = None
        self.hold_login = False
        self.hold_logout = False
        self.missing = set()
        self.volume = 72
        self.progress = 65000
        self.counts = {}
        self.selection = {"configured": False, "sources": [], "limit": 100}
        self.library = {"state": "ready", "tracks": 100, "playlists": 1, "folders": 1,
                        "message": "In Music → Custom, click Refresh Folders, then choose a folder."}

    def select(self, sources, limit):
        self.selection = {"configured": True, "sources": sources, "limit": limit}
        sizes = [min(limit, self.counts.get(source, 5000)) for source in sources]
        folders = sum((count + 99) // 100 for count in sizes)
        message = (f"{folders} folders ready. In Custom, click Refresh Folders, then choose a folder."
                   if folders > len(sources) else "In Music → Custom, click Refresh Folders, then choose a folder.")
        self.library = {"state": "ready", "tracks": sum(sizes), "playlists": len(sources),
                        "sources": sources, "folders": folders, "message": message}
        if self.folder_linked is not None:
            self.library["customFolderLinked"] = self.folder_linked
            if not self.folder_linked:
                self.library["message"] = "Choose the Spirit Sync folder once in Music → Custom."

    def route(self, route):
        request = route.request
        url = urlsplit(request.url)
        if url.hostname == "covers.invalid":
            tone = int(url.path[1]) * 48 + 100
            svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
              <rect width="100" height="100" fill="hsl({tone}, 42%, 36%)"/>
              <circle cx="52" cy="40" r="24" fill="hsl({tone+80}, 46%, 76%)"/>
              <path d="M0 30L100 85V100H0Z" fill="hsl({tone+32}, 48%, 23%)"/>
              <path d="M0 90L100 45V100H0Z" fill="hsl({tone}, 50%, 16%)"/>
            </svg>"""
            return route.fulfill(content_type="image/svg+xml", body=svg)
        if url.hostname == "spirit-sync.invalid":
            file = FILES.get(PAGES.get(url.path, url.path))
            if file:
                return route.fulfill(content_type=TYPES[file.suffix], body=file.read_bytes())
            if url.path.startswith("/api/") or url.path == "/logout":
                if request.method == "POST":
                    if request.headers.get("x-spirit-sync-source") != "ingame":
                        self.errors.append("Missing in-game command header on " + url.path)
                    self.posts.append((url.path, request.post_data_json))
                    if url.path == "/api/player/device" and self.fail_transfer:
                        return route.fulfill(status=409, json={"error": "That device just went offline."})
                    if url.path in ("/api/open-dashboard", "/api/open-releases", "/api/open-login"):
                        assert request.post_data_json == {}
                        if url.path == "/api/open-login" and self.hold_login:
                            self.pending_login = route
                            return
                        if self.fail_opener:
                            return route.fulfill(status=409, json={"error": "Browser unavailable."})
                        return route.fulfill(json={"ok": True})
                    if url.path == "/logout":
                        assert request.post_data_json == {}
                        if self.hold_logout:
                            self.pending_logout = route
                            return
                        self.connected = False
                        return route.fulfill(json={"ok": True, "warning": "Some generated files remain on this PC."})
                reply = self.api(url.path, parse_qs(url.query), request.post_data_json or {})
                if reply is not None:
                    return route.fulfill(json=reply)
        self.errors.append("Unexpected request " + request.url)
        route.abort()

    def api(self, path, query, body):
        offset = int(query.get("offset", ["0"])[0])
        computer = {"id": "pc", "type": "Computer", "name": "Studio PC · " + LONG,
                    "volume_percent": self.volume, "is_local": True,
                    "supports_volume": True, "is_active": self.active == "pc"}
        phone = {"id": "phone", "type": "Smartphone", "name": "Phone · " + LONG,
                 "supports_volume": False, "is_active": self.active == "phone"}
        if path == "/api/config":
            return {"version": VERSION, "hasClientId": self.configured, "canConfigureClient": not self.configured,
                    "redirectUri": "http://127.0.0.1:8012/auth/callback", "spotifyPlaybackMode": self.mode}
        if path == "/api/now-playing":
            song = track(self.index)
            return {"connected": self.connected, "playback": {"title": song["title"],
                    "artist": song["artist"], "isPlaying": self.playing}}
        if path == "/api/status":
            if not self.connected:
                return {"connected": False}
            song = track(self.index)
            return {"connected": True, "authorizationReady": True, "playback": {
                "device": computer if self.active == "pc" else phone,
                "is_playing": self.playing, "progress_ms": self.progress,
                "item": {"name": song["title"], "uri": song["uri"], "duration_ms": song["durationMs"],
                         "artists": [{"name": song["artist"]}], "album": {"images": [{"url": song["image"]}]}},
            }}
        if path == "/api/player/devices":
            devices = ([computer] if self.desktop_available else []) + ([phone] if self.phone_available else [])
            return {"devices": devices + self.speakers, "selectedId": self.selected}
        if path == "/api/open-spotify":
            assert body == {"uri": "spotify:liked"}
            self.desktop_available = True
            return {"ok": True}
        if path == "/api/player/device":
            assert body["transfer"] is True
            self.selected = body["deviceId"]
            transferred = bool(self.selected and self.selected != self.active)
            if transferred:
                self.active = self.selected
            return {"ok": True, "deviceId": self.selected, "selectedId": self.selected, "transferred": transferred}
        if path == "/api/player/volume":
            self.volume = body["volume"]
            return {"ok": True}
        if path == "/api/player/seek":
            self.progress = body["positionMs"]
            return {"ok": True}
        if path == "/api/player/play":
            self.playing = True
            if body.get("uris"):
                self.index = int(body["uris"][0].split(":T")[-1])
            return {"ok": True, "deviceId": "pc"}
        if path == "/api/player/pause":
            self.playing = False
            return {"ok": True}
        if path == "/api/music/home":
            return {"collections": [playlist(i) for i in range(offset, min(offset + 50, 171))],
                    "total": 171, "next": offset + 50 if offset < 150 else None}
        if path == "/api/music/tracks":
            self.offsets.append(offset)
            return {"tracks": [track(i) for i in range(offset, offset + 50) if i not in self.missing],
                    "total": 5000, "next": offset + 50 if offset < 4950 else None}
        if path == "/api/music/search":
            return {"tracks": [track(1)], "playlists": [playlist(0)],
                    "albums": [dict(playlist(1), name="Album · " + LONG, source="spotify:album:A")],
                    "next": None}
        if path == "/api/native-export/selection":
            if self.folder_linked is not None:
                return {**self.selection, "customFolderLinked": self.folder_linked}
            return self.selection
        if path in ("/api/native-library", "/api/native-library/refresh"):
            return self.library
        if path == "/api/native-library/pin":
            self.select([body["source"]], self.selection["limit"])
            return {"selection": self.selection, "library": self.library}
        if path == "/api/native-export":
            if body:
                if body.get("automatic"):
                    self.select(["spotify:liked"], 100)
                    self.selection = {"configured": False, "sources": ["auto", "spotify:liked"], "limit": 100}
                else:
                    self.select(body["sources"], body["limit"])
                return self.selection
            options = [{"source": "spotify:liked", "name": "Liked Songs", "kind": "liked", "trackCount": 5000}]
            first = 50 if "first" in query else 171
            options.extend(playlist(i) for i in range(first))
            for option in options:
                option["trackCount"] = self.counts.get(option["source"], option["trackCount"])
            return {"selection": self.selection, "options": options, "library": self.library,
                    "next": 50 if first == 50 else None}


# Check actual hit targets as well as rectangles. A cropped grid can position a
# button inside the document but beyond the game viewport or under another row.
MEASURE = """({controls, containers}) => {
    const errors = [], sizes = {};
    for (const selector of controls) {
        const el = document.querySelector(selector);
        const r = el?.getBoundingClientRect();
        if (!r?.width || !r.height) { errors.push(selector + ' missing'); continue; }
        sizes[selector] = [r.x, r.y, r.width, r.height].map(Math.round);
        if (r.left < -0.5 || r.right > innerWidth + .5 || r.top < -.5 || r.bottom > innerHeight + .5)
            errors.push(selector + ' outside viewport ' + sizes[selector]);
        const hit = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
        if (!el.contains(hit)) errors.push(selector + ' covered by ' + (hit?.id || hit?.tagName));
    }
    for (const selector of containers) {
        const el = document.querySelector(selector);
        if (!el?.clientWidth) errors.push(selector + ' absent');
        else if (el.scrollWidth > el.clientWidth + 1)
            errors.push(selector + ' overflows horizontally by ' + (el.scrollWidth - el.clientWidth));
    }
    return {errors, sizes};
}"""


class Layout:
    def __init__(self, page, fixture, size):
        self.page = page
        self.fixture = fixture
        self.size = size
        self.measurements = {}
        self.errors = fixture.errors

    def check(self, state, controls, containers="", capture=False):
        result = self.page.evaluate(MEASURE, {"controls": controls.split(), "containers": containers.split()})
        self.measurements[state] = result["sizes"]
        self.errors.extend(state + " " + error for error in result["errors"])
        if result["errors"] or (self.size in CAPTURE and capture):
            self.page.screenshot(path=OUTPUT / f"{self.size}-{state}.png")
        return result["sizes"]

    def privacy(self, source):
        page = self.page
        posted, url = len(self.fixture.posts), page.url
        opener = "#menuPrivacy" if source == "settings" else "#welcomePrivacy"
        page.focus(opener)
        page.keyboard.press("Enter")
        page.wait_for_selector("#privacyText:focus")
        self.check("privacy-" + source, "#privacyTitle #privacyText #closePrivacy",
                   "#privacyDialog #privacyText", source == "setup")
        text = page.inner_text("#privacyText")
        assert all(word in text for word in ["Spotify", "playlists", "Windows account", "diagnostic logs",
                                             "GitHub", "Log out of Spotify", "Refresh Folders"])
        assert ("streaming, email and private profile" in text) == (self.fixture.mode != "remote")
        assert page.evaluate("privacyText.scrollTop === 0")
        if page.evaluate("privacyText.scrollHeight > privacyText.clientHeight"):
            page.keyboard.press("End")
            page.wait_for_function("() => privacyText.scrollTop + privacyText.clientHeight >= privacyText.scrollHeight - 1")
            self.check("privacy-end", "#closePrivacy", "#privacyDialog")
        if source == "login":
            page.mouse.click(2, 2)
        elif source == "setup":
            page.click("#closePrivacy")
        else:
            page.keyboard.press("Escape")
        page.wait_for_selector("#privacyDialog", state="hidden")
        page.wait_for_selector(("#menuButton" if source == "settings" else opener) + ":focus")
        assert len(self.fixture.posts) == posted and page.url == url

    def player(self):
        page, fixture = self.page, self.fixture
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#results .track")
        page.wait_for_selector("#volume")
        page.wait_for_selector("#collections .collection", state="attached")
        assert not fixture.posts, "Startup sent commands"
        controls = ("#showLibrary #search #spotifyAttribution #devicesButton #menuButton "
                    ".title-link .jump-trigger .pin .hero>.play #now #shuffle #previous #play #next #repeat "
                    "#seek #mute #volume #volumeValue")
        containers = "body .topbar .workspace #browser .hero #results .now-playing .volume"
        sizes = self.check("player", controls, containers, True)
        for selector, minimum in [("#volume", 32), ("#search", 65), ("#seek", 55)]:
            if sizes[selector][2] < minimum:
                self.errors.append(selector + " too narrow " + str(sizes[selector][2]))
        if page.locator("#results").evaluate("e => e.clientHeight") < 39:
            self.errors.append("Cannot see a whole song")
        if not page.locator("#results").evaluate("e => e.scrollHeight > e.clientHeight"):
            self.errors.append("No scrollable track list")

        if self.size in CAPTURE:
            page.click("#menuButton")
            self.check("settings", "#menuPanel>a:first-child #reload #logOut #appVersion #menuPrivacy #openReleases", "#menuPanel")
            assert page.inner_text("#appVersion") == "Spirit Sync " + VERSION
            assert not fixture.posts
            page.keyboard.press("Escape")
            assert page.locator("#menuPanel").is_hidden()
        if self.size == "571x342":
            page.click("#menuButton")
            fixture.fail_opener = True
            page.click("#openReleases")
            page.wait_for_selector("#releaseHint")
            assert "github.com" in page.inner_text("#releaseHint")
            assert page.locator("#devicesPanel").is_hidden()
            fixture.fail_opener = False
            page.click("#openReleases")
            page.wait_for_selector("#menuPanel", state="hidden")
            assert fixture.posts == [("/api/open-releases", {})] * 2
            assert page.url == ORIGIN + "/spirit-sync"
            seek = page.locator("#seek").bounding_box()
            with page.expect_request("**/api/player/seek"):
                page.mouse.click(seek["x"] + seek["width"] * .65, seek["y"] + seek["height"] / 2)
            page.wait_for_function("() => Number(document.getElementById('seek').value) > 140000")
            assert sum(path.endswith("/seek") for path, _ in fixture.posts) == 1
        page.click("#devicesButton")
        page.wait_for_selector("#deviceOptions button")
        self.check("devices", "#refreshDevices #closeDevices #deviceOptions>button:nth-child(2)", "#devicesPanel", True)
        pc = page.locator('[data-device-id="pc"]')
        phone = page.locator('[data-device-id="phone"]')
        assert "This computer" in pc.inner_text()
        if self.size == "571x342":
            # A sleeping phone must not expose a live speaker at its former click point.
            fixture.speakers = [{"id": name, "name": name, "type": "Speaker"} for name in ("One", "Two")]
            page.click("#refreshDevices")
            speaker = page.locator('[data-device-id="One"]')
            speaker.wait_for()
            original_position = phone.bounding_box()
            speaker_top = speaker.bounding_box()["y"]
            before = list(fixture.posts)
            fixture.phone_available = False
            fixture.speakers.reverse()
            page.click("#refreshDevices")
            page.wait_for_selector('[data-device-id="phone"]:disabled')
            assert "Offline" in phone.inner_text()
            assert abs(phone.bounding_box()["y"] - original_position["y"]) < 1
            assert abs(speaker.bounding_box()["y"] - speaker_top) < 1
            page.mouse.click(original_position["x"] + 12, original_position["y"] + 12)
            self.check("devices-offline", "#deviceOptions>button:nth-child(3)", "#devicesPanel", True)
            fixture.phone_available = True
            page.click("#refreshDevices")
            page.wait_for_selector('[data-device-id="phone"]:enabled')
            assert fixture.posts == before and fixture.active == "pc"
            fixture.speakers = []
        original = fixture.progress
        await_target = lambda name: page.wait_for_function("name => deviceName.textContent.startsWith(name)", arg=name)
        phone.click()
        page.wait_for_selector("#volumeAlternative")
        await_target("Phone")
        assert not fixture.playing and fixture.progress == original and fixture.active == "phone"
        self.check("device-volume", "#volumeAlternative")
        closed = self.size in ("320x240", "571x342", "1280x720")
        fixture.desktop_available = not closed
        page.click("#volumeAlternative")
        if closed:
            page.wait_for_selector("#openDesktop")
            self.check("desktop-closed", "#openDesktop #refreshDevices #closeDevices #deviceOptions>button:nth-child(2)", "#devicesPanel", True)
            count = len(fixture.posts)
            page.click("#openDesktop")
            page.wait_for_selector("#openDesktop:disabled")
            page.wait_for_selector('[data-device-id="pc"]:enabled')
            assert page.locator("#openDesktop").is_hidden()
            assert fixture.posts[count:] == [("/api/open-spotify", {"uri": "spotify:liked"})]
            assert fixture.active == "phone" and not fixture.playing and fixture.progress == original
            assert phone.get_attribute("aria-pressed") == "true"
        if self.size == "571x342":
            fixture.fail_transfer = True
            pc.click()
            page.wait_for_selector("#deviceHelp.device-warning")
            assert phone.get_attribute("aria-pressed") == "true"
            assert "offline" in page.locator("#deviceHelp").inner_text()
            assert fixture.active == "phone" and page.locator("#devicesPanel").is_visible()
            fixture.fail_transfer = False
        pc.click()
        await_target("Studio PC")
        page.wait_for_selector("#volume")
        assert not fixture.playing and fixture.progress == original and fixture.active == "pc"
        page.click("#devicesButton")
        page.locator("#deviceOptions button").first.click()
        page.wait_for_selector("#devicesPanel", state="hidden")
        assert fixture.selected == "" and fixture.active == "pc"
        assert not any(path.endswith(("/play", "/pause", "/transfer")) for path, _ in fixture.posts)
        volume = page.locator("#volume").bounding_box()
        page.mouse.click(volume["x"] + volume["width"] * .35, volume["y"] + volume["height"] / 2)
        page.wait_for_function("() => parseInt(volumeValue.textContent) < 50")
        with page.expect_request("**/api/player/volume"):
            page.click("#mute")
        page.wait_for_function("() => volumeValue.textContent === '0%'")
        page.click("#mute")
        page.wait_for_function("() => parseInt(volumeValue.textContent) > 0")
        page.click(".pin")
        page.wait_for_selector(".pin.pinned")
        assert page.locator("#linkCustomFolder").is_hidden()
        assert "First 100 in Custom" in page.locator(".hero p").inner_text()
        self.check("pinned", controls, containers, True)
        if self.size == "571x342":
            self.resize(744, 444)
            self.drag_to_end()
        else:
            page.locator("#results").evaluate("e => e.scrollTop = e.scrollHeight")
        last = page.locator('.track[data-index="4999"]')
        last.wait_for()
        assert fixture.offsets == [0, 4950], f"Unexpected page offsets {fixture.offsets}"
        assert page.locator("#results .track").count() <= 100, "Too many live song rows"
        with page.expect_request("**/api/player/play"):
            last.click()
        assert page.locator("#notice").is_hidden(), "Pin notice covered the new song"
        page.wait_for_function("() => nowTitle.textContent.startsWith('Song 5,000')")
        if self.size == "571x342":
            self.resize_at_end()
            # A playing handoff shouldn't cause a follow-up play, seek or pause.
            commands = len(fixture.posts)
            for endpoint in [phone, pc]:
                page.click("#devicesButton")
                endpoint.click()
                page.wait_for_selector("#devicesPanel", state="hidden")
                assert fixture.playing and fixture.index == 4999
            assert [route for route, _ in fixture.posts[commands:]] == ["/api/player/device"] * 2
        if self.size in CAPTURE:
            top = page.locator("#results").evaluate("e => e.scrollTop")
            pages = list(fixture.offsets)
            page.click(".pin.pinned")
            manager = page.frame_locator("#customManager")
            manager.locator("#limit").wait_for()
            assert page.url == ORIGIN + "/spirit-sync"
            self.check("custom-in-player", "#customManager", "#customDialog", True)
            if self.size == "571x342":
                manager.locator("#folderHelp").click()
                page.keyboard.press("Escape")
                assert manager.locator("#folderGuide").is_hidden()
                assert page.locator("#customDialog").is_visible()
                manager.locator("#limit").fill("200")
                manager.locator("#saveExportButton").click()
                page.wait_for_function("() => document.querySelector('.hero p').textContent.includes('First 200')")
                assert "2 folders" in page.locator(".hero p").inner_text()
                assert "100 songs per folder" in page.locator(".pin").get_attribute("title")
            manager.locator("#backToPlayer").click()
            page.wait_for_selector("#customDialog", state="hidden")
            assert page.locator("#results").evaluate("e => e.scrollTop") == top
            assert pages == fixture.offsets
            assert page.locator("#nowTitle").inner_text().startswith("Song 5,000")
            if self.size == "571x342":
                self.check("pinned-folders", controls, containers, True)
        with page.expect_request("**/api/player/pause"):
            page.click("#play")
        page.wait_for_function("() => document.querySelector('#play').title === 'Play'")
        assert fixture.index == 4999, "Last song failed to start"
        self.check("last-song", controls, containers)
        posts = len(fixture.posts)
        page.click(".jump-trigger")
        self.check("jump", "#songNumber #confirmJump #cancelJump", "#jumpForm", True)
        page.fill("#songNumber", "5001")
        page.keyboard.press("Enter")
        page.wait_for_selector('#songNumber[aria-invalid="true"]')
        page.keyboard.press("Escape")
        page.wait_for_selector("#jumpDialog", state="hidden")
        page.keyboard.press("Control+g")
        page.fill("#songNumber", "2,528")
        page.click("#confirmJump")
        page.wait_for_selector('.jump-arrival[data-index="2527"]:focus')
        self.check("jump-arrival", ".jump-arrival", containers, True)
        assert len(fixture.posts) == posts and not fixture.playing, "Jumping started playback"
        assert set(fixture.offsets) <= {0, 2450, 2500, 2550, 4950}, "Jump read unrelated pages"
        if self.size == "571x342":
            # The virtual list must preserve the top song as row height changes
            # between 42, 60, and 46px, with no sequential fetch of 2,500 rows.
            page.locator("#results").evaluate("list => list.scrollTop = 2527 * 42")
            page.wait_for_selector('.track[data-index="2527"]')
            for width, height, row in [(1280, 720, 60), (840, 500, 46), (571, 342, 42)]:
                page.set_viewport_size({"width": width, "height": height})
                page.wait_for_function("""row => {
                    const list = document.getElementById('results');
                    const song = list.querySelector('[data-index="2527"]');
                    if (!song || Math.abs(list.scrollTop / row - 2527) > .1) return false;
                    return Math.abs(song.getBoundingClientRect().y - list.getBoundingClientRect().y) < 15;
                }""", arg=row)
            assert set(fixture.offsets) <= {0, 2500, 2550, 4950}, str(fixture.offsets)
        if self.size in ("320x240", "571x342"):
            fixture.missing = {1212, 1233}
            page.keyboard.press("Control+g")
            page.fill("#songNumber", "1234")
            page.keyboard.press("Enter")
            page.wait_for_function("() => jumpHint.textContent.includes('unavailable')")
            assert not fixture.playing
            page.fill("#songNumber", "1235")
            page.keyboard.press("Enter")
            selected = page.locator(".jump-arrival:focus")
            selected.wait_for()
            assert selected.get_attribute("data-uri") == "spotify:track:T1234"
            assert selected.locator(".track-num").inner_text() == "1235"
            with page.expect_request("**/api/player/play"):
                page.keyboard.press("Enter")
            page.wait_for_function("() => nowTitle.textContent.startsWith('Song 1,235')")
            assert fixture.index == 1234 and fixture.playing
            assert fixture.offsets.count(1200) == 1
            fixture.missing.clear()
        if page.viewport_size["width"] <= 490:
            page.click("#showLibrary")
        self.check("library", "#findPlaylist #refreshLibrary", "#library #collections", True)
        page.click("#findPlaylist")
        page.fill("#playlistFilter", "playlist 171")
        page.click('#collections [data-source="spotify:playlist:P170"]')
        page.wait_for_selector("#results .track")
        self.check("long-label", controls, containers)
        page.keyboard.press("Control+k")
        page.fill("#search", "quiet study")
        page.press("#search", "Enter")
        page.click('#results [data-source="spotify:album:A"]')
        page.wait_for_selector("#results .track")
        self.check("album", controls + " .hero>.tool", containers, True)
        page.click(".hero > .tool")
        page.wait_for_selector("#results .collection")
        self.check("search", "#clearSearch #search #devicesButton .filters>.filter:last-child",
                   ".topbar .filters #results", True)
        if self.size in CAPTURE:
            page.click("#menuButton")
            self.privacy("settings")
            assert page.input_value("#search") == "quiet study"
            assert page.locator("#results .collection").first.is_visible()
        if self.size == "571x342":
            page.click("#menuButton")
            page.click('#menuPanel a[href="/native-export"]')
            manager.locator("#filter").fill("late night")
            page.keyboard.press("Escape")
            assert manager.locator("#filter").input_value() == ""
            page.keyboard.press("Escape")
            page.wait_for_selector("#customDialog", state="hidden")
            assert page.input_value("#search") == "quiet study"
            assert page.locator("#results .collection").first.is_visible()

    def resize(self, width, height):
        self.page.set_viewport_size({"width": width, "height": height})
        self.page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")

    def drag_to_end(self):
        list_box = self.page.locator("#results")
        bounds = list_box.bounding_box()
        width = list_box.evaluate("list => list.offsetWidth - list.clientWidth")
        assert width >= 10, "Embedded scrollbar is too narrow"
        x = bounds["x"] + bounds["width"] - width / 2
        self.page.mouse.move(x, bounds["y"] + 15)
        self.page.mouse.down()
        self.page.mouse.move(x, bounds["y"] + bounds["height"] - 1)
        self.page.mouse.up()
        # Chromium commits the last compositor scroll after pointerup.
        self.page.wait_for_function("""() => {
            const list = document.getElementById('results');
            return list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
        }""")

    def resize_at_end(self):
        # A shorter viewport can clamp scrollTop before ResizeObserver runs.
        # Stay at the end in both directions, including within a single page.
        results = self.page.locator("#results")
        for width, height in ((571, 342), (744, 444), (571, 342), (571, 300), (744, 444)):
            self.resize(width, height)
            gap = results.evaluate("e => e.scrollHeight - e.clientHeight - e.scrollTop")
            assert abs(gap) <= 1, f"Final song drifted {gap}px from the end at {width}x{height}"
            self.check(f"bottom-{width}x{height}", '.track[data-index="4999"][aria-current="true"]',
                       "#results", height == 342)
        # Close to the bottom, but outside the sticky threshold, keep the
        # currently visible song onscreen when fewer rows fit after shrinking.
        results.evaluate("e => e.scrollTop -= 10")
        self.resize(744, 444)
        self.resize(571, 342)
        assert results.evaluate("""list => {
            const song = list.querySelector('[data-index="4999"]').getBoundingClientRect();
            const rect = list.getBoundingClientRect();
            return song.bottom <= rect.bottom + 1 && song.top >= rect.top - 1;
        }"""), "The visible active row moved offscreen after shrinking"
        # Deliberately browsing away from the active track should take priority.
        results.evaluate("e => e.scrollTop = 4970 * 42")
        self.resize(571, 342)
        self.resize(744, 444)
        assert abs(results.evaluate("e => e.scrollTop") - 4970 * 46) <= 1
        self.resize(571, 342)
        assert abs(results.evaluate("e => e.scrollTop") - 4970 * 42) <= 1
        results.evaluate("e => e.scrollTop = 0")
        self.resize(571, 342)
        self.drag_to_end()
        self.page.wait_for_selector('.track[data-index="4999"]')

    def manager(self):
        page = self.page
        self.fixture.select(["spotify:liked"], 100)
        page.goto(ORIGIN + "/native-export")
        page.wait_for_selector("#exportOptions .option")
        page.wait_for_selector("#fitLimit")
        controls = "#automatic #manual #saveExportButton #spotifyAttribution header>a:last-child"
        self.check("custom", controls + " #filter #limit #selected #fitLimit #folderHelp",
                   "body main header #controls .settings #exportOptions footer", True)
        available = page.locator("#exportOptions").evaluate("e => e.clientHeight")
        if available < 38:
            self.errors.append("Custom list height " + str(available))
        posted = len(self.fixture.posts)
        assert page.locator(".option.chosen .subset").inner_text() == "First 100"
        page.click("#folderHelp")
        self.check("custom-guide", controls + " #folderHelp", "body main .settings #folderGuide", True)
        guide = page.inner_text("#folderGuide")
        assert all(term in guide for term in ["100 songs", "numbered folders", "32 pins", "5,000 songs", "81 folders"])
        page.keyboard.press("Escape")
        assert page.locator("#exportOptions").is_visible()
        for count, expected in [(101, 2), (2718, 28)]:
            page.fill("#limit", str(count))
            assert f"{expected} numbered folders" in page.inner_text("#exportStatus")
            assert f"{expected} folders" in page.locator(".option.chosen .subset").inner_text()
        assert page.inner_text("#fitLimit") == "Include all"
        page.click("#fitLimit")
        assert page.input_value("#limit") == "5000"
        assert "50 numbered folders" in page.inner_text("#exportStatus")
        self.check("custom-folders", controls + " #filter #limit #selected #folderHelp",
                   "body main #controls .settings #exportOptions footer", True)
        page.fill("#filter", "playlist 171")
        page.locator("#exportOptions .option:visible input").first.check()
        page.fill("#filter", "")
        page.click("#selected")
        assert page.locator(".option:visible").count() == 2, "Custom selection did not update"
        assert page.inner_text("#fitLimit") == "Fit 5,000"
        self.check("fit", controls + " #filter #limit #selected #fitLimit",
                   "body main header #controls .settings #exportOptions footer", True)
        page.click("#fitLimit")
        assert page.input_value("#limit") == "2500"
        assert "50 numbered folders" in page.inner_text("#exportStatus")
        page.fill("#limit", "101")
        assert "4 numbered folders" in page.inner_text("#exportStatus")
        assert len(self.fixture.posts) == posted, "Changing the limit unexpectedly saved it"
        if self.size == "571x342":
            page.click("#saveExportButton")
            page.wait_for_function("() => exportStatus.textContent.includes('Refresh Folders')")
            assert page.inner_text("#exportStatus").startswith("4 folders ready.")
            assert "then choose a folder" in page.inner_text("#exportStatus")
            assert page.inner_text("#selected") == "Selected (2)"
            self.check("custom-saved", controls + " #filter #limit #selected #folderHelp",
                       "body main #controls .settings #exportOptions footer", True)
        page.click("#automatic")
        self.check("automatic", controls, "body main #controls #recommendations footer", True)
        if self.size == "571x342":
            # A blocked / unavailable row may change the actual folder count.
            # Prefer the writer's committed figures to the Spotify estimate.
            self.fixture.select(["spotify:liked"], 101)
            self.fixture.library.update(tracks=99, folders=1, message="Music is up to date.")
            page.reload()
            page.wait_for_selector("#exportOptions .option.chosen .subset")
            assert page.locator(".option.chosen .subset").inner_text() == "99 songs"
            assert "numbered folders" not in page.inner_text("#exportStatus")
        if self.size in ("320x240", "571x342"):
            self.fixture.counts = {"spotify:liked": 4969, **{f"spotify:playlist:P{i}": 1 for i in range(31)}}
            self.fixture.select(list(self.fixture.counts), 5000)
            self.fixture.library["message"] = "Music is up to date."
            page.reload()
            page.wait_for_selector(".option.chosen")
            assert page.inner_text("#selected") == "Selected (32)"
            assert "81 folders" in page.inner_text("#exportStatus")
            page.fill("#limit", "4970")
            assert page.inner_text("#exportStatus") == "Up to 5,000 songs in 81 folders"
            self.check("custom-maximum", controls + " #filter #limit #folderHelp #selected",
                       "body main header #controls .settings #exportOptions footer", True)
            page.locator(".option:not(.chosen) input").first.click()
            assert "up to 32" in page.inner_text("#exportStatus")
            assert page.locator(".option.chosen").count() == 32

    def folder_setup(self):
        if self.size not in ("320x240", "571x342", "840x500"):
            return
        page, fixture = self.page, self.fixture
        fixture.counts = {}
        fixture.folder_linked = False
        fixture.selection = {"configured": False, "sources": [], "limit": 100}
        path = r"D:\Games & apps\Spirit City\SpiritSync\CustomAudio\Spotify"
        requests = []

        def folder(route):
            request = route.request
            requests.append((request.method, request.headers.get("origin"), request.post_data_json))
            if len(requests) == 2:
                return route.fulfill(status=409, json={"error": "Unavailable"})
            return route.fulfill(json={"folder": path})

        # Exercise clipboard fallback without touching the system clipboard.
        page.add_init_script("""
            window.copies = [];
            Object.defineProperty(navigator, 'clipboard', {value: {async writeText(value) {
                if (window.blockCopy) throw new Error('Unavailable');
                window.copies.push(value);
            }}});
            document.execCommand = () => false;
        """)
        page.route("**/api/native-library/folder", folder)
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#results .track")
        assert page.locator("#linkCustomFolder").is_hidden()
        page.click(".pin")
        page.wait_for_selector("#linkCustomFolder")
        assert not requests
        page.keyboard.press("Escape")
        self.check("link-player", ".pin.pinned #linkCustomFolder .hero>.play .track", ".hero #results", True)
        assert page.locator("#results").evaluate("e => e.clientHeight >= 39")
        page.focus("#linkCustomFolder")
        page.keyboard.press("Enter")
        page.wait_for_function("() => customFolderPath.value.length > 0")
        assert page.input_value("#customFolderPath") == path
        assert not page.evaluate("copies.length")
        details = page.inner_text("#folderDialog")
        assert all(t in details for t in ("Music → Custom → Select Custom Folder", "down arrow", "Folder box",
                                           "Select Folder", "Optional", "replaces", "files stay untouched"))
        controls = "#closeFolder #copyFolder #customFolderPath #folderDialog>p:last-child"
        self.check("link-guide", controls, "#folderDialog", True)
        page.click("#copyFolder")
        page.wait_for_function("() => folderStatus.textContent.includes('Copied')")
        assert page.evaluate("copies") == [path]
        page.evaluate("window.blockCopy = true")
        page.click("#copyFolder")
        page.wait_for_function("() => folderStatus.textContent.includes('Ctrl+C')")
        assert page.locator("#customFolderPath").evaluate(
            "e => document.activeElement === e && !e.selectionStart && e.selectionEnd === e.value.length")
        self.check("link-manual", controls + " #folderStatus", "#folderDialog", True)
        page.keyboard.press("Escape")
        page.wait_for_selector("#linkCustomFolder:focus")
        page.reload()
        page.wait_for_selector("#linkCustomFolder")
        page.click(".pin.pinned")
        frame = page.frame_locator("#customManager")
        frame.locator("#linkCustomFolder").click()
        frame.get_by_role("button", name="Retry", exact=True).click()
        frame.get_by_role("button", name="Copy folder").wait_for()
        assert frame.locator("#customFolderPath").input_value() == path
        page.keyboard.press("Escape")
        frame.locator("#folderDialog").wait_for(state="detached")
        assert page.locator("#customDialog").is_visible()
        assert requests == [("POST", ORIGIN, {})] * 3
        page.goto(ORIGIN + "/native-export")
        page.wait_for_selector("#linkCustomFolder")
        self.check("link-manager", "#linkCustomFolder #saveExportButton #fitLimit #folderHelp",
                   "main footer #exportOptions", True)
        assert page.locator("#exportOptions").evaluate("e => e.clientHeight >= 38")
        fixture.folder_linked = True
        fixture.select(["spotify:liked"], 100)
        with page.expect_response("**/api/native-library/refresh"):
            page.click("#saveExportButton")
        page.wait_for_function("() => exportStatus.textContent.includes('Refresh Folders')")
        assert page.locator("#linkCustomFolder").is_hidden()
        fixture.selection = {"configured": False, "sources": [], "limit": 100}
        fixture.library.update(customFolderLinked=False, message="Choose the Spirit Sync folder once in Music → Custom.")
        page.reload()
        page.wait_for_selector("#linkCustomFolder")
        self.check("link-automatic", "#linkCustomFolder #saveExportButton #recommendations", "main footer", True)
        fixture.library.update(state="error", message="Not available")
        page.reload()
        page.wait_for_selector("#recommendations")
        assert page.locator("#linkCustomFolder").is_hidden()
        assert len(requests) == 3, "Folder path must be requested only on demand"
        fixture.folder_linked = None
        fixture.select(["spotify:liked"], 100)
        page.unroute("**/api/native-library/folder", folder)

    def logout(self):
        if self.size not in CAPTURE:
            return
        page = self.page
        posted = len(self.fixture.posts)
        page.goto(ORIGIN + "/player")
        # Remote playback must work without exposing a bearer token to either page.
        page.wait_for_function("() => trackTitle.textContent.startsWith('Song ')")
        page.click("#logoutButton")
        page.wait_for_selector("#cancelLogout:focus")
        page.keyboard.press("Escape")
        page.wait_for_selector("#logoutDialog", state="detached")
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#results .track")
        page.click("#menuButton")
        page.click("#logOut")
        page.wait_for_selector("#cancelLogout:focus")
        text = page.inner_text("#logoutDialog")
        assert all(s in text for s in ("saved login", "Custom pins", "song titles", "artwork", "Refresh Folders"))
        self.check("logout", "#cancelLogout #confirmLogout #logoutTip", "#logoutDialog", True)
        page.click("#cancelLogout")
        page.wait_for_selector("#logoutDialog", state="detached")
        assert len(self.fixture.posts) == posted
        if self.size in ("320x240", "571x342"):
            self.fixture.hold_logout = True
            page.click("#menuButton")
            page.click("#logOut")
            with page.expect_request("**/logout"):
                page.click("#confirmLogout")
            page.keyboard.press("Escape")
            assert page.locator("#confirmLogout:disabled").is_visible()
            assert "Clearing generated files" in page.inner_text("#logoutTip")
            self.fixture.pending_logout.fulfill(status=503, json={"error": "Could not remove the saved login."})
            page.wait_for_selector('#logoutDialog [role="alert"]')
            assert self.fixture.connected
            self.check("logout-error", "#cancelLogout #confirmLogout", "#logoutDialog")
            self.fixture.hold_logout = False
            page.click("#confirmLogout")
            page.wait_for_function("() => logoutInfo.textContent.includes('files remain')")
            assert page.inner_text("#confirmLogout") == "Continue"
            self.check("logout-warning", "#logoutInfo #confirmLogout", "#logoutDialog")
            page.click("#confirmLogout")
            page.wait_for_selector("#connect")
            assert self.fixture.posts[posted:] == [("/logout", {})] * 2

    def setup(self):
        if self.size not in CAPTURE:
            return
        page = self.page
        posted = len(self.fixture.posts)
        self.fixture.connected = False
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#connect")
        assert page.locator("#clientSetup").is_hidden()
        self.check("login", "#connect #welcomePrivacy", "#welcome", True)
        login = page.inner_text("#welcome")
        assert "browser" in login and "automatically" in login and "Client ID" not in login
        self.privacy("login")
        self.fixture.configured = False
        # Only experimental playback asks for additional permissions. Check the
        # notice before sign-in, so neither SDK nor account access is needed.
        self.fixture.mode = {"320x240": "device", "571x342": "auto"}.get(self.size, "remote")
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#clientSetup")
        self.check("setup", "#openDashboard #redirectUri #copyRedirect #clientId #saveClient #welcomePrivacy",
                   "#welcome #clientSetup", True)
        page.fill("#clientId", "unfinished")
        self.privacy("setup")
        assert page.input_value("#clientId") == "unfinished"
        page.click("#saveClient")
        assert page.get_attribute("#clientId", "aria-invalid") == "true"
        assert len(self.fixture.posts) == posted, "Unconfigured client unexpectedly sent a command"
        self.check("invalid", "#clientId #saveClient #authHint", "#welcome #clientSetup")
        if self.size in ("320x240", "571x342"):
            self.fixture.fail_opener = True
            page.click("#openDashboard")
            page.wait_for_function("() => authHint.textContent.includes('developer.spotify.com/dashboard')")
            self.check("manual-dashboard", "#authHint", "#welcome #clientSetup")
            self.fixture.fail_opener = False
            page.click("#openDashboard")
            page.wait_for_function("() => authHint.textContent.includes('return here')")
            assert self.fixture.posts[posted:] == [("/api/open-dashboard", {})] * 2
            assert page.locator("#clientSetup").is_visible() and page.url == ORIGIN + "/spirit-sync"

    def sign_in(self):
        if self.size not in ("320x240", "571x342"):
            return
        page, fixture = self.page, self.fixture
        fixture.configured, fixture.mode, fixture.connected = True, "remote", False
        posted = len(fixture.posts)
        outcome, reads = None, 0

        def status(route):
            nonlocal reads
            reads += 1
            if outcome == "blocked":
                return route.fulfill(status=412, json={"code": "spotify_invite_required", "error": "Invite required"})
            if fixture.connected and not outcome:
                return route.fallback()
            return route.fulfill(json={"connected": fixture.connected, "authorizationReady": False,
                                       "signInOutcome": outcome})

        def observe(next_outcome, title, stored=False):
            nonlocal outcome
            outcome = next_outcome
            with page.expect_response("**/api/status"):
                page.clock.fast_forward(7000)
            page.get_by_role("heading", name=title, exact=True).wait_for()
            assert page.locator("#clientSetup").is_hidden() and page.locator("#search").evaluate("e => !!e.closest('[inert]')")
            controls = "#welcomeTitle #welcomeText #connect #welcomePrivacy"
            if stored:
                controls += " #disconnect"
            else:
                assert page.locator("#disconnect").is_hidden()
            self.check("sign-in-" + next_outcome, controls, "#welcome", next_outcome in ("pending", "blocked"))

        page.clock.install()
        page.route("**/api/status", status)
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#connect")
        assert len(fixture.posts) == posted
        fixture.hold_login = True
        with page.expect_request("**/api/open-login"):
            page.click("#connect")
        page.wait_for_selector("#connect:disabled")
        assert "Opening" in page.inner_text("#connect")
        page.evaluate("connect.click()")
        fixture.hold_login = False
        fixture.pending_login.fulfill(json={"ok": True})
        page.wait_for_selector("#connect:enabled")
        assert fixture.posts[posted:] == [("/api/open-login", {})]
        observe("pending", "Finish signing in")
        observe("cancelled", "Sign-in cancelled")
        observe("expired", "Sign-in expired")
        observe("permissions", "Allow Spotify access")
        observe("failed", "Couldn’t connect")
        observe("invite", "Invite needed")
        assert "another account" in page.inner_text("#connect")
        fixture.fail_opener = True
        page.click("#connect")
        page.wait_for_function("() => welcomeText.textContent.includes('/login?from=game')")
        self.check("manual-login", "#welcomeTitle #welcomeText #connect #welcomePrivacy", "#welcome")
        fixture.fail_opener = False
        observe("pending", "Finish signing in")
        fixture.connected = True
        observe("blocked", "Invite needed", stored=True)
        paused = reads
        page.clock.fast_forward(60000)
        page.click("#disconnect")
        page.wait_for_selector("#cancelLogout:focus")
        page.keyboard.press("Escape")
        page.wait_for_selector("#logoutDialog", state="detached")
        assert reads == paused, "A rejected grant kept polling"
        page.click("#connect")
        page.wait_for_selector("#connect:enabled")
        # The old 412 can still arrive before the browser reaches /login.
        with page.expect_response("**/api/status"):
            page.clock.fast_forward(1800)
        page.get_by_role("heading", name="Finish signing in").wait_for()
        fixture.connected = False
        observe("pending", "Finish signing in", stored=True)
        fixture.connected = True
        outcome = None
        page.clock.fast_forward(2000)
        page.wait_for_selector("#welcome", state="hidden")
        page.wait_for_selector("#results .track")
        assert fixture.posts[posted:] == [("/api/open-login", {})] * 3, "Sign-in must never start playback"
        page.route("**/api/music/home?*", lambda route: route.fulfill(status=403, json={"error": "Playlist unavailable"}))
        page.reload()
        page.wait_for_selector("#results .track")
        if self.size == "320x240":
            page.click("#showLibrary")
        page.get_by_role("button", name="Retry playlists").wait_for()
        assert page.locator("#welcome").is_hidden(), "An ordinary playlist 403 must not block the account"
        # A catalog request can also be the first to detect a revoked invite.
        page.route("**/api/music/home?*", lambda route: route.fulfill(
            status=412, json={"code": "spotify_invite_required", "error": "Invite required"}))
        page.reload()
        page.wait_for_selector("#disconnect")
        page.clock.fast_forward(30000)
        assert page.inner_text("#welcomeTitle") == "Invite needed"


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    report = {}
    with sync_playwright() as playwright:
        # Let scrollbars occupy their usual space, as they do in the embedded game.
        browser = playwright.chromium.launch(headless=True, args=["--disable-background-networking"],
                                             ignore_default_args=["--hide-scrollbars"])
        for size in sys.argv[1:] or SIZES:
            width, height = map(int, size.split("x"))
            context = browser.new_context(viewport={"width": width, "height": height},
                                          service_workers="block", offline=True,
                                          locale="en-US", reduced_motion="reduce")
            fixture = Fixture()
            context.route("**/*", fixture.route)
            page = context.new_page()
            page.set_default_timeout(3500)
            page.on("pageerror", lambda error: fixture.errors.append(str(error)))
            layout = Layout(page, fixture, size)
            for action in (layout.player, layout.manager, layout.folder_setup, layout.logout, layout.setup, layout.sign_in):
                try:
                    action()
                except Exception as error:
                    frames = traceback.extract_tb(error.__traceback__)
                    frame = next((f for f in reversed(frames) if Path(f.filename).resolve() == Path(__file__).resolve()), frames[-1])
                    detail = str(error) or frame.line
                    fixture.errors.append(f"{action.__name__} line {frame.lineno}: {detail}")
                    page.screenshot(path=OUTPUT / f"{size}-{action.__name__}-error.png")
            report[size] = {"errors": fixture.errors, "rectangles": layout.measurements}
            print(size, "PASS" if not fixture.errors else " | ".join(fixture.errors), flush=True)
            context.close()
        browser.close()
    output = "layout-sample.json" if sys.argv[1:] else "layout.json"
    (OUTPUT / output).write_text(json.dumps(report, indent=2), encoding="utf-8")
    return int(any(row["errors"] for row in report.values()))


if __name__ == "__main__":
    raise SystemExit(main())
