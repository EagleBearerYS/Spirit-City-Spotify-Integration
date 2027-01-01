import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Catalog, playBody } from "../public/catalog.js";
import { CustomPins } from "../public/custom-pins.js";
import { ClientSetup } from "../public/client-setup.js";
import { DevicePicker } from "../public/device-picker.js";
import { api, collectionArtwork, deviceChoice } from "../public/music-ui.js";
import { Transport } from "../public/transport.js";
import { TrackWindow } from "../public/track-window.js";
import { VolumeControl } from "../public/volume.js";
import { linkToSpotify, spotifyHref } from "../public/spotify-links.js";

const track = index => ({
  title: "Song " + index,
  artist: "Artist",
  uri: "spotify:track:T" + index,
  durationMs: 180000,
});

test("embedded player grid can shrink below the toolbar's intrinsic width", () => {
  // A single auto-sized body column formerly pushed every row past CEF's
  // 571px edge when search, attribution and a device label were all visible.
  const css = readFileSync(new URL("../public/music.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
  const styles = selector => rules
    .filter(([, list]) => list.split(",").some(item => item.trim() === selector))
    .map(([, , declarations]) => declarations.replace(/\s+/g, " ")).join(";");
  for (const selector of ["body", "#library", "#browser"]) {
    assert.match(styles(selector), /grid-template-columns: minmax\(0, 1fr\)/, selector);
  }
  for (const selector of [".topbar", ".workspace", ".now-playing", ".scroller"]) {
    assert.match(styles(selector), /min-width: 0;/, selector);
    assert.match(styles(selector), /min-height: 0;/, selector);
  }
  for (const selector of ["#searchForm", "#search", ".timeline #seek"]) {
    assert.match(styles(selector), /flex: 1 1 0;/, selector);
  }
});

test("song selection preserves album and playlist context, including duplicate offsets", () => {
  for (const source of ["spotify:album:A", "spotify:playlist:P"]) {
    const tracks = [track(0), track(1), { ...track(0), contextPosition: 5 }];
    assert.deepEqual(playBody({ source, tracks }, 1), {
      contextUri: source, offsetUri: track(1).uri, positionMs: 0,
    });
    assert.deepEqual(playBody({ source, tracks }, 2), {
      contextUri: source, offsetPosition: 5, positionMs: 0,
    });
  }
});

test("Liked Songs and search start at the requested song and include an ordered queue", () => {
  const tracks = Array.from({ length: 150 }, (_, i) => track(i));
  for (const source of ["spotify:liked", undefined]) {
    const result = playBody({ source, tracks }, 13);
    assert.deepEqual(result.uris, tracks.slice(13, 113).map(item => item.uri));
    const end = playBody({ source, tracks }, 149);
    assert.deepEqual(end.uris.slice(0, 2), [track(149).uri, track(0).uri]);
  }
});

test("a missing or restricted selected device stays offline until the user chooses another", () => {
  const remote = { spotifyPlaybackMode: "remote", spotifyDeviceName: "Spirit Sync" };
  const sdk = { id: "sdk", type: "Computer", name: "Spirit Sync", is_active: true };
  const phone = { id: "phone", type: "Smartphone", is_active: true };
  const pc = { id: "pc", type: "Computer", name: "PC" };
  const devices = [sdk, phone, pc];
  assert.equal(deviceChoice(devices, "", remote).target, phone);
  assert.equal(deviceChoice([pc, { ...phone, is_active: false }], "", remote).target, pc);
  const local = { ...pc, id: "local", is_local: true };
  assert.equal(deviceChoice([pc, local], "", remote).target, local);
  assert.equal(deviceChoice([{ id: "tv", type: "TV" }], "", remote).target, undefined);
  assert.equal(deviceChoice(devices, "", { ...remote, spotifyPlaybackMode: "auto" }).target, sdk);
  assert.equal(deviceChoice(devices, "phone", remote).target, phone);
  assert.deepEqual(deviceChoice([pc], "phone", remote), { offline: true, target: undefined });
  assert.equal(deviceChoice([pc, { ...phone, is_restricted: true }], "phone", remote).offline, true);
});

test("API errors distinguish login, offline devices and quota delays", async t => {
  const replies = [
    Response.json({ error: "reauthorization_required" }, { status: 403 }),
    Response.json({ error: "Choose a device." }, { status: 409 }),
    Response.json({}, { status: 429, headers: { "Retry-After": "16" } }),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  await assert.rejects(api("/api/status"), { loginRequired: true });
  await assert.rejects(api("/api/player/play", { body: {} }), { status: 409, message: "Choose a device." });
  await assert.rejects(api("/api/status"), { retryAfter: 16 });
});

// Stub only the rendering surface used below. Never instantiate a browser,
// contact the bridge, read credentials or start a real Spotify player.
function transportFixture(t, fetch) {
  const nodes = new Map();
  const element = tagName => ({
    tagName, children: [], dataset: {},
    get firstElementChild() { return this.children[0]; },
    classList: { tokens: new Set(), add(token) { this.tokens.add(token); },
      contains(token) { return this.tokens.has(token); }, toggle() {} },
    style: { setProperty() {} },
    append(...items) { this.children.push(...items); },
    contains(node) { return this.children.includes(node); },
    replaceChildren(...items) { this.children = items; },
    addEventListener(name, action) { this["on" + name] = action; },
    setAttribute(name, value) { this[name] = value; },
    focus() { document.activeElement = this; },
    select() { this.selected = true; },
    replaceWith() {}, remove() {}, removeAttribute() {},
    querySelector(selector) {
      const index = /^\[data-index="(\d+)"\]$/.exec(selector)?.[1];
      return index === undefined ? element(selector) : this.children.find(row => row.dataset.index === index);
    },
    querySelectorAll() { return []; },
  });
  const lookup = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  globalThis.document = {
    getElementById: lookup, createElement: element, createElementNS: element,
    body: element("body"), addEventListener() {},
  };
  globalThis.window = { setInterval() {} };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });
  t.mock.method(globalThis, "fetch", fetch);
  const errors = [], schedule = [];
  const player = new Transport(() => {}, () => {}, error => errors.push(error));
  player.schedule = delay => schedule.push(delay);
  return { player, errors, schedule, lookup };
}

const phone = { id: "phone", type: "Smartphone", is_active: true, name: "Phone" };
const desktop = { id: "pc", type: "Computer", is_local: true, name: "Desktop" };

function pickerFixture(t, fetch) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { player, lookup, errors } = transportFixture(t, fetch);
  const picker = new DevicePicker(player, () => {}, error => errors.push(error));
  player.playing = true;
  picker.devices = [phone];
  picker.lastCheck = Date.now();
  picker.draw();
  return { picker, lookup, errors };
}

test("a disappearing phone never puts a speaker under the pointer while the picker is open", async t => {
  const left = { id: "speaker1", type: "Speaker", name: "Left" };
  const right = { id: "speaker2", type: "Speaker", name: "Right" };
  const updates = [[right, left, desktop], [left, phone, desktop, right], [right, desktop]];
  const { picker, lookup } = pickerFixture(t, async path => {
    assert.equal(path, "/api/player/devices?refresh=1");
    return Response.json({ devices: updates.shift(), selectedId: "phone" });
  });
  picker.devices = [left, phone, right, desktop];
  const rows = () => lookup("deviceOptions").children;
  const ids = () => rows().map(row => row.dataset.deviceId);
  picker.panelChanged(true, false);
  try {
    const order = ["", "pc", "phone", "speaker1", "speaker2"];
    assert.deepEqual(ids(), order);
    const old = rows()[2];
    old.focus();
    await picker.refresh(true);
    assert.deepEqual(ids(), order);
    assert.equal(rows()[2].disabled, true);
    assert.match(rows()[2].title, /Offline/);
    assert.equal(picker.choice().offline, true);
    assert.equal(document.activeElement, lookup("closeDevices"));
    await old.onclick();
    await rows()[2].onclick();
    assert.equal(picker.switching, undefined);
    await picker.refresh(true);
    assert.deepEqual(ids(), order);
    assert.equal(rows()[2].disabled, false);
    assert.equal(picker.choice().offline, false);
    await picker.refresh(true);
    assert.equal(rows()[2].disabled, true);
    picker.panelChanged(false);
    picker.panelChanged(true, false);
    assert.deepEqual(ids(), ["", "pc", "speaker2"]);
  } finally {
    picker.panelChanged(false);
  }
});

test("opening Desktop waits for a local receiver without transferring or restarting the phone", async t => {
  const requests = [];
  const { picker, lookup, errors } = pickerFixture(t, async (path, options) => {
    requests.push([path, options.body && JSON.parse(options.body)]);
    if (path === "/api/open-spotify") return Response.json({ ok: true });
    return Response.json({ devices: requests.length >= 3 ? [phone, desktop] : [phone] });
  });
  const action = lookup("openDesktop");
  assert.equal(action.hidden, false);
  await Promise.all([action.onclick(), action.onclick()]);
  assert.equal(action.disabled, true);
  assert.deepEqual(requests, [["/api/open-spotify", { uri: "spotify:liked" }]]);
  t.mock.timers.tick(1500);
  await nextTurn();
  assert.equal(action.hidden, false);
  t.mock.timers.tick(2500);
  await nextTurn();
  assert.equal(action.hidden, true);
  assert.equal(picker.choice().target.id, phone.id);
  assert.equal(lookup("deviceName").textContent, "Phone");
  t.mock.timers.tick(30000);
  assert.deepEqual(requests.slice(1).map(([path]) => path), Array(2).fill("/api/player/devices?refresh=1"));
  assert.deepEqual(errors, []);
  picker.observe(null);
  assert.equal(lookup("deviceName").textContent, "Desktop", "idle Automatic stops displaying a stale active phone");
});

test("closing the picker or a refused desktop launch cannot leave discovery running", async t => {
  const requests = [];
  let complete;
  const { picker, lookup } = pickerFixture(t, async path => {
    requests.push(path);
    if (requests.length === 1) return new Promise(resolve => { complete = resolve; });
    return Response.json({ error: "Desktop is unavailable." }, { status: 409 });
  });
  const opening = picker.openDesktop();
  picker.panelChanged(false);
  complete(Response.json({ ok: true }));
  await opening;
  t.mock.timers.tick(30000);
  assert.equal(requests.length, 1);
  await picker.openDesktop();
  assert.equal(lookup("openDesktop").disabled, false);
  assert.match(lookup("deviceHelp").textContent, /unavailable/);
  t.mock.timers.tick(30000);
  assert.deepEqual(requests, ["/api/open-spotify", "/api/open-spotify"]);
});

test("desktop discovery stops after three short reads and respects a Connect cooldown", async t => {
  let reads = 0, limited = false;
  const { picker, lookup } = pickerFixture(t, async path => {
    if (path === "/api/open-spotify") return Response.json({ok:true});
    reads++;
    if (limited) return Response.json({}, {status:429, headers:{"retry-after":"50"}});
    return Response.json({devices:[phone, {...desktop, is_restricted:true}]});
  });
  await picker.openDesktop();
  for (const delay of [1500, 2500, 5000, 20000]) {
    t.mock.timers.tick(delay);
    await nextTurn();
  }
  assert.equal(reads, 3);
  assert.equal(lookup("openDesktop").hidden, false);
  assert.equal(lookup("openDesktop").disabled, false);
  assert.match(lookup("deviceHelp").textContent, /sign in/);
  limited = true;
  await picker.openDesktop();
  t.mock.timers.tick(1500);
  await nextTurn();
  t.mock.timers.tick(20000);
  assert.equal(reads, 4);
  assert.match(lookup("deviceHelp").textContent, /50 seconds/);
});

test("a row click sends one immediate command and a later click cancels the old request", async t => {
  const sent = [];
  const { player, lookup, errors } = transportFixture(t, async (path, options) => {
    sent.push({ path, options });
    return Response.json({ ok: true });
  });
  assert.equal(sent.length, 0);
  player.play(track(0), { uris: [track(0).uri] });
  assert.equal(sent.length, 1);
  assert.equal(lookup("nowTitle").textContent, "Song 0");
  player.play(track(1), { uris: [track(1).uri] });
  assert.equal(sent[0].options.signal.aborted, true);
  assert.equal(lookup("nowTitle").textContent, "Song 1");
  player.toggle();
  assert.equal(lookup("play").title, "Play");
  await nextTurn();
  assert.deepEqual(sent.map(item => item.path), ["/api/player/play", "/api/player/play", "/api/player/pause"]);
  for (const { options } of sent) {
    assert.equal(options.method, "POST");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.referrerPolicy, "same-origin");
    assert.equal(options.headers["X-Spirit-Sync-Source"], "ingame");
  }
  assert.deepEqual(errors, []);
});

test("seeking commits once on CEF pointer release and discards a drag if the song changes", async t => {
  const sent = [];
  const { player, lookup } = transportFixture(t, async (path, options) => {
    sent.push([path, JSON.parse(options.body)]);
    return Response.json({ ok: true });
  });
  player.setTrack(track(0));
  player.setPosition(12000);
  const seek = lookup("seek");
  seek.value = "65000";
  seek.oninput();
  assert.equal(lookup("elapsed").textContent, "1:05");
  assert.equal(sent.length, 0);
  seek.onpointerup();
  assert.equal(sent.length, 1);
  seek.onchange();
  seek.value = "82000";
  seek.oninput();
  seek.onpointercancel();
  assert.equal(lookup("elapsed").textContent, "1:05");
  seek.value = "48000";
  seek.oninput();
  player.setTrack(track(1));
  player.setPosition(1000);
  seek.onpointerup();
  await nextTurn();
  assert.equal(lookup("elapsed").textContent, "0:01");
  assert.deepEqual(sent, [["/api/player/seek", { positionMs: 65000 }]]);
});

test("an old status response cannot undo a newer selection or stop polling", async t => {
  let resolve;
  const delayed = new Promise(done => { resolve = done; });
  const { player, lookup, errors, schedule } = transportFixture(t, async path =>
    path === "/api/status" ? delayed : Response.json({ ok: true }));
  const poll = player.refresh();
  player.play(track(3), { uris: [track(3).uri] });
  await nextTurn();
  schedule.length = 0;
  await player.refresh();
  assert.ok(schedule.length > 0, "a poll racing an old request must be rescheduled");
  resolve(Response.json({ connected: true, playback: null }));
  await poll;
  assert.equal(lookup("nowTitle").textContent, "Song 3");
  assert.equal(player.playing, true);
  assert.deepEqual(errors, []);
});

test("automatic Liked Songs stays pinnable and explicit playlist pins link to the manager", async t => {
  const { errors } = transportFixture(t, async path => {
    assert.equal(path, "/api/native-export/selection");
    return Response.json({ configured: false, sources: ["auto", "spotify:liked"] });
  });
  const pins = new CustomPins(error => errors.push(error));
  const liked = pins.control({ source: "spotify:liked", name: "Liked Songs" });
  await pins.refresh();
  assert.equal(liked.firstElementChild["aria-label"], "Pin to Custom");
  const playlist = pins.control({ source: "spotify:playlist:Outside", name: "Search result" });
  t.mock.method(globalThis, "fetch", async () => Response.json({
    configured: true, sources: ["spotify:playlist:Outside"],
  }));
  await pins.refresh();
  assert.equal(playlist.firstElementChild.tagName, "a");
  assert.equal(playlist.firstElementChild.href, "/native-export");
  assert.deepEqual(errors, []);
});

test("pins are usable during startup and show folder help as soon as the writer finishes", async t => {
  const source = "spotify:liked";
  let reads = 0;
  transportFixture(t, async path => {
    if (path.endsWith("/selection")) {
      return Response.json({ configured: true, sources: [source], customFolderPending: true });
    }
    assert.equal(path, "/api/native-library");
    return Response.json(++reads === 1 ? { state: "updating" } :
      { state: "ready", customFolderLinked: false, tracks: 4 });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pins = new CustomPins(assert.fail);
  const host = pins.control({ source, name: "Liked Songs" });
  await pins.refresh();
  assert.equal(host.firstElementChild.href, "/native-export");
  assert.equal(host.children.length, 1);
  for (const ms of [350, 500, 5000]) {
    t.mock.timers.tick(ms);
    await nextTurn();
  }
  assert.equal(reads, 2);
  assert.equal(host.children[1].id, "linkCustomFolder");
  assert.ok(!host.firstElementChild.title);
  assert.match(host.firstElementChild["aria-label"], /Manage Music/);
  pins.folderLinked();
  assert.equal(host.children.length, 1);
  const action = host.firstElementChild;
  assert.match(action.title, /Manage Music/);
  pins.folderLinked();
  assert.equal(host.firstElementChild, action);
});

test("Custom reports a cap only on a pinned list larger than its per-list limit", async t => {
  const large = { source: "spotify:liked", name: "Liked Songs", total: 5000 };
  const { errors } = transportFixture(t, async path => {
    const selection = { configured: true, sources: [large.source], limit: 100 };
    return Response.json(path.endsWith("/pin") ? { selection, library: {} } : selection);
  });
  const pins = new CustomPins(error => errors.push(error), () => {});
  let detail;
  const control = item => pins.control(item, value => { detail = value; });
  const host = control(large);
  assert.equal(detail, "");
  await host.firstElementChild.onclick();
  assert.equal(detail, "First 100 in Custom");
  assert.match(host.firstElementChild["aria-label"], /First 100 in Custom/);
  await pins.refresh();
  assert.equal(detail, "First 100 in Custom");
  for (const total of [100, 0, null, undefined]) {
    control({ ...large, total });
    assert.equal(detail, "");
  }
  control({ ...large, source: "spotify:album:A" });
  assert.equal(detail, "");
  assert.deepEqual(errors, []);
});

test("one album pin leaves playback immediate and ignores a stale selection response", async t => {
  const paths = [], messages = [];
  let finishRead, finishPin;
  const read = new Promise(done => { finishRead = done; });
  const save = new Promise(done => { finishPin = done; });
  const album = { source: "spotify:album:Outside", name: "An album" };
  const { player, errors } = transportFixture(t, async (path, options) => {
    paths.push(path);
    if (path === "/api/native-export/selection") return read;
    if (path === "/api/native-library/pin") {
      assert.deepEqual(JSON.parse(options.body), { source: album.source });
      return save;
    }
    return Response.json({ ok: true });
  });
  const pins = new CustomPins(error => errors.push(error), message => messages.push(message));
  const host = pins.control(album);
  const reading = pins.refresh();
  const saving = host.firstElementChild.onclick();
  assert.equal(host.firstElementChild.disabled, true);
  await pins.pin(album.source);
  player.play(track(0), { contextUri: album.source, offsetUri: track(0).uri });
  assert.deepEqual(paths, ["/api/native-export/selection", "/api/native-library/pin", "/api/player/play"]);
  finishPin(Response.json({
    selection: { configured: true, sources: [album.source] },
    library: { message: "Click Refresh Folders." },
  }));
  await saving;
  finishRead(Response.json({ configured: false, sources: [] }));
  await reading;
  assert.equal(host.firstElementChild.href, "/native-export");
  assert.deepEqual(messages, ["Click Refresh Folders."]);
  assert.deepEqual(errors, []);
});

test("a rejected Custom pin remains available to retry and never changes playback", async t => {
  const calls = [];
  const { player, errors } = transportFixture(t, async path => {
    calls.push(path);
    return Response.json({ error: "Unavailable playlist." }, { status: 422 });
  });
  const pins = new CustomPins(error => errors.push(error));
  const host = pins.control({ source: "spotify:playlist:Hidden", name: "Hidden" });
  await host.firstElementChild.onclick();
  assert.equal(host.firstElementChild.disabled, false);
  assert.equal(host.firstElementChild.tagName, "button");
  assert.equal(errors[0].status, 422);
  assert.equal(player.playing, false);
  assert.deepEqual(calls, ["/api/native-library/pin"]);
});

test("distinct pins can be requested immediately even if replies arrive out of order", async t => {
  const replies = new Map();
  const { errors } = transportFixture(t, async (_path, options) =>
    new Promise(done => replies.set(JSON.parse(options.body).source, done)));
  const pins = new CustomPins(error => errors.push(error), () => {});
  const first = "spotify:liked", second = "spotify:playlist:Outside";
  const a = pins.pin(first);
  const b = pins.pin(second);
  assert.equal(replies.size, 2);
  replies.get(second)(Response.json({ selection: { sources: [first, second] }, library: {} }));
  await b;
  replies.get(first)(Response.json({ selection: { sources: [first] }, library: {} }));
  await a;
  for (const source of [first, second]) {
    assert.equal(pins.control({ source }).firstElementChild.href, "/native-export");
  }
  assert.deepEqual(errors, []);
});

test("startup keeps the warm cache and explicit refresh reloads the open collection", async t => {
  const calls = [];
  const source = "spotify:playlist:Fresh";
  let version = 0;
  const { errors, lookup } = transportFixture(t, async (path, options) => {
    const url = new URL(path, "http://127.0.0.1");
    calls.push({ path: url.pathname, source: url.searchParams.get("source"), options });
    if (url.pathname === "/api/music/refresh") {
      version++;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/music/home") {
      return Response.json({ collections: [{ source, name: "List " + version }], next: null });
    }
    if (url.pathname === "/api/music/tracks") {
      return Response.json({ tracks: [track(version)], total: 1, next: null });
    }
    return Response.json({ configured: false, sources: [] });
  });
  const catalog = new Catalog(() => {}, () => {}, error => errors.push(error));
  catalog.refresh();
  await nextTurn();
  catalog.open(catalog.home.collections[0]);
  await nextTurn();
  assert.equal(calls.some(call => call.options.method === "POST"), false);
  const previous = catalog.view;
  assert.equal(previous.name, "List 0");
  assert.equal(previous.tracks[0].uri, track(0).uri);
  const start = calls.length;
  await lookup("refreshLibrary").onclick();
  await nextTurn();
  assert.equal(calls[start].path, "/api/music/refresh");
  assert.equal(calls[start].options.method, "POST");
  assert.equal(calls[start].options.body, "{}");
  assert.ok(calls.slice(start + 1).some(call => call.source === source));
  assert.notEqual(catalog.view, previous);
  assert.equal(catalog.view.source, source);
  assert.equal(catalog.view.name, "List 1");
  assert.equal(catalog.view.tracks[0].uri, track(1).uri);
  assert.deepEqual(errors, []);
});

test("setup needs an explicitly missing client and a bridge that permits configuration", async t => {
  const calls = [];
  const { lookup } = transportFixture(t, async path => calls.push(path));
  const setup = new ClientSetup(() => calls.push("login"));
  for (const config of [
    undefined, {}, { hasClientId: false }, { canConfigureClient: true },
    { hasClientId: true, canConfigureClient: true },
    { hasClientId: false, canConfigureClient: false },
  ]) {
    setup.show(config);
    assert.equal(lookup("clientSetup").hidden, true);
    await setup.save();
  }
  assert.deepEqual(calls, []);
});

test("setup copies only the redirect URI, validates one public ID and starts login after saving", async t => {
  const events = [];
  const { lookup } = transportFixture(t, async (path, options) => {
    events.push([path, options.method, options.mode, options.referrerPolicy, JSON.parse(options.body)]);
    return Response.json({ ok: true });
  });
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { clipboard: { writeText: async text => events.push(["copy", text]) } },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  });
  const setup = new ClientSetup(() => events.push(["login"]));
  const redirectUri = "http://127.0.0.1:8901/auth/callback";
  setup.show({ hasClientId: false, canConfigureClient: true, redirectUri });
  assert.equal(lookup("clientSetup").hidden, false);
  assert.equal(lookup("redirectUri").value, redirectUri);
  await lookup("copyRedirect").onclick();
  for (const invalid of ["", "tooShort", "a".repeat(65), "CLIENT_ID=NotAPlainIdentifier"]) {
    lookup("clientId").value = invalid;
    await setup.save();
    assert.equal(lookup("clientId")["aria-invalid"], "true");
  }
  const clientId = "MockPublicClientId123";
  lookup("clientId").value = "  " + clientId + "  ";
  await Promise.all([setup.save(), setup.save()]);
  assert.deepEqual(events, [
    ["copy", redirectUri], ["/api/setup/client", "POST", "same-origin", "same-origin", { clientId }], ["login"],
  ]);
  assert.equal(lookup("clientSetup").hidden, true);
  assert.equal(lookup("clientId").value, "");
});

test("a failed first-run save leaves the form available and does not start sign-in", async t => {
  const { lookup } = transportFixture(t, async () =>
    Response.json({ error: "Could not save the Client ID." }, { status: 500 }));
  let logins = 0;
  const setup = new ClientSetup(() => { logins++; });
  setup.show({ hasClientId: false, canConfigureClient: true, redirectUri: "http://127.0.0.1/callback" });
  lookup("clientId").value = "MockPublicClientId123";
  await setup.save();
  assert.equal(logins, 0);
  assert.equal(lookup("clientSetup").hidden, false);
  assert.equal(lookup("saveClient").disabled, false);
  assert.equal(lookup("authHint").textContent, "Could not save the Client ID.");
});

test("the dashboard opens only on request and a late reply cannot hide a setup error", async t => {
  let release;
  const request = new Promise(resolve => { release = resolve; });
  const sent = [];
  const { lookup } = transportFixture(t, async (path, options) => {
    sent.push([path, options.method, JSON.parse(options.body)]);
    return request;
  });
  const setup = new ClientSetup(() => assert.fail("Unexpected sign-in"));
  await setup.openDashboard();
  setup.show({ hasClientId: false, canConfigureClient: true, redirectUri: "http://127.0.0.1/callback" });
  assert.equal(sent.length, 0);
  const button = lookup("openDashboard");
  const pending = button.onclick();
  assert.equal(button.disabled, true);
  await button.onclick();
  lookup("clientId").value = "invalid";
  await setup.save();
  release(Response.json({ ok: true }));
  await pending;
  assert.deepEqual(sent, [["/api/open-dashboard", "POST", {}]]);
  assert.equal(button.disabled, false);
  assert.match(lookup("authHint").textContent, /16–64/);
});

function longPage(offset, total = 2718) {
  return {
    total, next: offset + 50 < total ? offset + 50 : null,
    tracks: Array.from({ length: Math.min(50, total - offset) }, (_, i) => track(i + offset)),
  };
}

async function likedFixture(t, read) {
  const offsets = [], actions = [];
  const { errors, lookup } = transportFixture(t, async path => {
    const offset = Number(new URL(path, "http://127.0.0.1").searchParams.get("offset"));
    offsets.push(offset);
    return read(offset);
  });
  const catalog = new Catalog((item, body) => {
    actions.push(body);
    catalog.markPlaying(item.uri, true, body.contextUri);
  }, () => actions.push("toggle"), error => errors.push(error));
  t.after(() => clearTimeout(catalog.pageTimer));
  lookup("results").clientHeight = 168;
  catalog.open({ source: "spotify:liked", name: "Liked Songs" });
  await nextTurn();
  return { catalog, view: catalog.view, actions, offsets, errors };
}

test("a jump warms one adjacent page and Enter at its boundary preserves focus and queue order", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { catalog, view, actions, offsets, errors } = await likedFixture(t, async offset => {
    const page = longPage(offset, 5000);
    if (offset === 2500) {
      await gate;
      page.tracks.splice(0, 2); // Two unavailable tracks at the page break.
    }
    return Response.json(page);
  });
  catalog.revealSong(view, await catalog.locateSong(view, 2499));
  assert.deepEqual(offsets, [0, 2450, 2500]);
  assert.deepEqual(actions, [], "a jump alone must never play a track");
  assert.deepEqual(playBody(view, 2499).uris, [track(2499).uri], "a cold page is not the end");
  document.activeElement.onclick();
  catalog.loadWindow(view);
  assert.deepEqual(actions, []);
  assert.equal(view.window.pending.size, 1);
  release();
  await nextTurn();
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].uris, [track(2499).uri, ...longPage(2500).tracks.slice(2).map(row => row.uri)]);
  assert.deepEqual(offsets, [0, 2450, 2500], "jump, Enter and scroller share one read");
  assert.equal(document.activeElement, catalog.currentRow);
  assert.equal(document.activeElement.classList.contains("jump-arrival"), true);
  assert.deepEqual(errors, []);
});

test("jumping from 5,000 to 2,528 keeps the focused button in place through the next-page read", async t => {
  const { catalog, view, actions, offsets } = await likedFixture(t, offset => Response.json(longPage(offset, 5000)));
  catalog.revealSong(view, await catalog.locateSong(view, 4999));
  document.activeElement.onclick();
  assert.deepEqual(offsets, [0, 4950]);
  assert.deepEqual(actions[0].uris.slice(0, 2), [track(4999).uri, track(0).uri]);
  catalog.revealSong(view, await catalog.locateSong(view, 2527));
  const focused = document.activeElement;
  await nextTurn();
  assert.deepEqual(offsets, [0, 4950, 2500, 2550]);
  assert.equal(actions.length, 1);
  assert.equal(catalog.results.querySelector('[data-index="2527"]'), focused);
  assert.equal(document.activeElement, focused);
  focused.onclick();
  assert.equal(actions[1].uris.length, 73);
  assert.deepEqual(actions[1].uris.slice(22, 25), [2549, 2550, 2551].map(i => track(i).uri));
});

test("Liked Songs stays active across Next, Previous and pause until playback leaves the submitted queue", async t => {
  const { catalog, view, actions, offsets } = await likedFixture(t, offset => Response.json(longPage(offset)));
  catalog.start(view, 0);
  assert.equal(actions.length, 1, "a normal row click plays synchronously");
  assert.deepEqual(offsets, [0]);
  catalog.markPlaying(track(1).uri, true, null);
  assert.equal(catalog.currentRow.dataset.index, "1");
  assert.equal(catalog.collectionButton.title, "Pause Liked Songs");
  catalog.collectionButton.onclick();
  catalog.markPlaying(track(1).uri, false, undefined);
  assert.equal(catalog.collectionButton.title, "Play Liked Songs");
  catalog.collectionButton.onclick();
  assert.deepEqual(actions.slice(1), ["toggle", "toggle"], "resume should not restart the list");
  catalog.markPlaying(track(0).uri, true);
  assert.equal(catalog.currentRow.dataset.index, "0");
  assert.equal(catalog.playingCollection, true);
  catalog.markPlaying(track(0).uri, true, "spotify:playlist:Other");
  assert.equal(catalog.currentRow, undefined);
  assert.equal(catalog.playingCollection, false);
  catalog.start(view, 5);
  catalog.markPlaying(track(2).uri, true);
  assert.equal(catalog.playingCollection, false, "a URI outside this queue has no local context");
});

test("superseded boundary clicks cannot start after a newer click or consume a third page slot", async t => {
  const releases = new Map();
  const { catalog, view, actions, offsets } = await likedFixture(t, async offset => {
    if (offset) await new Promise(resolve => releases.set(offset, resolve));
    return Response.json(longPage(offset, 5000));
  });
  const a = catalog.locateSong(view, 2500), b = catalog.locateSong(view, 4999);
  const stale = catalog.start(view, 48);
  assert.deepEqual(offsets, [0, 2500, 4950]);
  releases.get(2500)();
  await a;
  assert.deepEqual(offsets, [0, 2500, 4950, 50]);
  assert.equal(view.window.pending.size, 2);
  const second = catalog.start(view, 49);
  catalog.start(view, 2);
  assert.equal(actions[0].uris[0], track(2).uri);
  releases.get(50)();
  releases.get(4950)();
  await Promise.all([b, stale, second]);
  assert.equal(actions.length, 1);
  assert.equal(view.window.pending.size, 0);
  catalog.start(view, 48);
  assert.deepEqual(actions[1].uris.slice(0, 4), [48, 49, 50, 51].map(i => track(i).uri));
});

test("a short Liked Songs list joins in-flight pagination instead of wrapping at song 50", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { catalog, view, actions, offsets } = await likedFixture(t, async offset => {
    if (offset) await gate;
    return Response.json(longPage(offset, 73));
  });
  const scroll = catalog.more(view);
  const start = catalog.start(view, 49);
  assert.deepEqual(actions, []);
  release();
  await Promise.all([scroll, start]);
  assert.deepEqual(actions[0].uris, [track(49).uri, ...longPage(50, 73).tracks.map(row => row.uri)]);
  assert.deepEqual(offsets, [0, 50]);
});

test("a failed continuation never wraps early or sends play after authorization expires", async t => {
  let status = 503;
  const { catalog, view, actions, errors } = await likedFixture(t, offset =>
    offset ? Response.json({}, { status }) : Response.json(longPage(0)));
  await catalog.start(view, 48);
  assert.deepEqual(actions[0].uris, [track(48).uri, track(49).uri]);
  status = 401;
  await catalog.start(view, 49);
  assert.equal(actions.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].loginRequired, true);
});

test("the number finder preserves skipped positions and joins a pending page read", async t => {
  let release;
  const request = new Promise(done => { release = done; });
  const offsets = [];
  const { errors, lookup } = transportFixture(t, async path => {
    const offset = Number(new URL(path, "http://127.0.0.1").searchParams.get("offset"));
    offsets.push(offset);
    const page = longPage(offset, 5000);
    page.tracks = page.tracks.map((row, i) => ({ ...row, contextPosition: offset + i }));
    page.tracks.splice(2, 3);
    if (offset) await request;
    return Response.json(page);
  });
  const catalog = new Catalog(() => assert.fail("unexpected playback"), () => assert.fail("unexpected pause"),
    error => errors.push(error));
  t.after(() => clearTimeout(catalog.pageTimer));
  lookup("results").clientHeight = 154;
  catalog.open({ source:"spotify:liked", name:"Liked Songs" });
  await nextTurn();
  const view = catalog.view;
  for (const pos of [-1, 5000, 1.2, 2, 4]) assert.equal(await catalog.locateSong(view, pos), null);
  assert.deepEqual(await catalog.locateSong(view, 5), {index:2, row:2});
  const end = catalog.locateSong(view, 4999);
  const next = catalog.locateSong(view, 4998);
  assert.deepEqual(offsets, [0, 4950]);
  release();
  assert.deepEqual(await end, {index:4996, row:4993});
  assert.deepEqual(await next, {index:4995, row:4992});
  assert.equal(await catalog.locateSong(view, 4952), null);
  assert.deepEqual(offsets, [0, 4950]);
  assert.equal(view.window.pending.size, 0);
  assert.deepEqual(errors, []);
});

test("only the selected occurrence can pause a song shared by multiple pages and playlists", async t => {
  const { lookup, errors } = transportFixture(t, async path => {
    const offset = Number(new URL(path, "http://127.0.0.1").searchParams.get("offset"));
    const page = longPage(offset, 5000);
    page.tracks[0] = { ...track(0), contextPosition: offset };
    return Response.json(page);
  });
  const actions = [];
  const catalog = new Catalog((item, body) => {
    actions.push(body);
    catalog.markPlaying(item.uri, true, body.contextUri);
  }, () => actions.push("pause"), error => errors.push(error));
  t.after(() => clearTimeout(catalog.pageTimer));
  const list = lookup("results");
  list.clientHeight = 160;
  const duplicate = index => catalog.trackRows.get(track(0).uri).find(item => item.index === index).row;
  const a = { source: "spotify:playlist:Alpha", name: "Alpha" };
  const b = { source: "spotify:playlist:Beta", name: "Beta" };
  catalog.open(a);
  await nextTurn();
  list.scrollTop = 42 * 4950;
  list.onscroll();
  catalog.loadWindow(catalog.view);
  await nextTurn();
  duplicate(4950).onclick();
  assert.equal(actions[0].offsetPosition, 4950);
  assert.equal(catalog.currentRow, duplicate(4950));
  duplicate(4950).onclick();
  assert.equal(actions[1], "pause");
  list.scrollTop = 0;
  list.onscroll();
  assert.equal(catalog.currentRow, undefined);
  duplicate(0).onclick();
  assert.equal(actions[2].offsetPosition, 0);
  catalog.open(b);
  await nextTurn();
  assert.equal(catalog.currentRow, undefined);
  duplicate(0).onclick();
  assert.equal(actions[3].contextUri, b.source);
  catalog.markPlaying(track(0).uri, true, a.source);
  assert.equal(catalog.currentRow, undefined);
  duplicate(0).onclick();
  assert.equal(actions[4].contextUri, b.source);
  catalog.markPlaying(track(0).uri, true, b.source, { toggle: true });
  assert.equal(duplicate(0).disabled, true);
  catalog.open(a);
  assert.equal(duplicate(0).disabled, false);
  assert.deepEqual(errors, []);
});

test("jumping to song 2,718 skips the intervening pages and preserves the selected URI", async t => {
  const offsets = [];
  const { lookup, errors } = transportFixture(t, async path => {
    if (!path.startsWith("/api/music/tracks?")) return Response.json({});
    const offset = Number(new URL(path, "http://127.0.0.1").searchParams.get("offset"));
    offsets.push(offset);
    return Response.json(longPage(offset));
  });
  const sent = [];
  const catalog = new Catalog((_track, body) => sent.push(body), () => {}, error => errors.push(error));
  t.after(() => clearTimeout(catalog.pageTimer));
  const results = lookup("results");
  results.clientHeight = 168;
  catalog.open({ source: "spotify:liked", name: "Liked Songs" });
  await nextTurn();
  const rows = () => results.children.filter(item => item.className === "track");
  assert.equal(rows().length, 50);
  for (let i = 50; i < 2700; i += 50) {
    results.scrollTop = 42 * i;
    results.onscroll();
  }
  results.scrollTop = 42 * 2714;
  results.onscroll();
  catalog.loadWindow(catalog.view);
  await nextTurn();
  assert.deepEqual(offsets, [0, 2700]);
  assert.equal(rows().length, 18);
  rows().at(-1).onclick();
  assert.equal(sent[0].uris[0], track(2717).uri);
  assert.ok(sent[0].uris.length > 1 && sent[0].uris.every(Boolean));
  results.scrollTop = 0;
  results.onscroll();
  assert.equal(rows().length, 50);
  assert.deepEqual(offsets, [0, 2700]);
  assert.deepEqual(errors, []);
});

test("resizing the game and returning to a cached collection keep the same song in view", async t => {
  const { lookup, errors } = transportFixture(t, async () => Response.json(longPage(0)));
  let height = 42, resize;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => height + "px" });
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
  };
  t.after(() => {
    delete globalThis.getComputedStyle;
    delete globalThis.ResizeObserver;
  });
  const catalog = new Catalog(() => {}, () => {}, error => errors.push(error));
  t.after(() => clearTimeout(catalog.pageTimer));
  const results = lookup("results");
  const liked = { source: "spotify:liked", name: "Liked Songs" };
  results.clientHeight = 168;
  catalog.open(liked);
  await nextTurn();
  results.scrollTop = 2684.5 * height;
  results.onscroll();
  height = 60;
  resize();
  assert.equal(results.scrollTop, 2684.5 * height);
  assert.equal(catalog.range.anchor.offset, 2650);
  catalog.open({ source: "spotify:album:A", name: "An album" });
  await nextTurn();
  height = 46;
  resize();
  catalog.open(liked);
  assert.equal(results.scrollTop, 2684.5 * height);
  assert.equal(catalog.range.anchor.offset, 2650);
  assert.deepEqual(errors, []);
});

test("an immediate resize between a scroll and its browser event preserves the new top song", async t => {
  const { lookup, errors } = transportFixture(t, async () => Response.json(longPage(0, 5000)));
  const catalog = new Catalog(() => {}, () => {}, error => errors.push(error));
  const list = lookup("results");
  let height = 42;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => height + "px" });
  t.after(() => {
    delete globalThis.getComputedStyle;
    clearTimeout(catalog.pageTimer);
  });
  list.clientHeight = 183;
  list.scrollHeight = 5000 * height;
  catalog.open({source:"spotify:liked",name:"Liked Songs"});
  await nextTurn();
  list.scrollTop = 2525.5 * height;
  list.onscroll();
  for (const [row, newHeight, viewport] of [[2527,60,426], [2526,46,253], [2525,42,183]]) {
    list.scrollTop = row * height;
    // ResizeObserver can arrive before the outstanding scroll notification.
    height = newHeight;
    list.clientHeight = viewport;
    catalog.drawWindow(catalog.view, true);
    list.scrollHeight = 5000 * height;
    list.onscroll();
    assert.equal(list.scrollTop, row * height);
    assert.equal(catalog.range.anchor.offset, 2500);
  }
  assert.deepEqual(errors, []);
});

test("resizing a 5,000-song list preserves the end, visible playing row and deliberate scroll-away", async t => {
  const { lookup, errors } = transportFixture(t, async path => {
    const offset = Number(new URL(path, "http://127.0.0.1").searchParams.get("offset"));
    return Response.json(longPage(offset, 5000));
  });
  const list = lookup("results");
  const catalog = new Catalog(() => {}, () => {}, error => errors.push(error));
  let height, padding;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => height + "px", paddingTop: padding + "px" });
  t.after(() => {
    delete globalThis.getComputedStyle;
    clearTimeout(catalog.pageTimer);
  });
  const size = compact => {
    height = compact ? 42 : 46;
    padding = compact ? 4 : 5;
    list.clientWidth = compact ? 395 : 555;
    list.clientHeight = compact ? 183 : 253;
    list.scrollHeight = 5000 * height + padding + 18;
  };
  const end = () => list.scrollHeight - list.clientHeight;
  size(false);
  catalog.open({ source: "spotify:liked", name: "Liked Songs" });
  await nextTurn();
  list.scrollTop = end();
  list.onscroll();
  catalog.loadWindow(catalog.view);
  await nextTurn();
  catalog.markPlaying(track(4999).uri, true);
  assert.equal(catalog.currentRow.dataset.row, "4999");
  size(true);
  // The browser may clamp before it dispatches the resize observer.
  list.scrollTop -= 131;
  list.onscroll();
  catalog.drawWindow(catalog.view, true);
  assert.equal(list.scrollTop, end());
  size(false);
  catalog.drawWindow(catalog.view, true);
  assert.equal(list.scrollTop, end());
  list.scrollTop -= 10;
  list.onscroll();
  size(true);
  catalog.drawWindow(catalog.view, true);
  assert.ok(5000 * height + padding <= list.scrollTop + list.clientHeight);
  list.scrollTop = 4970 * height;
  list.onscroll();
  size(false);
  catalog.drawWindow(catalog.view, true);
  assert.equal(list.scrollTop, 4970 * height);
  assert.deepEqual(errors, []);
});

test("returning from an album restores search results, then the collection's browse position", async t => {
  const { lookup, errors } = transportFixture(t, async path => Response.json({
    tracks: longPage(0).tracks, total: 50, next: null, playlists: [],
    albums: path.startsWith("/api/music/search") ? [{ source: "spotify:album:A", name: "A" }] : [],
  }));
  const catalog = new Catalog(() => {}, () => {}, error => errors.push(error));
  catalog.home.next = null;
  const results = lookup("results");
  const liked = { source: "spotify:liked", name: "Liked Songs" };
  catalog.open(liked);
  await nextTurn();
  results.scrollTop = 315;
  lookup("search").value = "album";
  catalog.search(true);
  await nextTurn();
  results.scrollTop = 1820;
  results.children.find(node => node.className === "collection").onclick();
  await nextTurn();
  assert.equal(results.scrollTop, 0);
  lookup("heading").firstElementChild.firstElementChild.onclick();
  assert.equal(lookup("search").value, "album");
  assert.equal(results.scrollTop, 1820);
  catalog.open(liked);
  assert.equal(results.scrollTop, 315);
  assert.deepEqual(errors, []);
});

test("all 2,718 virtual rows stay reachable with bounded rendering and ordered queues", () => {
  const window = new TrackWindow(longPage(0));
  window.store(window.pages[2], longPage(100).tracks);
  assert.equal(window.following(48, 100).length, 2, "a queue should not skip an unloaded page");
  for (const page of window.pages) if (!page.items) window.store(page, longPage(page.offset).tracks);
  for (let i = 0; i < 2718; i++) {
    const range = window.range(i, 6);
    const count = range.pages.reduce((total, page) => total + page.count, 0);
    assert.equal(range.before + count + range.after, 2718);
    assert.ok(count <= 100);
    assert.equal(range.anchor.offset, Math.floor(i / 50) * 50);
    const queue = window.following(i, 100);
    assert.equal(queue[0].uri, track(i).uri);
    assert.equal(queue.at(-1).uri, track(Math.min(i + 99, 2717)).uri);
  }
  const filtered = new TrackWindow(longPage(0));
  filtered.store(filtered.pages[1], [track(53), track(98)]);
  assert.equal(filtered.rows, 2670);
  assert.equal(filtered.range(52, 5).anchor.offset, 100);
});

test("filtering a library of 171 playlists finds a private playlist on its last page", async t => {
  const offsets = [];
  const { lookup, errors } = transportFixture(t, async path => {
    const offset = Number(new URL(path, "http://127.0.0.1").searchParams.get("offset"));
    offsets.push(offset);
    return Response.json({
      total: 171, next: offset < 150 ? offset + 50 : null,
      collections: Array.from({ length: Math.min(50, 171 - offset) }, (_, i) => ({
        source: "spotify:playlist:P" + (i + offset), name: "Playlist " + (i + offset + 1),
      })),
    });
  });
  const catalog = new Catalog(() => {}, () => {}, error => errors.push(error));
  t.after(() => clearTimeout(catalog.indexTimer));
  const list = lookup("collections");
  list.querySelectorAll = () => list.children.filter(row => row.className === "collection");
  await catalog.moreHome();
  lookup("playlistFilter").value = "playlist 171";
  lookup("playlistFilter").oninput();
  assert.ok(catalog.indexTimer);
  for (let i = 0; i < 3; ++i) await catalog.moreHome();
  assert.deepEqual(offsets, [0, 50, 100, 150]);
  const matches = list.querySelectorAll().filter(row => !row.hidden);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].dataset.source, "spotify:playlist:P170");
  assert.deepEqual(errors, []);
});

test("volume follows the target, keeps a pending value through stale replies and restores mute", async t => {
  const { lookup } = transportFixture(t, async () => Response.json({}));
  const sent = [], messages = [];
  const volume = new VolumeControl(async value => { sent.push(value); return { ok: true }; }, msg => messages.push(msg));
  const pc = { id: "pc", name: "Studio PC", volume_percent: 62, supports_volume: true };
  volume.select(pc);
  volume.observe({ id: "phone", volume_percent: 13 });
  assert.equal(lookup("volumeValue").textContent, "62%");
  assert.match(lookup("volume").title, /Studio PC/);
  lookup("volume").value = "81";
  lookup("volume").oninput();
  assert.equal(lookup("volumeValue").textContent, "81%");
  await lookup("volume").onchange();
  assert.equal(volume.observe(pc), true);
  assert.equal(lookup("volumeValue").textContent, "81%");
  assert.equal(volume.observe({ ...pc, volume_percent: 81 }), false);
  await lookup("mute").onclick();
  await lookup("mute").onclick();
  assert.deepEqual(sent, [81, 0, 81]);
  volume.waiting.until = 0;
  volume.observe(pc);
  assert.equal(lookup("volumeValue").textContent, "62%");
  assert.match(messages[0], /Studio PC/);
});

test("volume rounding never confuses mute and 1%, and an unmute restores the last audible value", async t => {
  const { lookup } = transportFixture(t, async () => Response.json({}));
  const sent = [];
  const volume = new VolumeControl(async value => { sent.push(value); return {ok:true}; });
  const pc = { id: "pc", volume_percent: 62, supports_volume: true };
  volume.select(pc);
  await lookup("mute").onclick();
  assert.equal(volume.observe({ ...pc, volume_percent: 1 }), true);
  assert.equal(lookup("volumeValue").textContent, "0%");
  assert.equal(volume.observe({ ...pc, volume_percent: 0 }), false);
  await lookup("mute").onclick();
  assert.deepEqual(sent, [0, 62]);
  assert.equal(volume.observe({ ...pc, volume_percent: 63 }), false);
  await volume.commit(1);
  assert.equal(volume.observe({ ...pc, volume_percent: 0 }), true);
  assert.equal(lookup("volumeValue").textContent, "1%");
  assert.equal(volume.observe({ ...pc, volume_percent: 1 }), false);
});

test("volume never sends to an unsupported device and explains a rejected command", async t => {
  const { lookup } = transportFixture(t, async () => Response.json({}));
  const sent = [];
  const volume = new VolumeControl(async value => {
    sent.push(value);
    return { ok: false, error: { status: 422 } };
  });
  volume.select({ id: "tv", name: "TV", supports_volume: false });
  await volume.commit(25);
  assert.equal(lookup("volume").disabled, true);
  assert.match(lookup("volumeAlternative").title, /TV/);
  volume.select({ id: "pc", name: "Desktop", volume_percent: 45 });
  await volume.commit(20);
  assert.deepEqual(sent, [20]);
  assert.equal(lookup("volumeAlternative").hidden, false);
  assert.equal(lookup("volumeValue").textContent, "45%");
  const available = { id:"pc", name:"Desktop", volume_percent: 50, supports_volume:true };
  volume.select(available);
  assert.equal(lookup("volume").disabled, true);
  volume.select(available, false, true);
  assert.equal(lookup("volume").disabled, false);
  assert.equal(lookup("volumeValue").textContent, "50%");
  volume.select(undefined, true);
  assert.equal(lookup("volumeAlternative").textContent, "Offline");
});

test("a virtual playlist jump uses source positions even when a prior duplicate was never loaded", () => {
  const window = new TrackWindow(longPage(0));
  window.store(window.pages[54], [{ ...track(908), contextPosition: 2712 }]);
  const source = "spotify:playlist:Many";
  assert.deepEqual(playBody({ window, source, tracks: window.tracks }, 2700), {
    contextUri: source, offsetPosition: 2712, positionMs: 0,
  });
});

test("Liked Songs, albums and playlists have distinct art and a failed cover can use a track image", t => {
  transportFixture(t, async () => Response.json({}));
  globalThis.Image = class { remove() { this.removed = true; } };
  t.after(() => { delete globalThis.Image; });
  const liked = collectionArtwork({ source: "spotify:liked" });
  const album = collectionArtwork({ source: "spotify:album:A", image: "http://invalid.example/cover" });
  const playlist = collectionArtwork({
    source: "spotify:playlist:P", image: "https://invalid.example/cover", preview: "https://invalid.example/song",
  }, true);
  assert.equal(liked.className, "art liked");
  assert.equal(album.className, "art album");
  assert.equal(album.children.length, 1);
  assert.equal(playlist.className, "art playlist");
  const image = playlist.children.at(-1);
  assert.equal(image.loading, "eager");
  assert.equal(image.src, "https://invalid.example/cover");
  image.onerror();
  assert.equal(image.src, "https://invalid.example/song");
  image.onerror();
  assert.equal(image.removed, true);
});

test("dragging to zero restores the prior volume, and a late rejection cannot disable a different device", async t => {
  const { lookup } = transportFixture(t, async () => Response.json({}));
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const sent = [];
  const volume = new VolumeControl(async value => {
    sent.push(value);
    return value === 12 ? delayed : { ok: true };
  });
  volume.select({ id: "pc", volume_percent: 71 });
  await volume.commit(0);
  volume.observe({ id: "pc", volume_percent: 0 });
  await lookup("mute").onclick();
  assert.deepEqual(sent, [0, 71]);
  const change = volume.commit(12);
  volume.select({ id: "phone", name: "Phone", volume_percent: 38 });
  release({ ok: false, error: { status: 403 } });
  await change;
  assert.equal(lookup("volume").disabled, false);
  assert.equal(lookup("volumeValue").textContent, "38%");
});

test("Spotify links accept only the bridge's four known destinations", () => {
  assert.equal(spotifyHref("spotify:liked"), "https://open.spotify.com/collection/tracks");
  for (const kind of ["album", "playlist", "track"]) {
    assert.equal(spotifyHref("spotify:" + kind + ":abc123"), "https://open.spotify.com/" + kind + "/abc123");
  }
  for (const value of [
    null, {}, "spotify:track:", "spotify:track:" + "x".repeat(65), "spotify:track:one/two",
    "spotify:playlist:x?redirect=https://invalid.example", "spotify:episode:A", "https://invalid.example",
  ]) assert.equal(spotifyHref(value), "");
});

test("only an explicit Spotify link click opens the desktop destination and keeps CEF in place", async t => {
  const sent = [];
  const { lookup } = transportFixture(t, async (path, options) => {
    sent.push([path, JSON.parse(options.body)]);
    return Response.json({ ok: true });
  });
  globalThis.location = new URL("http://127.0.0.1:8012/spirit-sync");
  t.after(() => { delete globalThis.location; });
  const target = lookup("spotifyAttribution");
  linkToSpotify(target, "spotify:album:A", "Example");
  assert.equal(sent.length, 0);
  assert.equal(target.href, "https://open.spotify.com/album/A");
  let prevented = false;
  await target.onclick({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(sent, [["/api/open-spotify", { uri: "spotify:album:A" }]]);
  linkToSpotify(target, "https://invalid.example");
  assert.equal(target.onclick, null);
  globalThis.location.pathname = "/";
  linkToSpotify(target, "spotify:track:B");
  assert.equal(target.onclick, null);
  assert.equal(target.rel, "noopener noreferrer");
  assert.equal(target.href, "https://open.spotify.com/track/B");
});

test("playback restrictions disable actions and clear after switching to an unrestricted device", async t => {
  let device = "phone";
  const { player, lookup, errors } = transportFixture(t, async () => Response.json({
    connected: true, playback: {
      is_playing: true, device: { id: device },
      item: { name: "Track", duration_ms: 120000, uri: "spotify:track:A" },
      actions: { disallows: device === "phone" ? {
        pausing: true, interrupting_playback: true, seeking: true, skipping_next: true, skipping_prev: true,
        toggling_shuffle: true, toggling_repeat_context: true, toggling_repeat_track: true, transferring_playback: true,
      } : {} },
    },
  }));
  await player.refresh();
  const controls = ["play", "seek", "next", "previous", "shuffle", "repeat"];
  for (const id of controls) assert.equal(lookup(id).disabled, true, id);
  assert.equal(player.canTransferTo("pc"), false);
  assert.equal(player.canTransferTo("phone"), true);
  player.play(track(7), { uris: [track(7).uri] });
  assert.equal(lookup("nowTitle").textContent, "Track");
  device = "pc";
  await player.refresh();
  for (const id of controls) assert.equal(lookup(id).disabled, false, id);
  assert.equal(player.canTransferTo("phone"), true);
  assert.deepEqual(errors, []);
});
