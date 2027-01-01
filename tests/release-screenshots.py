"""Capture docs/images from the actual player, with local, fictional content.

Run python tests/release-screenshots.py with Playwright Chromium installed.
An optional directory argument redirects the player PNGs for review.
The in-game JPEGs are captured separately inside Spirit City.
"""
import runpy
import sys
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


layout = runpy.run_path(str(Path(__file__).with_name("ui-layout.py")))
ORIGIN = layout["ORIGIN"]
OUTPUT = Path(sys.argv[1]) if len(sys.argv) > 1 else layout["ROOT"] / "docs" / "images"
PLAYLISTS = [
    ("Harbor at Dusk", "Juniper Club", 82),
    ("Sunday Sketches", "Mina Lark", 43),
    ("Pine Trail", "Soft Atlas", 115),
    ("Kitchen Radio", "Sol & Fern", 68),
    ("Stargazing", "Mina Lark", 246),
    ("City Windows", "Juniper Club", 34),
]
SONGS = [
    ("Clouds over Pier Six", "Soft Atlas", 198),
    ("Sandstone Steps", "Celia Maren", 162),
    ("Last Ferry Home", "North Quay Trio", 234),
    ("A Table by the Bay", "Ina Vale", 183),
    ("Balcony Lanterns", "Sol & Fern", 221),
    ("Blue Hour Postcard", "Linen Sky", 154),
    ("Salt and Copper", "Orla Bays", 206),
    ("Apricot Sky", "Celia Maren", 162),
    ("Warm Static", "Niko Cole", 218),
    ("Maple Shade", "Ina Vale", 191),
    ("The Long Way Back", "North Quay Trio", 253),
    ("Rooftop Waltz", "Sol & Fern", 187),
    ("Stillwater", "Linen Sky", 226),
    ("Quiet Elevation", "Soft Atlas", 159),
]


def cover(index):
    """Small original vector covers. Nothing is fetched from a music service."""
    palettes = [
        ("46457f", "ff8c78", "ffd598"), ("ffc477", "ffa871", "ef635b"),
        ("3195a0", "b9dba4", "ffecc2"), ("f8d8ad", "f4b974", "fea861"),
        ("281e61", "6665cb", "d09deb"), ("932a6f", "f46c8c", "ffae74"),
        ("2f699d", "77b8cf", "ffc394"), ("f17851", "ffc685", "ffdfab"),
        ("241b54", "be507c", "ff9c65"), ("2b897d", "8eb771", "e3dd79"),
        ("38356a", "a392c3", "ed9cad"), ("98ded2", "37bbbe", "2988a0"),
        ("822644", "f77b54", "ffd268"),
    ]
    top, mid, low = palettes[index]
    scene = f"""<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 128 128">
      <defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#{top}"/>
      <stop offset=".56" stop-color="#{mid}"/><stop offset="1" stop-color="#{low}"/></linearGradient></defs>
      <rect width="128" height="128" fill="url(#sky)"/>"""
    if index == 0:
        scene += """
          <circle cx="50" cy="64" r="33" fill="#ffbc83" opacity=".35"/>
          <circle cx="50" cy="64" r="26" fill="#ffe4a0"/>
          <path fill="#9a5077" d="M0 48L15 61L34 65 60 80 89 64 128 56V89H0Z"/>
          <path fill="#543869" d="M0 54L16 67 47 80H128V128H0Z"/>
          <path fill="#7d6496" d="M0 81H128V128H0Z"/>
          <path fill="#f9ae8c" d="M18 82H74L50 84 73 86 35 88 59 90 18 91 48 92 27 95 54 97 5 97 32 100H0V94L15 92H0V89L39 85 0 84Z"/>
          <path fill="#252a52" d="M128 60L106 65 91 75 58 82H128ZM0 107L12 111 48 103 91 106 128 90V128H0Z"/>
          <path fill="#191e39" d="M0 107L25 118 62 112 88 97 128 89V128H0Z"/>
          <path fill="#201e3a" d="M72 93H103L97 99H78ZM85 60V92H87V60Z"/>
          <path fill="#fff1d4" d="M83 65L83 90H68ZM89 70L89 90H99Z"/>
          <path fill="none" stroke="#362f52" stroke-width="1.8" d="M75 30L81 32 87 27M89 37L94 39 101 35"/>
          <path fill="#ffe6b3" opacity=".85" d="M0 38H32L8 36H0ZM0 42H18L0 41ZM83 48H128V45Z"/>"""
    elif index == 1:
        for i in range(12):
            scene += f'<ellipse cx="64" cy="30" rx="10" ry="26" fill="#{"9e3046" if i % 2 else "ffe4a8"}" transform="rotate({i * 30} 64 64)"/>'
        scene += '<circle cx="64" cy="64" r="20" fill="#9e3046"/><circle cx="64" cy="64" r="10" fill="#ffe4a8"/>'
    elif index in (2, 4):
        far, near, front = ("569e8a", "226365", "113441") if index == 2 else ("7259a5", "473779", "231d47")
        scene += f"""
          <circle cx="80" cy="46" r="23" fill="#ffe3a0"/>
          <path fill="#{far}" d="M0 42L39 65 59 51 108 77 128 64V128H0Z"/>
          <path fill="#{near}" d="M0 50L59 89 128 49V128H0Z"/>
          <path fill="#{front}" d="M0 78Q86 92 128 109V128H0ZM53 103L128 71V128H54Z"/>"""
        for x, y in ((13, 38), (28, 61), (107, 59), (124, 29)):
            scene += f'<path fill="#{front}" transform="translate({x} {y})" d="M0 0L-10 24H-5L-17 44H-9L-20 66H20L10 44H16L6 24H10Z"/>'
        if index == 4:
            for x, y in ((36, 38), (53, 17), (20, 14), (111, 20), (107, 49)):
                scene += f'<path transform="translate({x} {y})" d="M0 -7L2 -1 6 0 2 1 0 7 -2 1 -6 0 -2 -1Z" fill="#fcf5ef"/>'
    elif index == 3:
        scene += """<path d="M0 93L128 72V128H0Z" fill="#ef764b"/>
          <path d="M97 46L42 13" stroke="#25294c" stroke-width="5"/>
          <rect x="14" y="41" width="100" height="65" rx="10" fill="#223758"/>
          <rect x="20" y="47" width="88" height="53" rx="6" fill="#eb663c"/>
          <circle cx="46" cy="73" r="20" fill="#ffdfa5"/><circle cx="46" cy="73" r="12" fill="#263655"/>
          <rect x="73" y="56" width="28" height="10" fill="#fbdfa5"/>
          <path d="M73 78H101M73 88H101" stroke="#253550" stroke-width="4"/>"""
    elif index == 5:
        scene += '<circle cx="67" cy="49" r="29" fill="#ffd498"/>'
        for i, y in enumerate((44, 62, 83, 52, 34)):
            scene += f'<rect x="{26*i}" y="{y}" width="27" height="110" fill="#{("232445", "453156")[i%2]}"/>'
            for j in range(6):
                if (3*j + i) % 5:
                    scene += f'<rect x="{26*i + 5 + 9*(j%2)}" y="{y+9+12*(j//2)}" width="5" height="7" fill="#ffe197"/>'
        scene += '<path fill="#171e38" d="M0 74L34 95 75 108 128 88V128H0Z"/>'
    elif index == 7:
        scene += """<path d="M0 16L90 32V128H0Z" fill="#faad58"/>
          <path d="M20 128V66A23 23 0 0 1 66 66V128Z" fill="#9f3149"/>
          <path d="M36 128V69A17 17 0 0 1 66 58V128Z" fill="#4e2448"/>
          <path fill="#af4944" d="M0 91H44V74H83V55H128V128H0Z"/>
          <path fill="#ffe1a4" d="M0 91H44V99H0ZM44 74H83V82H44ZM83 55H128V63H83Z"/>"""
    elif index == 8:
        scene += """<circle cx="87" cy="54" r="29" fill="#ffce84"/>
          <path d="M0 72L22 65 66 80 113 68 128 70V128H0Z" fill="#302652"/>
          <path d="M0 82H128V128H0Z" fill="#6a4678"/>
          <path d="M69 85H113L95 87 105 89 72 92 101 94 80 96 109 100H71L93 96 55 92 87 90Z" fill="#ffc18f"/>
          <path fill="#1d2142" d="M14 76H25V56H33V41H40V56H60V65H78V76H91L77 88H20Z"/>
          <path d="M30 63H54M30 70H72" stroke="#ffe5ad" stroke-width="4" stroke-dasharray="5 3"/>
          <path d="M0 97L33 102 54 100 87 113 128 102V128H0Z" fill="#27214e"/>"""
    elif index == 9:
        for i in range(9):
            x, y = (31 if i % 2 else 90), 7 + i*15
            scene += f'<ellipse cx="{x}" cy="{y}" rx="32" ry="11" transform="rotate({-34 if i%2 else 34} {x} {y})" fill="#{("125455","ffd581","c3dc74")[i%3]}"/>'
    elif index == 10:
        scene += """<path d="M0 0Q64 68 128 15M0 91H128M20 94V128M52 94V128M84 94V128M116 94V128"
          stroke="#322541" stroke-width="6" fill="none"/>"""
        for x, y in [(18, 39), (61, 61), (106, 54)]:
            scene += f'<circle cx="{x}" cy="{y}" r="24" fill="#ffbc73" opacity=".25"/>'
            scene += f'<ellipse cx="{x}" cy="{y}" rx="13" ry="19" fill="#ffc475"/>'
            scene += f'<path d="M{x} {y-26}v9" stroke="#322541" stroke-width="8"/>'
    elif index == 11:
        scene += '<circle cx="34" cy="36" r="22" fill="#ffdb7d"/>'
        for y, fill in [(68, "385d9a"), (86, "a1e0cb"), (104, "173c6b")]:
            scene += f'<path d="M0 {y}q23 -20 61 0t67 -13V128H0Z" fill="#{fill}"/>'
    elif index == 12:
        for radius, fill in [(48, "732347"), (38, "ee6e53"), (28, "ffcc79"), (18, "471f48")]:
            scene += f'<circle cx="64" cy="64" r="{radius}" fill="#{fill}"/>'
        scene += '<path d="M0 103L86 50V68L0 121Z" fill="#ffdfa5"/>'
    else:
        scene += """<circle cx="42" cy="52" r="29" fill="#ffe6a8"/>
          <path fill="#fff4e7" d="M8 62Q25 56 29 61Q56 25 78 60Q99 58 109 66H0ZM67 31Q91 28 93 32Q107 11 125 29H128V36H57Z"/>
          <path fill="#376d98" d="M0 71Q30 65 70 87L128 65V128H0Z"/>
          <path fill="#1d3b64" d="M0 79Q44 104 73 95L128 82V128H0Z"/>"""
    return scene + "</svg>"


def playlist(i):
    name, owner, count = PLAYLISTS[i]
    return dict(name=name, owner=owner, trackCount=count, kind="playlist", source=f"spotify:playlist:P{i}",
                image=f"https://covers.invalid/{i}.svg")


def song(i, liked=False):
    key = i + 7 if liked else i
    title, artist, duration = SONGS[key % len(SONGS)]
    cover_id = (7, 12, 9, 8, 10, 11, 6)[i % 7] if liked else 6 + i % 7
    return dict(title=title, artist=artist, durationMs=duration * 1000, contextPosition=i, uri=f"spotify:track:T{key}",
                image=f"https://covers.invalid/{cover_id}.svg")


class ReleaseFixture(layout["Fixture"]):
    def __init__(self):
        super().__init__()
        self.playing, self.index, self.selected = True, 2, "pc"
        self.speakers = [dict(type="Speaker", name="Living Room", id="speaker", is_active=False)]
        self.playlists = [playlist(i) for i in range(len(PLAYLISTS))]
        self.liked = dict(name="Liked Songs", source="spotify:liked", trackCount=1276, kind="liked")
        self.counts = {p["source"]: p["trackCount"] for p in [self.liked, *self.playlists]}
        self.select(["spotify:liked", "spotify:playlist:P2"], 100)

    def route(self, route):
        url = urlsplit(route.request.url)
        if url.hostname == "covers.invalid":
            return route.fulfill(content_type="image/svg+xml", body=cover(int(Path(url.path).stem)))
        return super().route(route)

    def api(self, path, query, body):
        if path == "/api/music/home":
            return dict(collections=self.playlists, total=len(self.playlists), next=None)
        if path == "/api/music/tracks":
            source = query["source"][0]
            total = self.counts[source]
            offset = int(query.get("offset", ["0"])[0])
            end = min(total, offset + 50)
            return dict(tracks=[song(i, source == "spotify:liked") for i in range(offset, end)],
                        total=total, next=end if end < total else None)
        if path == "/api/native-export":
            return dict(selection=self.selection, options=[self.liked, *self.playlists], library=self.library, next=None)
        reply = super().api(path, query, body)
        if path == "/api/player/devices":
            reply["devices"][0].update(name="Studio PC")
            reply["devices"][1].update(name="Mobile")
        if path == "/api/status" and self.connected:
            state = reply["playback"]
            state["device"].update(name="Studio PC")
            track = song(self.index)
            state.update(context=dict(uri=playlist(0)["source"]), item=dict(
                name=track["title"], artists=[dict(name=track["artist"])], uri=track["uri"],
                duration_ms=track["durationMs"], album=dict(images=[dict(url=track["image"])])))
        return reply


def main():
    fixture = ReleaseFixture()
    with sync_playwright() as pw:
        # A single software raster worker keeps antialiasing stable across runs.
        browser = pw.chromium.launch(headless=True,
                                     args=["--disable-background-networking", "--disable-gpu", "--num-raster-threads=1"],
                                     ignore_default_args=["--hide-scrollbars"])
        context = browser.new_context(offline=True, service_workers="block", locale="en-US",
                                      reduced_motion="reduce", device_scale_factor=1.5,
                                      viewport=dict(width=1024, height=654))
        context.route("**/*", fixture.route)
        page = context.new_page()
        page.on("pageerror", lambda error: fixture.errors.append(str(error)))
        page.set_default_timeout(5000)
        page.clock.install(time=1700000000)
        page.clock.pause_at(1700000005)
        captures = {}

        def capture(name):
            page.mouse.move(1, 1)
            for frame in page.frames:
                frame.evaluate("document.fonts.ready")
                frame.wait_for_function("""() => Array.from(document.images).every(img => {
                    const r = img.getBoundingClientRect();
                    return !r.width || r.top >= innerHeight || (img.complete && img.naturalWidth > 0);
                })""")
            captures[name] = page.screenshot(animations="disabled", caret="hide")

        page.goto(ORIGIN + "/spirit-sync")
        page.click('[data-source="spotify:playlist:P0"]')
        expect(page.locator('.track[aria-current="true"] strong')).to_have_text(SONGS[2][0])
        expect(page.locator("#deviceName")).to_have_text("Studio PC")
        capture("library")

        page.set_viewport_size(dict(width=840, height=524))
        page.click('[data-source="spotify:liked"]')
        page.click("#devicesButton")
        expect(page.locator("#deviceOptions button")).to_have_count(4)
        capture("devices")

        page.click("#closeDevices")
        page.set_viewport_size(dict(width=680, height=520))
        page.click(".pin.pinned")
        frame = page.frame_locator("#customManager")
        frame.locator("#limit").fill("200")
        frame.locator('input[value="spotify:playlist:P0"]').check()
        expect(frame.locator("#selected")).to_have_text("Selected (3)")
        frame.locator("h1").click()
        capture("custom")

        fixture.connected = False
        page.set_viewport_size(dict(width=670, height=404))
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#connect")
        expect(page.locator("#clientSetup")).to_be_hidden()
        capture("sign-in")

        fixture.configured = False
        page.set_viewport_size(dict(width=660, height=474))
        page.goto(ORIGIN + "/spirit-sync")
        page.wait_for_selector("#clientSetup")
        capture("setup")
        context.close()
        browser.close()
        assert not fixture.errors, fixture.errors
        assert not fixture.posts, fixture.posts
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for name, png in captures.items():
        (OUTPUT / (name + ".png")).write_bytes(png)
        print(f"{name} ({len(png) // 1024} KiB)")


if __name__ == "__main__":
    main()
