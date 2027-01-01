// Run from the repository after npm run test:all. No Steam, sign-in, real music or live devices.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";

if (!process.argv[2]) throw new Error("Pass an extracted release folder.");
const pkg = path.resolve(process.argv[2]);
const get = name => import(pathToFileURL(path.join(pkg, "dist", name + ".js")));
const { createBridge } = await get("app");
const { installedWriter } = await get("nativeSync");
const dir = await mkdtemp(path.join(os.tmpdir(), "spirit-package-"));
const config = {
  port: 0, host: "127.0.0.1", scopes: ["read"], clientId: "fixture",
  nativeExportPath: path.join(dir, "pins.json"), spotifyDeviceName: "Spirit Sync",
  spotifyPlaybackMode: "remote",
};
const nonce = randomUUID();
const uri = "spotify:playlist:fixture";
const now = () => performance.now();
const items = Array.from({ length: 201 }, (_, i) => ({ item: {
  name: "Fixture " + i, artists: [{ name: "試験" }],
  uri: "spotify:track:" + (i === 172 ? 5 : i), duration_ms: 180000,
} }));
const requests = [];
let playing = false, current, resolveCommand;
let receiver = "test";
const outputs = () => [
  { id: "test", type: "Computer", is_active: receiver === "test", supports_volume: true },
  { id: "phone", type: "Smartphone", is_active: receiver === "phone", supports_volume: false },
];
const simulated = {
  disconnect: async () => {},
  getValidTokens: async () => ({ scope: "read" }),
  request: async (endpoint, init = {}) => {
    const { pathname, searchParams } = new URL(endpoint, "https://example.invalid");
    if (init.method && init.method !== "GET") {
      const action = pathname.split("/").at(-1);
      const body = init.body && JSON.parse(init.body);
      if (action === "play") {
        playing = true;
        current = body?.offset?.uri || items[body?.offset?.position]?.item.uri || current;
      }
      if (action === "pause") playing = false;
      if (action === "player") {
        assert.equal(init.method, "PUT");
        assert.equal(typeof body.play, "boolean");
        assert.equal(body.device_ids.length, 1);
        receiver = body.device_ids[0];
        // Some receivers pause on play:false even if the sender was playing.
        playing = body.play;
      }
      requests.push({ action, body, device: searchParams.get("device_id"), volume: searchParams.get("volume_percent"), at: now() });
      if (action !== "shuffle") resolveCommand?.(requests.at(-1));
      return { status: 204, data: null };
    }
    let data;
    if (pathname === "/me/player/devices") data = { devices: outputs() };
    else if (pathname === "/me/player") data = {
      is_playing: playing, item: { uri: current }, progress_ms: 38400, device: outputs().find(d => d.is_active),
    };
    else if (pathname === "/playlists/fixture") data = { name: "Fixture / 日本語" };
    else if (pathname === "/playlists/fixture/items") {
      const from = Number(searchParams.get("offset"));
      const to = from + Number(searchParams.get("limit"));
      data = { items: items.slice(from, to), total: items.length, next: to < items.length ? "next" : null };
    } else throw new Error("Unexpected endpoint " + pathname);
    return { status: 200, data };
  },
};
let child, server, exit;
try {
  const exe = "SpiritCityRuntimePatch.exe";
  await copyFile(path.join(pkg, "bin", exe), path.join(dir, exe));
  const { TokenStore } = await get("tokenStore");
  const { windowsSignIn } = await get("windowsSignIn");
  const credentials = { tokenType: "Bearer", scope: "read", expiresAt: Date.now() + 3600000,
    accessToken: randomUUID(), refreshToken: randomUUID() };
  const file = path.join(dir, "simulated.json");
  const vault = windowsSignIn(dir);
  const store = new TokenStore(file, vault);
  await writeFile(file, JSON.stringify(credentials));
  assert.deepEqual(await store.read(), credentials);
  const encrypted = await readFile(file, "utf8");
  for (const value of [credentials.accessToken, credentials.refreshToken]) assert.ok(!encrypted.includes(value));
  assert.equal(JSON.parse(encrypted).format, "windows-current-user-v1");
  assert.deepEqual(await new TokenStore(file, vault).read(), credentials);
  assert.equal(await vault.open("not-a-valid-record"), null);
  await store.clear();
  assert.equal(await store.read(), null);
  console.log("The packaged Windows credential helper protects a legacy sign-in, reads it on restart and clears it.");
  const writer = installedWriter(dir);
  assert.ok(writer, "Windows library writer is required.");
  const app = createBridge(config, simulated, writer);
  server = createServer((req, res) => {
    if (req.url === "/test/session") return res.end(nonce);
    if (req.url.startsWith("/api/player/") && req.headers["x-spirit-sync-test"] !== nonce) {
      res.writeHead(403);
      return res.end();
    }
    app(req, res);
  });
  server.listen(0, config.host);
  await once(server, "listening");
  config.port = server.address().port;
  const local = "http://127.0.0.1:" + config.port;
  const post = async (route, body) => {
    const response = await fetch(local + route, {
      method: "POST", headers: { "content-type": "application/json", origin: local,
        "x-spirit-sync-test": nonce, "x-spirit-sync-source": "ingame" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(45000),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const pin = await post("/api/native-library/pin", { source: uri });
  assert.equal(pin.library.tracks, 100);
  assert.equal(pin.library.folders, 1);
  const selection = await post("/api/native-export", { sources: [uri], limit: items.length });
  assert.deepEqual(selection.sources, [uri]);
  const library = await (await fetch(local + "/api/native-library")).json();
  assert.equal(library.tracks, items.length);
  assert.equal(library.playlists, 1);
  assert.equal(library.folders, 3);
  const root = path.join(dir, "CustomAudio", "Spotify");
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.playlists.map(list => list.partStart), [0, 100, 200]);
  assert.equal(new Set(manifest.playlists.flatMap(list => list.tracks.map(t => t.bytes))).size, items.length);
  for (const list of manifest.playlists) {
    assert.match(list.folder, /日本語/);
    assert.equal(list.cover?.file, "cover.png");
    assert.ok((await stat(path.join(root, list.folder, list.cover.file))).size > 0);
    assert.ok(list.tracks.every(t => t.file.split(".").length === 2 && t.file.includes("Fixture ")));
    for (const track of list.tracks)
      assert.equal((await stat(path.join(root, list.folder, track.file))).size, track.bytes);
  }
  assert.equal(requests.length, 0);
  console.log("Packaged writer and bridge agree on one pin and 201 Unicode WAVs across three Custom folders.");

  child = spawn("dotnet", [
    path.resolve("tests/SpiritSync.Tests/bin/Release/net10.0/SpiritSync.Tests.dll"),
    "--loopback-fixture", String(config.port), root, nonce,
  ], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const deadline = (task, ms = 6000) => {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Fixture timed out")), ms); });
    return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
  };
  assert.equal((await deadline(once(lines, "line"), 25000))[0], "listening");
  async function send(value, action = "play") {
    const command = new Promise(resolve => { resolveCommand = resolve; });
    const began = now();
    child.stdin.write(String(value) + "\n");
    const message = await deadline(command);
    resolveCommand = undefined;
    assert.equal(message.action, action);
    assert.equal(message.device, "test");
    // Give the command response time to return before the next simulated click.
    await new Promise(resolve => setTimeout(resolve, 40));
    return { ...message, elapsed: message.at - began };
  }

  const latency = [];
  for (const row of [0, 172, 5, 99, 100, 200, ...Array.from({ length: 25 }, (_, i) => (i * 17 + 1) % 201)]) {
    const { body, elapsed } = await send(row);
    assert.equal(body.context_uri, uri);
    const expected = [5, 172].includes(row) ? { position: row } : { uri: items[row].item.uri };
    assert.deepEqual(body.offset, expected);
    assert.equal(body.position_ms, 0);
    latency.push(elapsed);
  }
  for (const n of [44, 0, 85]) assert.equal((await send("volume:" + n, "volume")).volume, String(n));
  await send("pause", "pause");
  assert.equal((await send("volume:22", "volume")).volume, "22");
  assert.equal((await send("resume")).body, undefined);
  await send("builtin", "pause");
  assert.equal(requests.filter(r => r.action === "play").length, latency.length + 1);
  assert.equal(requests.filter(r => r.action === "pause").length, 2);
  assert.ok(requests.some(r => r.action === "shuffle"));
  const first = latency.shift();
  latency.sort((a, b) => a - b);
  const p = q => latency[Math.ceil(q * latency.length) - 1].toFixed(1);
  console.log("31 exact selections including duplicates, native volume, mute, paused volume, resume and built-in pause passed.");
  console.log("Fixture input to mocked Spotify, cold " + first.toFixed(1) + " ms, 30 warm p50 " + p(.5) + " ms, p95 " + p(.95) + " ms.");
  child.stdin.end("done\n");
  assert.equal((await deadline(exit))[0], 0);
  const cursor = requests.length;
  const previous = current;
  assert.equal(playing, false);
  assert.equal((await post("/api/player/device", { deviceId:"phone", transfer:true })).transferred, true);
  assert.deepEqual(requests.at(-1).body, { device_ids:["phone"], play:false });
  assert.equal(playing, false);
  assert.equal(receiver, "phone");
  assert.equal(current, previous);
  await post("/api/player/play", {});
  assert.equal(requests.at(-1).device, "phone");
  assert.equal(playing, true);
  assert.equal((await post("/api/player/device", { deviceId:"test", transfer:true })).transferred, true);
  assert.deepEqual(requests.at(-1).body, { device_ids:["test"], play:true });
  assert.equal(receiver, "test");
  assert.equal(playing, true);
  assert.equal(current, previous);
  await post("/api/player/volume", {volume:32});
  assert.equal(requests.at(-1).device, "test");
  assert.equal(requests.at(-1).volume, "32");
  await post("/api/player/pause", {});
  assert.deepEqual(requests.slice(cursor).map(r => r.action), ["player", "play", "player", "volume", "pause"]);
  console.log("Paused desktop → phone and playing phone → desktop transferred once each with no extra playback.");
  assert.deepEqual(await post("/logout", {}), { ok: true });
  await assert.rejects(stat(config.nativeExportPath), { code: "ENOENT" });
  await assert.rejects(stat(path.join(root, "manifest.json")), { code: "ENOENT" });
  assert.ok((await stat(path.join(root, "Spotify", "Spotify 01.wav"))).size > 44);
  console.log("Disconnect removes the selection and replaces verified generated files with anonymous placeholders.");
} finally {
  if (child && child.exitCode === null && child.pid) { child.kill(); await exit; }
  server?.close();
  server?.closeAllConnections();
  await rm(dir, { recursive: true, force: true, maxRetries: 6 });
}
