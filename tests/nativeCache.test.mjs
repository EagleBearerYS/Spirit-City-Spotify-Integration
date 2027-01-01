import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readLargeSource, readNativeCache } from "../dist/nativeCache.js";
import { NativeSync } from "../dist/nativeSync.js";
import { CoverArt } from "../dist/coverArt.js";
import { SpotifyApiError } from "../dist/spotify.js";

const songs = "spotify:liked", collection = "spotify:playlist:focus";
const noop = () => {};
function fixture(source = collection, limit = 5000) {
  const s = { total:5000, revision:"version1", owner:"accountA", date:"2026-01-01", limit, calls:[], plans:[] };
  const spotify = {
    async request(endpoint) {
      const url = new URL(endpoint, "http://example.invalid");
      s.calls.push(url.pathname);
      if (url.pathname === "/playlists/focus") {
        assert.ok(url.searchParams.get("fields").includes("snapshot_id"));
        return {data:{name:s.name || "Focus",snapshot_id:s.revision}};
      }
      if (url.pathname === "/me") return {data:{id:s.owner, account_id:s.account}};
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (s.blocked) throw new SpotifyApiError(403, "no longer available");
      const items = Array.from({length:Math.min(s.total - offset, 50)}, (_, i) => ({
        added_at:s.date,
        track:{name:"Track " + (i + offset),uri:"spotify:track:S" + (i + offset), duration_ms:123000,
          artists:[{name:offset + i === 0 && s.changed ? "Different" : "Artist"}],
          album:{images:[{url:"https://i.scdn.co/image/privateTest"}]}},
      }));
      return {data:{total:s.total, items, next:offset + items.length < s.total ? "next" : null}};
    },
  };
  const writer = async plans => {
    s.plans = plans;
    return {changed:true, playlists:plans.length, tracks:plans[0].tracks.length,
      folders:plans.reduce((n, p) => n + Math.ceil(p.tracks.length / 100), 0)};
  };
  writer.existing = async () => s.plans;
  const store = {read:async () => ({configured:true,sources:[source],source,limit:s.limit})};
  const service = () => new NativeSync(spotify, {}, store, writer);
  s.launch = async () => { s.calls.length = 0; return service().refresh(true); };
  s.manual = async () => { s.calls.length = 0; return service().refresh(); };
  s.read = (prior) => readLargeSource(spotify,source,s.limit,noop,prior);
  return s;
}

test("warm 5,000-song launch checks playlist permission + snapshot in two reads, Refresh still reads all pages", async () => {
  const s = fixture();
  await s.launch();
  assert.equal(s.calls.length,101);
  const [{syncKey, tracks}] = s.plans;
  assert.match(syncKey,/^[a-f0-9]{64}$/);
  s.name = "New title";
  const status = await s.launch();
  assert.equal(status.tracks,5000);
  assert.equal(status.folders,50);
  assert.equal(status.playlists,1);
  assert.match(status.message, /50 folders.*Refresh Folders/);
  assert.equal(s.plans[0].name,"New title");
  assert.equal(s.plans[0].tracks, tracks);
  assert.deepEqual(s.calls,["/playlists/focus","/playlists/focus/items"]);
  await s.manual();
  assert.equal(s.calls.length,101);
  const prior = s.plans;
  s.blocked = true;
  await assert.rejects(s.launch(),/did not share/);
  assert.equal(s.plans,prior);
});

test("a changed snapshot, corrupt middle row, changed prefix, changed limit or expired key forces a new scan", async t => {
  const s = fixture(collection,500);
  let now = 1700000000000;
  t.mock.method(Date, "now", () => now);
  await s.launch();
  for (const change of [
    () => s.revision = "new version", () => s.plans[0].tracks[240].uri = "spotify:track:wrong",
    () => s.changed = true, () => now += 6 * 3600_000, () => s.limit = 499, () => s.revision = "",
  ]) {
    change();
    await s.launch();
    assert.equal(s.calls.length, 11);
    assert.equal(s.plans[0].tracks[240].uri, "spotify:track:S240");
    assert.equal(s.plans[0].tracks.length,s.limit);
  }
  assert.equal(s.plans[0].syncKey,undefined);
});

test("Liked Songs rechecks account, saves, and total, without persisting account identifiers or artwork URLs", async () => {
  const s = fixture(songs,500);
  await s.launch();
  await s.launch();
  assert.deepEqual(s.calls,["/me/tracks","/me"]);
  const prepared = await new CoverArt().prepare(s.plans);
  assert.equal(prepared[0].syncKey,s.plans[0].syncKey);
  assert.doesNotMatch(JSON.stringify(prepared),/accountA|2026-01-01|scdn|privateTest/);
  for (const change of [() => s.owner = "accountB", () => s.date = "2026-01-02", () => s.total++]) {
    change();
    await s.launch();
    assert.equal(s.calls.length,11);
  }
  s.date = "";
  await s.launch();
  assert.equal(s.calls.length,10);
  assert.equal(s.plans[0].syncKey,undefined);
});

test("a stable Spotify account id takes precedence over a changeable profile id", async () => {
  const s = fixture(songs,500);
  s.account = "exampleStableAccount";
  await s.launch();
  s.owner = "renamed";
  await s.launch();
  assert.deepEqual(s.calls, ["/me/tracks", "/me"]);
  assert.doesNotMatch(JSON.stringify(s.plans), /exampleStableAccount/);
  s.account = "differentAccount";
  await s.launch();
  assert.equal(s.calls.length,11);
});

test("manifest input is bounded, projects only song fields, and keeps the key across the writer round trip", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),"spirit-cache-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const folder = path.join(root,"CustomAudio","Spotify");
  await mkdir(folder,{recursive:true});
  const file = path.join(folder,"manifest.json");
  const s = fixture(collection,500);
  const plan = await s.read();
  const write = async () => writeFile(file, JSON.stringify({version:2,playlists:[plan]}));
  plan.tracks[3].file = "../not-a-real-file";
  await write();
  const [prior] = await readNativeCache(root);
  assert.doesNotMatch(JSON.stringify(prior),/not-a-real-file|privateTest|scdn/);
  s.calls.length = 0;
  const next = await s.read(prior);
  assert.equal(next.tracks.length,500);
  assert.equal(s.calls.length,2);
  plan.tracks[5].uri = "https://example.invalid";
  await write();
  assert.deepEqual(await readNativeCache(root),[]);
  await writeFile(file,"{");
  assert.deepEqual(await readNativeCache(root),[]);
});

test("a paged manifest is one verified source and missing or inconsistent pages invalidate the cache", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),"spirit-paged-cache-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const folder = path.join(root,"CustomAudio","Spotify");
  await mkdir(folder,{recursive:true});
  const file = path.join(folder,"manifest.json");
  const s = fixture(collection,5000);
  const plan = await s.read();
  const pages = Array.from({length:50},(_,i) => ({
    ...plan,partStart:100*i,tracks:plan.tracks.slice(100*i,100*i+100),
  }));
  async function read(playlists) {
    await writeFile(file, JSON.stringify({version:2,playlists}));
    return readNativeCache(root);
  }
  const [prior, ...other] = await read(pages);
  assert.equal(other.length,0);
  assert.equal(prior.tracks.length,5000);
  assert.equal(prior.tracks[4999].uri,plan.tracks[4999].uri);
  s.calls.length = 0;
  await s.read(prior);
  assert.equal(s.calls.length,2);
  for (const corrupt of [
    p => p.splice(1,1), p => p[2].partStart = 0, p => p[5].name = "different",
    p => p[6].syncKey = "invalid", p => p[4].tracks.pop(), p => p[8].partStart = undefined,
    p => p[2].source = "spotify:playlist:other", p => p[0].partStart = undefined,
  ]) {
    const copy = structuredClone(pages);
    corrupt(copy);
    assert.deepEqual(await read(copy),[]);
  }
});
