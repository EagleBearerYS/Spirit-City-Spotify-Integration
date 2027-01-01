// Exercise the installed Windows writer in an isolated, temporary copy. Expects
// a built release, never a live game folder. Supply --full for 5,000 native rows.
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

if (!process.argv[2] || process.platform !== "win32") throw Error("Pass the extracted Windows release.");
const pkg = path.resolve(process.argv[2]);
const count = process.argv.includes("--full") ? 5000 : 500;
const pageSize = 100;
const folderCount = plans => plans.reduce((n, list) => n + Math.ceil(list.tracks.length / pageSize), 0);
const { installedWriter, LibraryUnavailable } = await import(pathToFileURL(path.join(pkg, "dist", "nativeSync.js")));
const tmp = await mkdtemp(path.join(tmpdir(), "spirit-stress-"));
const exe = "SpiritCityRuntimePatch.exe";
const start = performance.now();
const result = {};
const root = path.join(tmp, "CustomAudio", "Spotify");
const read = async () => JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
const names = ["A.B.C.", "夜 · étude", "A very long title ".repeat(16), "Repeated", "Mix: live / session"];
const track = i => ({
  title: names[i % names.length], artist: "Studio - Café",
  // A unique replacement target, plus duplicate URIs and unavailable positions across pages.
  uri: i === 4 ? "spotify:track:original" : "spotify:track:s" + (i % 101),
  durationMs: 180000, contextPosition: i + Math.floor(i / 75),
});
const file = row => path.join(root, row.folder, row.file);
const syncKey = plan => createHash("sha256").update(JSON.stringify(plan.tracks)).digest("hex");

// Check both the on-disk inventory and the manifest. Folder names can change
// at the 100-song boundary, so use partStart to reconstruct the logical order.
async function inspect(plans, checkSizes = false) {
  const manifest = await read();
  assert.equal(manifest.version, 2);
  assert.equal(manifest.playlists.length, folderCount(plans));
  const folders = new Set((await readdir(root, {withFileTypes:true})).filter(e => e.isDirectory()).map(e => e.name));
  const rows = [];
  let index = 0;
  for (const plan of plans) {
    const covers = new Set();
    for (let start = 0; start < plan.tracks.length; start += pageSize) {
      const page = manifest.playlists[index++];
      assert.equal(page.source, plan.source);
      assert.equal(page.name, plan.name);
      assert.equal(page.syncKey, plan.syncKey);
      if (plan.tracks.length > pageSize) assert.equal(page.partStart, start);
      else assert.ok(!Object.hasOwn(page, "partStart"), "A single folder needs no page offset");
      assert.equal(page.tracks.length, Math.min(pageSize, plan.tracks.length - start));
      assert.ok(folders.delete(page.folder), "Missing or repeated folder " + page.folder);
      const directory = path.join(root, page.folder);
      const entries = await readdir(directory, {withFileTypes:true});
      assert.ok(entries.every(e => e.isFile()), "A playlist may contain only regular files");
      const files = new Set(entries.map(e => e.name));
      assert.equal(page.cover?.file, "cover.png");
      assert.ok(files.delete("cover.png"));
      const art = await readFile(path.join(directory, "cover.png"));
      assert.ok(art.length > 0 && art.length <= 1024 * 1024);
      assert.equal(createHash("sha256").update(art).digest("hex"), page.cover.sha256);
      assert.ok(!covers.has(page.cover.sha256), "Each page needs its own track range on the cover");
      covers.add(page.cover.sha256);
      for (const [i, row] of page.tracks.entries()) {
        const expected = plan.tracks[start + i];
        assert.ok(files.delete(row.file), "Missing or repeated WAV in " + page.folder);
        assert.ok(row.file.endsWith(".wav") && row.file.indexOf(".") === row.file.length - 4);
        assert.match(row.file, /^[\u200b\u200c]{16}[^\u200b\u200c]/u);
        if (i) assert.ok(page.tracks[i - 1].file < row.file, "Custom sorts each folder by filename");
        assert.equal(row.uri, expected.uri);
        assert.equal(row.title, expected.title);
        assert.equal(row.artist, expected.artist);
        assert.equal(row.durationMs, expected.durationMs);
        assert.equal(row.contextPosition, expected.contextPosition);
        rows.push({...row, folder:page.folder});
      }
      assert.equal(files.size, 0, "Unexpected files in " + page.folder);
    }
  }
  assert.equal(folders.size, 0, "A stale playlist folder was left behind");
  assert.equal(new Set(rows.map(r => r.bytes)).size, rows.length);
  if (checkSizes) {
    for (let i = 0; i < rows.length; i += 50) {
      await Promise.all(rows.slice(i, i + 50).map(async row => assert.equal((await stat(file(row))).size, row.bytes)));
    }
  }
  return {manifest, rows};
}

function sameTrack(current, previous, splitOrMerge = false) {
  assert.equal(current.bytes, previous.bytes, "The encoded track identity changed");
  if (current.file === previous.file) return;
  assert.ok(splitOrMerge, "An existing track was renamed while moving between pages");
  // Numbering the folders can shorten an overlong filename to fit a Windows
  // path. The order key and all text that still fits must remain identical.
  const [shorter, longer] = [current, previous].sort((a,b) => a.file.length - b.file.length);
  assert.ok(longer.file.startsWith(shorter.file.slice(0, -4)));
  assert.ok(longer.file.length - shorter.file.length <= shorter.folder.length - longer.folder.length + 1);
}

async function verifyCache(writer, plan) {
  const lists = await writer.existing();
  assert.equal(lists.length, 1, "The disk cache should reassemble all pages into one source");
  assert.equal(lists[0].source, plan.source);
  assert.equal(lists[0].syncKey, plan.syncKey);
  assert.equal(lists[0].tracks.length, plan.tracks.length);
  lists[0].tracks.forEach((row, i) => assert.deepEqual(row, plan.tracks[i]));
}

try {
  await copyFile(path.join(pkg, "bin", exe), path.join(tmp, exe));
  const writer = installedWriter(tmp);
  assert.ok(writer);
  async function phase(name, plans, expected = plans) {
    const at = performance.now();
    const value = await writer(plans);
    result[name] = Math.round(performance.now() - at);
    assert.equal(value.playlists, expected.length, name + " logical sources");
    assert.equal(value.folders, folderCount(expected), name + " physical folders");
    assert.equal(value.tracks, expected.reduce((n, p) => n + p.tracks.length, 0), name + " total tracks");
    return value;
  }
  const list = {name: "Library · 日本語", source:"spotify:playlist:stress", tracks:[track(0), track(1)]};
  // Exercise the real path limit independently of the checkout location. The
  // same root has room for a short collection, but not its numbered parts.
  const deep = path.join(tmp, "d".repeat(178 - tmp.length - 1));
  await mkdir(deep);
  await copyFile(path.join(pkg, "bin", exe), path.join(deep, exe));
  const nested = installedWriter(deep);
  const prior = path.join(deep, "CustomAudio", "Spotify", "manifest.json");
  await nested([{...list, name:"A"}]);
  const bytes = await readFile(prior);
  await assert.rejects(nested([{...list, name:"Long play", tracks:Array.from({length:101}, (_,i)=>track(i))}]),
    error => error instanceof LibraryUnavailable && /path is too long.*live player/i.test(error.message)
      && !error.message.includes(tmp));
  assert.deepEqual(await readFile(prior), bytes);
  assert.equal((await nested([])).tracks, 2);
  console.log("PASS overlong Custom path reports recovery and keeps the existing library");
  await phase("coldMs", [list]);
  const sample = file((await inspect([list])).rows[0]);
  // The largest case represents over 14 GB of silence. On FAT/exFAT use
  // shorter songs so that the test cannot fill an ordinary user's drive.
  const sparse = execFileSync("powershell.exe", ["-NoProfile","-NonInteractive","-Command",
    "(Get-Item -LiteralPath $env:SPIRIT_TEST_WAV).Attributes.HasFlag([IO.FileAttributes]::SparseFile)"],
    {env:{...process.env,SPIRIT_TEST_WAV:sample},windowsHide:true,encoding:"utf8"}).trim() === "True";
  list.tracks = Array.from({length:count}, (_, i) => ({...track(i),durationMs:sparse ? 180000 : 1000}));
  const single = {...list, tracks:list.tracks.slice(0, pageSize)};
  const split = {...list, tracks:list.tracks.slice(0, pageSize + 1)};
  const other = {...list, source:"spotify:playlist:other", tracks:list.tracks.slice(0, 3)};
  await phase("singleMs", [single]);
  const initial = (await inspect([single])).rows;
  await phase("splitMs", [split, other]);
  const expanded = (await inspect([split, other])).rows;
  initial.forEach((row, i) => sameTrack(expanded[i], row, true));
  await phase("mergeMs", [single]);
  (await inspect([single])).rows.forEach((row, i) => sameTrack(row, expanded[i], true));

  list.syncKey = syncKey(list);
  const first = await phase("publishMs", [list]);
  assert.equal(first.changed, true);
  const {manifest:full, rows} = await inspect([list], true);
  assert.equal(rows.length, count);
  initial.forEach((row, i) => sameTrack(rows[i], row, true));
  assert.ok(rows.at(-1).bytes - rows[0].bytes <= 2 * count);
  const last = file(rows.at(-1));
  const identity = await stat(last, {bigint:true});
  assert.equal((await phase("unchangedMs", [list])).changed,false);
  assert.equal((await phase("offlineMs", [], [list])).changed,false);
  assert.deepEqual(await read(), full, "Offline startup changed the paged manifest");
  await verifyCache(writer, list);
  const updated = {...list,tracks:list.tracks.slice()};
  updated.tracks[4] = {...list.tracks[4],uri:"spotify:track:replacement",title:"A changed title"};
  updated.syncKey = syncKey(updated);
  assert.equal((await phase("oneChangeMs", [updated])).changed,true);
  const {rows:next} = await inspect([updated]);
  if (sparse) assert.equal((await stat(last,{bigint:true})).ino,identity.ino);
  assert.notEqual(next[4].bytes, rows[4].bytes);
  next.forEach((row, i) => { if (i !== 4) sameTrack(row, rows[i]); });
  const inserted = {...list.tracks[0],uri:"spotify:track:newest",title:"Newest song"};
  const shifted = {...updated,tracks:[inserted,...updated.tracks.slice(0,-1).map(t =>
    ({...t, contextPosition:t.contextPosition + 1}))]};
  shifted.syncKey = syncKey(shifted);
  assert.equal((await phase("prependMs", [shifted])).changed,true);
  const {manifest:shiftedManifest, rows:shiftedRows} = await inspect([shifted], true);
  shiftedRows.slice(1).forEach((row, i) => {
    sameTrack(row, next[i]);
    if ((i + 1) % pageSize === 0) assert.notEqual(row.folder, next[i].folder);
  });
  assert.ok(!next.some(row => row.bytes === shiftedRows[0].bytes), "A new row reused a live byte ID");
  await verifyCache(writer, shifted);
  const over = {...updated,tracks:Array.from({length:5001},(_,i)=>track(i))};
  await assert.rejects(writer([over]), LibraryUnavailable);
  assert.deepEqual(await read(), shiftedManifest);
  const extra = path.join(root, shiftedRows.at(-1).folder, "personal-note.txt");
  await writeFile(extra,"keep",{flag:"wx"});
  await assert.rejects(writer([list]), LibraryUnavailable);
  assert.equal(await readFile(extra,"utf8"),"keep");
  assert.deepEqual(await read(), shiftedManifest);
  console.log(JSON.stringify({count,playlists:first.playlists,folders:first.folders,tracks:first.tracks,
    sparse,logicalBytes:rows.reduce((n,t)=>n+t.bytes,0),...result,
    totalMs:Math.round(performance.now()-start)}));
} finally {
  if (path.dirname(tmp) !== path.resolve(tmpdir()) || !path.basename(tmp).startsWith("spirit-stress-"))
    throw Error("Unexpected test directory.");
  await rm(tmp, {recursive: true,force:true,maxRetries:8});
}
