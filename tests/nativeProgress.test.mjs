import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readTracks } from "../dist/nativeImport.js";
import { LibraryUnavailable, NativeSync } from "../dist/nativeSync.js";
import { SpotifyApiError } from "../dist/spotify.js";
import { CustomPins } from "../public/custom-pins.js";
import { pinLabel, watchLibrary } from "../public/library-progress.js";

const liked = "spotify:liked";
const list = id => "spotify:playlist:" + id;
const selection = (sources, limit) => ({ configured: true, source: sources[0], sources, limit });

function batch(offset, total, limit = 50) {
  const items = Array.from({ length: Math.min(limit, total - offset) },
    (_, i) => ({ track: { uri: "spotify:track:T" + (offset + i) } }));
  return { items, total, next: offset + items.length < total ? "more" : null };
}

// No credentials, local bridge, filesystem or native subprocesses.
function fixture(reply, initial = selection([liked], 100)) {
  const requests = [], writes = [], saves = [];
  const spotify = {
    async request(endpoint) {
      const url = new URL(endpoint, "https://example.invalid");
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      requests.push({ path: url.pathname, offset });
      const data = await reply(url.pathname, offset, limit);
      return { status: 200, data: data ?? { name: "Test playlist" } };
    },
  };
  const store = {
    saved: initial,
    async read() { return this.saved; },
    async write(sources, limit) {
      if (this.saving) await this.saving;
      this.saved = selection(sources, limit);
      saves.push(this.saved);
      return this.saved;
    },
  };
  const music = { async home() { return { collections: [] }; } };
  const writer = async plans => {
    writes.push(plans);
    if (store.writing) await store.writing;
    return { changed: true, playlists: plans.length, tracks: plans.reduce((sum, p) => sum + p.tracks.length, 0) };
  };
  return { native: new NativeSync(spotify, music, store, writer), requests, writes, saves, store, spotify, writer };
}

test("disconnect waits for in-flight pins and blocks stale additions and offline fallback", async () => {
  const { native, store, writer, saves, writes } = fixture(() => batch(0, 2));
  const saving = Promise.withResolvers(), clearing = Promise.withResolvers();
  store.saving = saving.promise;
  let resets = 0, clears = 0;
  store.reset = async () => { resets++; store.saved = null; };
  writer.clear = async () => { clears++; await clearing.promise; };
  const pending = assert.rejects(native.configure({source: liked}), /account changed/);
  await nextTurn();
  assert.equal(native.current.progress.phase, "saving");
  const blocked = assert.rejects(native.pin(list("A")), /account changed/);
  const done = native.clearOnLogout();
  assert.equal(native.clearOnLogout(), done);
  assert.equal(native.current.state, "idle");
  await nextTurn();
  assert.equal(resets, 0);
  assert.equal(clears, 0);
  saving.resolve();
  await Promise.all([pending, blocked]);
  await nextTurn();
  assert.equal(saves.length, 1);
  assert.equal(store.saved, null);
  assert.equal(resets, 1);
  assert.equal(clears, 1);
  await native.prepareOffline();
  await assert.rejects(native.configure({source: liked}), /Sign-out/);
  assert.equal(writes.length, 1);
  clearing.resolve();
  assert.equal(await done, undefined);
  assert.deepEqual(native.current.sources, []);
  assert.equal((await native.configure({source:liked})).configured, true);
  assert.equal(writes.length, 2);
});

test("disconnect waits for an already-started offline writer and leaves the status empty", async () => {
  const { native, store, writer } = fixture(() => batch(0, 2));
  const writing = Promise.withResolvers();
  store.writing = writing.promise;
  const finished = [];
  store.reset = async () => { finished.push("pins"); };
  writer.clear = async () => { finished.push("library"); };
  const offline = native.prepareOffline();
  const cleanup = native.clearOnLogout();
  await nextTurn();
  assert.deepEqual(finished, []);
  writing.resolve();
  await offline;
  assert.equal(await cleanup, undefined);
  assert.deepEqual(finished.sort(), ["library", "pins"]);
  assert.equal(native.current.state, "idle");
});

test("page progress counts playable songs, honors the limit, and leaves unknown totals open", async () => {
  const { spotify } = fixture((_path, offset) => {
    const page = batch(offset, 110);
    if (!offset) {
      page.items[20] = null;
      delete page.total;
    }
    return page;
  });
  const progress = [];
  const result = await readTracks(spotify, liked, 101, page => progress.push(page));
  assert.equal(result.length, 101);
  assert.deepEqual(progress, [
    { loaded: 49, total: null }, { loaded: 99, total: 101 }, { loaded: 101, total: 101 },
  ]);
});

test("5,000-song progress retains last committed totals until the writer and preference save finish", async () => {
  const halfway = Promise.withResolvers(), writing = Promise.withResolvers(), saving = Promise.withResolvers();
  const { native, store, requests, saves } = fixture(async (path, offset, limit) => {
    if (path === "/me/tracks") return batch(0, 2);
    if (!path.endsWith("/items")) return;
    if (offset === 2500) await halfway.promise;
    return batch(offset, 5000, limit);
  });
  await native.refresh();
  store.writing = writing.promise;
  store.saving = saving.promise;
  const save = native.configure({ source: list("A"), limit: 5000 });
  const joined = native.refresh();
  await nextTurn();
  assert.equal(native.current.state, "updating");
  assert.equal(native.current.tracks, 2);
  assert.equal(native.current.progress.loaded, 2500);
  assert.equal(native.current.progress.total, 5000);
  assert.match(native.current.message, /2,500 of 5,000 songs/);
  await assert.rejects(native.configure({ source: liked }), LibraryUnavailable);
  halfway.resolve();
  await nextTurn();
  assert.equal(native.current.progress.phase, "writing");
  assert.equal(native.current.progress.loaded, 5000);
  assert.equal(requests.filter(r => r.path.endsWith("/items")).length, 100);
  writing.resolve();
  await nextTurn();
  assert.equal(native.current.progress.phase, "saving");
  assert.equal(native.current.tracks, 2);
  assert.equal(saves.length, 0);
  saving.resolve();
  await save;
  assert.equal((await joined).state, "ready");
  assert.equal(native.current.tracks, 5000);
  assert.equal(native.current.progress, undefined);
  assert.equal(saves.length, 1);
});

test("parallel playlist readers replace their own counts without double-counting completed lists", async () => {
  const waiting = Promise.withResolvers();
  const { native } = fixture(async (path, offset) => {
    if (path === "/playlists/A/items") {
      if (offset === 100) await waiting.promise;
      return batch(offset, 125);
    }
    if (path === "/playlists/B/items") return batch(offset, 32);
  });
  const saving = native.configure({ sources: [list("A"), list("B")], limit: 200 });
  await nextTurn();
  assert.equal(native.current.progress.loaded, 132);
  assert.equal(native.current.progress.total, 157);
  assert.equal(native.current.progress.completed, 1);
  assert.equal(native.current.progress.collections, 2);
  waiting.resolve();
  await saving;
  assert.equal(native.current.tracks, 157);
});

test("a failed batch cannot continue pagination or repaint a newer operation", async () => {
  const stale = Promise.withResolvers(), active = Promise.withResolvers();
  const { native, requests, writes } = fixture(async (path, offset) => {
    if (path === "/playlists/A/items") throw new SpotifyApiError(429, "Limited", 12);
    if (path === "/playlists/B/items") { await stale.promise; return batch(offset, 100); }
    if (path === "/me/tracks") { if (offset) await active.promise; return batch(offset, 80); }
  });
  await assert.rejects(native.configure({ sources: [list("A"), list("B")] }), { status: 429 });
  assert.equal(native.current.state, "error");
  assert.match(native.current.message, /12 seconds/);
  assert.equal(native.current.progress, undefined);
  const refresh = native.refresh();
  await nextTurn();
  const snapshot = native.current;
  stale.resolve();
  await nextTurn();
  assert.equal(native.current, snapshot);
  assert.equal(requests.filter(r => r.path === "/playlists/B/items").length, 1);
  assert.equal(writes.length, 0);
  active.resolve();
  assert.equal((await refresh).tracks, 80);
});

test("a reset cancels work waiting on selection or a page and discards pins from the old account", async () => {
  const read = Promise.withResolvers(), page = Promise.withResolvers();
  const { native, store, requests, writes, saves } = fixture(async (_path, offset) => {
    await page.promise;
    return batch(offset, 100);
  });
  store.read = () => read.promise;
  const before = native.refresh();
  await nextTurn();
  native.reset();
  read.resolve(selection([liked], 100));
  await assert.rejects(before, /account changed/);
  assert.equal(requests.length, 0);
  const loading = native.refresh();
  const queued = native.pin(list("queued"));
  await nextTurn();
  native.reset();
  page.resolve();
  await Promise.all([assert.rejects(loading, /account changed/), assert.rejects(queued, /account changed/)]);
  assert.equal(requests.length, 1);
  assert.equal(writes.length + saves.length, 0);
  assert.equal(native.current.state, "idle");
  assert.equal(native.current.progress, undefined);
});

test("a pin reports only new songs, with the correct source, until other queued pins start", async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const { native, requests } = fixture(async (path, offset) => {
    if (path === "/me/tracks") return batch(0, 20);
    if (path.endsWith("/items")) {
      if (offset) await (path === "/playlists/A/items" ? first : second).promise;
      return batch(offset, 100);
    }
  });
  await native.refresh();
  const a = native.pin(list("A")), b = native.pin(list("B"));
  await nextTurn();
  assert.equal(native.current.progress.pinSource, list("A"));
  assert.equal(pinLabel(native.current.progress), "50/100");
  first.resolve();
  await a;
  await nextTurn();
  assert.equal(native.current.progress.pinSource, list("B"));
  assert.equal(pinLabel(native.current.progress), "50/100");
  second.resolve();
  const { library } = await b;
  assert.equal(library.tracks, 220);
  assert.equal(requests.filter(r => r.path === "/me/tracks").length, 1);
});

test("a quick save never polls, while a stopped slow poll cannot overwrite completion", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers(), calls = [], repaints = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    calls.push({ path, options });
    return pending.promise;
  });
  const stop = watchLibrary(value => repaints.push(value));
  stop();
  t.mock.timers.tick(500);
  assert.equal(calls.length, 0);
  const finish = watchLibrary(value => repaints.push(value));
  t.mock.timers.tick(4000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/native-library");
  finish();
  assert.equal(calls[0].options.signal.aborted, true);
  pending.resolve(Response.json({ state: "updating" }));
  await nextTurn();
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 1);
  assert.deepEqual(repaints, []);
});

test("pin progress ignores other refreshes and tolerates an intermittent status error", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  let polls = 0;
  t.mock.method(globalThis, "fetch", async path => {
    if (path.endsWith("/pin")) return pending.promise;
    polls++;
    if (polls === 2) throw new Error("Temporary failure");
    return Response.json({ state: "updating", message: "Loading songs", progress: {
      phase: "loading", pinSource: polls === 1 ? list("other") : liked, loaded: 150, total: 201,
    } });
  });
  const pins = new CustomPins(assert.fail, () => {});
  const saving = pins.pin(liked);
  for (let i = 0; i < 2; ++i) {
    t.mock.timers.tick(500);
    await nextTurn();
    assert.ok(!pins.activity);
  }
  t.mock.timers.tick(500);
  await nextTurn();
  assert.equal(pinLabel(pins.activity.progress), "150/201");
  pending.resolve(Response.json({ selection: selection([liked], 201), library: { message: "Ready" } }));
  await saving;
  t.mock.timers.tick(5000);
  assert.equal(polls, 3);
  assert.ok(!pins.activity);
});
