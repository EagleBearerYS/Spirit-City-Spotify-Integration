import test from "node:test";
import assert from "node:assert/strict";
import { PlaybackService, InputError, DeviceUnavailable, VolumeUnavailable, buildPlayBody } from "../dist/playback.js";
import { SpotifyApiError } from "../dist/spotify.js";

const desktop = { id: "pc", type: "Computer", name: "Desktop", is_active: true };
const phone = { id: "phone", type: "Smartphone", name: "Phone" };
const sdk = { id: "sdk", type: "Computer", name: "Spirit Sync" };
const devices = "/me/player/devices";
const row = { contextUri: "spotify:playlist:mySongs", offsetUri: "spotify:track:start", positionMs: 0 };
const play = "/me/player/play?device_id=pc";
const web = { source: "ingame" };
const native = ms => ({ source: "native", stamp: String(621355968000000000n + BigInt(ms) * 10000n) });

test("volume follows the selected device including mute, without starting a song or transferring", async () => {
  const { service, endpoints } = setup();
  await service.select("phone");
  await service.command("volume", {volume: 0});
  await service.command("volume", {volume: 44.3});
  await service.command("volume", {volume: 101}, undefined, native(Date.now() + 1));
  await assert.rejects(service.command("volume", {volume: -1}), InputError);
  assert.deepEqual(endpoints(), [devices, ...[0, 44, 100].map(n => "/me/player/volume?volume_percent=" + n + "&device_id=phone")]);
});

test("changing accounts retires old native playback enforcement and slider retries", async t => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { service, endpoints } = setup();
  const before = native(now);
  await service.command("pause", {}, undefined, web);
  assert.equal((await service.command("play", {}, undefined, before)).ignored, true);
  now += 1000;
  service.reset(); // logout
  const signedOut = native(++now);
  service.reset(); // login
  const count = endpoints().length;
  for (const old of [before, signedOut]) {
    for (const [name, body] of [["play", {}], ["pause", {}], ["volume", {volume:0}]])
      assert.equal((await service.command(name, body, undefined, old)).ignored, true);
  }
  assert.equal(endpoints().length, count);
  await service.command("play", row, undefined, native(++now));
  await service.command("volume", {volume:0}, undefined, native(++now));
  assert.deepEqual(endpoints().slice(count), [devices, play, "/me/player/volume?volume_percent=0&device_id=pc"]);
});

test("a late mute retry cannot cross a switch to Automatic even without a transfer", async t => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { service, endpoints } = setup(url => {
    if (url === "/me/player") return {device: {...phone, is_active:true}};
  });
  await service.command("device", {deviceId:"pc",transfer:true}, undefined, web);
  const retry = native(++now);
  await service.status();
  now += 1000;
  const change = await service.command("device", {deviceId:"",transfer:true}, undefined, web);
  assert.equal(change.transferred, false);
  const count = endpoints().length;
  assert.equal((await service.command("volume", {volume:0}, undefined, retry)).ignored, true);
  assert.equal(endpoints().length, count);
  await service.command("volume", {volume:0}, undefined, native(++now));
  assert.equal(endpoints().at(-1), "/me/player/volume?volume_percent=0&device_id=phone");
  await service.command("pause", {}, undefined, retry);
  assert.equal(endpoints().at(-1), "/me/player/pause?device_id=phone");
});

test("a new web volume wins over delayed slider retries without taking control of transport", async () => {
  const { service, endpoints } = setup();
  await service.command("volume", {volume: 90}, undefined, {source:"ingame"});
  const older = {source:"native", stamp:"100"};
  assert.equal((await service.command("volume", {volume:5}, undefined, older)).ignored, true);
  assert.equal((await service.command("pause", {}, undefined, older)).ok, true);
  await service.command("volume", {volume:15}, undefined, {source:"native",stamp:"900000000000000000"});
  assert.deepEqual(endpoints(), [devices, "/me/player/volume?volume_percent=90&device_id=pc",
    "/me/player/pause?device_id=pc", "/me/player/volume?volume_percent=15&device_id=pc"]);
});

test("a slow slider never holds pause or skip, and volume writes stay in order", async () => {
  let release, entered;
  const latch = new Promise(resolve => { release = resolve; });
  const posted = new Promise(resolve => { entered = resolve; });
  const { service, endpoints } = setup(async endpoint => {
    if (endpoint.includes("volume_percent=35&")) { entered(); await latch; }
  });
  const first = service.command("volume", { volume:35 });
  await posted;
  const final = service.command("volume", { volume:0 });
  const pause = service.command("pause", {});
  const next = service.command("next", {});
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(endpoints(), [devices, "/me/player/volume?volume_percent=35&device_id=pc",
      "/me/player/pause?device_id=pc", "/me/player/next?device_id=pc"]);
  } finally { release(); }
  await Promise.all([first, final, pause, next]);
  assert.equal(endpoints().at(-1), "/me/player/volume?volume_percent=0&device_id=pc");
});

test("queued volume cannot jump devices or override a newer web choice", async () => {
  let release;
  const latch = new Promise(resolve => { release = resolve; });
  const { service, endpoints } = setup(async path => {
    if (path === play) await latch;
  });
  await service.listDevices();
  const playing = service.command("play", row, undefined, { source:"ingame" });
  const old = service.command("volume", {volume:5}, undefined, {source:"native", stamp:"50"});
  release();
  await playing;
  assert.equal((await old).ignored, true);
  const pending = service.command("volume", {volume:45});
  const queued = service.command("volume", {volume:70});
  await service.select("phone");
  await pending;
  assert.equal((await queued).ignored, true);
  await service.command("volume", {volume:20});
  assert.ok(!endpoints().some(url => url.includes("volume_percent=70")));
  assert.equal(endpoints().at(-1), "/me/player/volume?volume_percent=20&device_id=phone");
});

test("device capability, current playback and disconnection produce distinct outcomes", async () => {
  const { service, endpoints } = setup(endpoint => {
    if (endpoint === devices) return {devices:[{...desktop, supports_volume:false}]};
    if (endpoint === "/me/player") return {device:{...desktop, supports_volume:true}};
    throw new SpotifyApiError(404, "no active device");
  });
  await assert.rejects(service.command("volume", {volume: 0}), VolumeUnavailable);
  assert.deepEqual(endpoints(), [devices]);
  await service.status();
  await assert.rejects(service.command("volume", {volume: 10}), DeviceUnavailable);
  assert.equal(endpoints().at(-1), "/me/player/volume?volume_percent=10&device_id=pc");
  await assert.rejects(service.command("volume", {volume: 5}), VolumeUnavailable);
  assert.equal(endpoints().at(-1), devices);
});

test("Connect follows the active phone and hands its session to the PC and back without a restart", async () => {
  for (const playing of [true, false]) {
    let active = "phone";
    const list = () => [phone, desktop].map(d => ({ ...d, is_active:d.id === active }));
    const { service, calls, endpoints } = setup((url, init) => {
      if (url === devices) return {devices:list()};
      if (url === "/me/player" && init.method === "PUT") {
        const body = JSON.parse(init.body);
        assert.deepEqual(body, { device_ids:[active === "pc" ? "phone" : "pc"], play:playing });
        active = body.device_ids[0];
      } else if (url === "/me/player")
        return {device:list().find(d => d.is_active), is_playing:playing, progress_ms:43194};
    });
    await service.status();
    await service.command("volume", {volume:11});
    assert.equal(endpoints().at(-1), "/me/player/volume?volume_percent=11&device_id=phone");
    for (const id of ["pc", "phone"]) {
      const selected = await service.command("device", {deviceId:id, transfer:true}, undefined, {source:"ingame"});
      assert.equal(selected.transferred, true);
      assert.equal(service.selectedId, id);
      const state = await service.status();
      assert.equal(state.device.id, id);
      assert.equal(state.progress_ms, 43194);
      assert.equal(state.is_playing, playing);
      assert.equal((await service.command("play", {}, undefined, {source:"native", stamp:"1"})).ignored, true);
      await service.command("volume", {volume:35}, undefined, {source:"native", stamp:"900000000000000000"});
      assert.equal(endpoints().at(-1), "/me/player/volume?volume_percent=35&device_id=" + id);
      await service.command("next", {}, undefined, {source:"native", stamp:"900000000000000000"});
      assert.equal(endpoints().at(-1), "/me/player/next?device_id=" + id);
      assert.equal((await service.command("device", {deviceId:id, transfer:true})).transferred, false);
    }
    await service.command("device", {deviceId:"", transfer:true});
    assert.equal(service.selectedId, "");
    assert.equal(calls.filter(c => c.method === "PUT" && c.endpoint === "/me/player").length, 2);
    assert.ok(!endpoints().some(u => /\/player\/(play|pause|seek|previous)\?/.test(u)));
  }
});

test("a switch uses live source state even when a recent player poll says the opposite", async () => {
  for (const playing of [false, true]) {
    let reads = 0;
    const { service, calls } = setup((url, init) => {
      if (url === "/me/player" && init.method !== "PUT")
        return { device:desktop, is_playing:++reads === 1 ? !playing : playing };
    });
    await service.status();
    await service.command("device", {deviceId:"phone",transfer:true}, undefined, web);
    assert.equal(reads, 2);
    assert.deepEqual(calls.filter(c => c.method === "PUT").map(c => c.body),
      [{device_ids:["phone"], play:playing}]);
  }
});

test("selecting this PC still moves a newly playing phone when discovery calls the PC active or idle", async () => {
  for (const wasActive of [true, false]) {
    const { service, calls } = setup((url, init) => {
      if (url === devices) return {devices:[{...desktop, is_active:wasActive}, phone]};
      if (url === "/me/player" && init.method !== "PUT")
        return {device:{...phone, is_active:true}, is_playing:true};
    });
    await service.listDevices();
    const result = await service.command("device", {deviceId:"pc",transfer:true}, undefined, web);
    assert.equal(result.transferred, true);
    assert.deepEqual(calls.filter(c => c.method === "PUT").map(c => c.body),
      [{device_ids:["pc"], play:true}]);
  }
});

test("a session that disappeared or already moved during selection needs no transfer", async () => {
  for (const state of [null, {device:{...desktop, is_active:false}}, {device:phone, is_playing:true}]) {
    const { service, calls } = setup(url => url === "/me/player" ? state : undefined);
    const result = await service.command("device", {deviceId:"phone",transfer:true}, undefined, web);
    assert.equal(result.transferred, false);
    assert.equal(service.selectedId, "phone");
    assert.equal(calls.some(c => c.method !== "GET"), false);
  }
});

test("a failed device switch keeps the previous choice and never retries or starts audio", async () => {
  for (const stage of ["GET", "PUT"]) for (const code of [403, 404, 429, 503, 0]) {
    const { service, endpoints } = setup((url, init) => {
      if (url !== "/me/player") return;
      if ((init.method ?? "GET") === stage) throw code ? new SpotifyApiError(code, "unavailable") : new Error("timeout");
      return {device:desktop,is_playing:true};
    });
    await service.select("pc");
    await assert.rejects(service.command("device", {deviceId:"phone",transfer:true}),
      [403,404].includes(code) ? DeviceUnavailable : code ? {status:code} : /timeout/);
    assert.equal(service.selectedId, "pc");
    assert.deepEqual(endpoints(), stage === "GET" ? [devices, "/me/player"] : [devices, "/me/player", "/me/player"]);
    await service.command("pause", {});
    assert.equal(endpoints().at(-1), "/me/player/pause?device_id=pc");
  }
});

test("idle selection makes no transfer, and idle speakers require a deliberate choice", async () => {
  const speaker = { id:"speaker", type:"Speaker" };
  const { service, endpoints } = setup(url => url === devices ? { devices:[speaker,
    {id:"blocked",is_restricted:true}, {id:null}] } : null);
  await assert.rejects(service.command("play", {}), DeviceUnavailable);
  for (const id of ["blocked", "lost"])
    await assert.rejects(service.command("device", {deviceId:id, transfer:true}), DeviceUnavailable);
  for (const body of [{deviceId:null}, {deviceId:[]}, {deviceId:"speaker",transfer:"true"}])
    await assert.rejects(service.command("device", body), InputError);
  const result = await service.command("device", {deviceId:"speaker", transfer:true});
  assert.equal(result.transferred, false);
  assert.deepEqual(endpoints(), [devices, "/me/player"]);
  await service.command("play", row);
  assert.equal(endpoints().at(-1), "/me/player/play?device_id=speaker");
});

test("volume already queued for a phone is discarded after a handoff, and account reset cancels selection", async () => {
  for (const reset of [false,true]) {
    const start = Promise.withResolvers(), latch = Promise.withResolvers();
    const { service, endpoints } = setup(async url => {
      if (url === devices) return {devices:[{...phone,is_active:true}, {...desktop,is_active:false}]};
      if (url === "/me/player") { start.resolve(); await latch.promise; }
    });
    const transfer = service.command("device", {deviceId:"pc", transfer:true});
    await start.promise;
    const level = service.command("volume", {volume:99});
    if (reset) service.reset();
    latch.resolve();
    if (reset) await assert.rejects(transfer, {name:"AbortError"});
    else await transfer;
    assert.equal((await level).ignored,true);
    assert.equal(service.selectedId,reset ? "" : "pc");
    assert.deepEqual(endpoints(), [devices, "/me/player"]);
  }
});

test("Automatic prefers this PC among idle computers, even when Connect has mixed-case names", async () => {
  const previous = process.env.COMPUTERNAME;
  process.env.COMPUTERNAME = "LISTENING-PC";
  try {
    const { service, endpoints } = setup(url => url === devices ? {devices:[
      {...desktop,is_active:false}, {id:"local", name:"Listening-PC",type:"Computer"}, phone,
    ]} : null);
    const results = await service.listDevices();
    assert.equal(results[1].is_local,true);
    await service.command("play", row);
    assert.equal(endpoints().at(-1), "/me/player/play?device_id=local");
  } finally {
    if (previous === undefined) delete process.env.COMPUTERNAME;
    else process.env.COMPUTERNAME = previous;
  }
});

test("a new native mute during a pending change goes to the next device, stale retries do not", async () => {
  const start = Promise.withResolvers(), latch = Promise.withResolvers();
  const { service, endpoints } = setup(async url => {
    if (url === "/me/player") { start.resolve(); await latch.promise; }
  });
  const transfer = service.command("device", {deviceId:"phone", transfer:true}, undefined, {source:"ingame"});
  await start.promise;
  const before = service.command("volume", {volume:80}, undefined, {source:"native",stamp:"2"});
  const after = service.command("volume", {volume:0}, undefined, {source:"native",stamp:"900000000000000000"});
  latch.resolve();
  await transfer;
  assert.equal((await before).ignored, true);
  assert.equal((await after).deviceId, "phone");
  assert.deepEqual(endpoints().filter(u => u.includes("volume_percent")), ["/me/player/volume?volume_percent=0&device_id=phone"]);
});

test("a slow accepted play can finish without making the watcher retry while waiting on shuffle", async t => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const { service, endpoints } = setup(url => { if (url === play) elapsed += 5040; });
  const result = await service.command("play", {...row,shuffle:true}, undefined, {source:"native"});
  assert.equal(result.ok, true);
  assert.equal(result.shuffleApplied, false);
  assert.deepEqual(endpoints(), [devices, play]);
});

function setup(handler, mode = "remote") {
  const calls = [];
  const api = {
    request: async (endpoint, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ endpoint, method: init.method ?? "GET", body });
      const data = await handler?.(endpoint, init, calls);
      return { status: 200, data: data ?? (endpoint === devices ? { devices: [phone, sdk, desktop] } : null) };
    },
  };
  const service = new PlaybackService(api, { spotifyDeviceName: "Spirit Sync", spotifyPlaybackMode: mode });
  return { service, calls, endpoints: () => calls.map(c => c.endpoint) };
}

test("a warm row selection uses one play call and preserves offsets, duplicates and context", async () => {
  const { service, calls, endpoints } = setup();
  await Promise.all([service.listDevices(), service.listDevices()]);
  await service.command("play", row);
  await service.command("play", { contextUri: row.contextUri, offsetPosition: 62, positionMs: 0 });
  assert.deepEqual(endpoints(), [devices, play, play]);
  assert.deepEqual(calls[1], { endpoint: play, method: "PUT", body: {
    context_uri: row.contextUri, offset: { uri: row.offsetUri }, position_ms: 0,
  } });
  assert.deepEqual(calls[2].body.offset, { position: 62 });
  assert.deepEqual(buildPlayBody({ uris: ["spotify:track:t1", "spotify:track:t2"] }),
    { uris: ["spotify:track:t1", "spotify:track:t2"] });
  for (const invalid of [
    { ...row, offsetPosition: 1 }, { ...row, uris: [row.offsetUri] },
    { offsetUri: row.offsetUri }, { ...row, offsetUri: "spotify:episode:bad" },
    { contextUri: "file:///local" }, { uris: [] }, { positionMs: -1 },
  ]) assert.throws(() => buildPlayBody(invalid), InputError);
});

test("shuffle follows the context, skips an already applied setting and never restarts on partial failure", async () => {
  const { service, endpoints } = setup(url => {
    if (url.startsWith("/me/player/shuffle?state=false")) throw new SpotifyApiError(403, "unavailable");
  });
  await service.command("play", { ...row, shuffle: true });
  await service.command("play", { ...row, shuffle: true });
  const result = await service.command("play", { ...row, shuffle: false });
  assert.ok(result.ok && !result.shuffleApplied);
  assert.deepEqual(endpoints(), [
    devices, play, "/me/player/shuffle?state=true&device_id=pc", play, play,
    "/me/player/shuffle?state=false&device_id=pc",
  ]);
});

test("only an unavailable target triggers a transfer and a single retry", async () => {
  let failed = false;
  const { service, calls, endpoints } = setup(url => {
    if (url === play && !failed) {
      failed = true;
      throw new SpotifyApiError(404, "no active device");
    }
  });
  assert.ok((await service.command("play", row)).transferred);
  assert.deepEqual(endpoints(), [devices, play, devices, "/me/player", play]);
  assert.deepEqual(calls[3].body, { device_ids: ["pc"], play: false });
  for (const code of [400, 403, 429, 503]) {
    const blocked = setup(url => { if (url === play) throw new SpotifyApiError(code, "blocked"); });
    await assert.rejects(blocked.service.command("play", row), { status: code });
    assert.deepEqual(blocked.endpoints(), [devices, play]);
  }
});

test("manual device choice and SDK modes are honored, including a disconnected choice", async () => {
  let available = true;
  const { service, endpoints } = setup(url => {
    if (url === devices && !available) return { devices: [desktop] };
  });
  await service.select("phone");
  await service.command("play", {});
  assert.equal(endpoints().at(-1), "/me/player/play?device_id=phone");
  available = false;
  await service.listDevices(true);
  await assert.rejects(service.command("play", {}), DeviceUnavailable);
  assert.equal(endpoints().at(-1), devices);
  await service.select("");
  await service.command("play", {});
  assert.equal(endpoints().at(-1), play);
  for (const mode of ["device", "auto"]) {
    const local = setup(undefined, mode);
    await local.service.command("play", {});
    assert.equal(local.endpoints().at(-1), "/me/player/play?device_id=sdk");
  }
});

test("stale native saves queued during an in-game selection cannot undo it", async () => {
  let began, release;
  const started = new Promise(resolve => { began = resolve; });
  const ready = new Promise(resolve => { release = resolve; });
  const { service, endpoints } = setup(async url => {
    if (url === play) { began(); await ready; }
  });
  const selected = service.command("play", row, undefined, { source: "ingame" });
  await started;
  const pause = service.command("pause", {}, undefined, { source: "native", stamp: "1" });
  release();
  await selected;
  assert.equal((await pause).ignored, true);
  assert.deepEqual(endpoints(), [devices, play]);
  await service.command("pause", {}, undefined, { source: "native", stamp: "900000000000000000" });
  assert.equal(endpoints().at(-1), "/me/player/pause?device_id=pc");
});

test("cancelled commands leave the queue usable, and rejected web play keeps native control", async () => {
  const { service, endpoints } = setup(url => { if (url === play) throw new SpotifyApiError(403, "blocked"); });
  await assert.rejects(service.command("play", row, undefined, { source: "ingame" }));
  const controller = new AbortController();
  const skipped = service.command("next", {}, controller.signal);
  controller.abort();
  await assert.rejects(skipped, { name: "AbortError" });
  await service.command("pause", {}, undefined, { source: "native", stamp: "1000" });
  assert.deepEqual(endpoints(), [devices, play, "/me/player/pause?device_id=pc"]);
});

test("status is shared by simultaneous callers and invalidated after a mutation", async () => {
  const { service, endpoints } = setup();
  await Promise.all([service.status(), service.status()]);
  await service.command("next", {});
  await service.status();
  assert.deepEqual(endpoints(), ["/me/player", devices, "/me/player/next?device_id=pc", "/me/player"]);
});

test("active desktop status keeps the next click fast even after a long track", async () => {
  const { service, endpoints } = setup(url => {
    if (url === "/me/player") return { device: desktop, shuffle_state: false, is_playing: true };
  });
  await service.status();
  await service.command("play", { ...row, shuffle: false });
  assert.deepEqual(endpoints(), ["/me/player", play]);
});

test("a stale desktop cannot override a manual target or a fresh disconnected-device list", async () => {
  let available = true;
  const { service, endpoints } = setup(url => {
    if (url === "/me/player") return { device: desktop, is_playing: true };
    if (url === devices) return { devices: available ? [desktop, phone] : [phone] };
  });
  await service.select("phone");
  await service.status();
  await service.command("play", row);
  assert.equal(endpoints().at(-1), "/me/player/play?device_id=phone");
  await service.select("pc");
  await service.status();
  available = false;
  await service.listDevices(true);
  await assert.rejects(service.command("play", row), DeviceUnavailable);
});

test("Automatic keeps the newest Connect target past the short playback cache", async t => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { service, endpoints } = setup(url => {
    if (url === devices) return {devices:[
      {...phone,is_active:true}, {...desktop,is_active:false,supports_volume:false},
    ]};
    if (url === "/me/player") return {device:{...desktop,supports_volume:true}};
  });
  await service.listDevices();
  now += 2000;
  await service.status();
  now += 11000;
  await service.command("volume", {volume:0});
  await service.command("pause", {});
  const result = await service.command("device", {deviceId:"pc",transfer:true}, undefined, web);
  assert.equal(result.transferred, false);
  assert.deepEqual(endpoints(), [devices, "/me/player", "/me/player/volume?volume_percent=0&device_id=pc",
    "/me/player/pause?device_id=pc", "/me/player"]);
  assert.deepEqual((await service.listDevices()).filter(d => d.is_active).map(d => d.id), ["pc"]);
});

test("late device and status replies cannot roll back a newer Connect observation", async () => {
  for (const delayed of [devices, "/me/player"]) {
    const gate = Promise.withResolvers();
    const { service, endpoints } = setup(async url => {
      if (url === delayed) await gate.promise;
      if (url === devices) return { devices: [{...phone,is_active:true}] };
      if (url === "/me/player") return { device: desktop };
    });
    const older = delayed === devices ? service.listDevices() : service.status();
    if (delayed === devices) await service.status();
    else await service.listDevices(true);
    gate.resolve();
    await older;
    const target = delayed === devices ? "pc" : "phone";
    await service.command("pause", {});
    assert.equal(endpoints().at(-1), "/me/player/pause?device_id=" + target);
    assert.deepEqual((await service.listDevices()).filter(d => d.is_active).map(d=>d.id), [target]);
  }
});

test("a pending Automatic command follows the explicitly refreshed directory", async () => {
  for (const available of [true, false]) {
    const started = Promise.withResolvers(), gate = Promise.withResolvers();
    const { service, endpoints } = setup(async (url, init, calls) => {
      if (url !== devices) return;
      if (calls.length > 1) return { devices: available ? [desktop] : [] };
      started.resolve();
      await gate.promise;
      return { devices: [{...phone, is_active:true}] };
    });
    const mute = service.command("volume", {volume:0}, undefined, web);
    await started.promise;
    await service.listDevices(true);
    gate.resolve();
    if (available) {
      await mute;
      assert.deepEqual(endpoints(), [devices, devices, "/me/player/volume?volume_percent=0&device_id=pc"]);
    } else {
      await assert.rejects(mute, DeviceUnavailable);
      assert.deepEqual(endpoints(), [devices, devices]);
    }
  }
});

test("a manual device refresh also updates volume support on the current receiver", async () => {
  let supported = false;
  const { service, endpoints } = setup(url => {
    if (url === "/me/player") return {device: {...desktop,supports_volume:true}};
    if (url === devices) return {devices: [{...desktop,supports_volume:supported}]};
  });
  await service.status();
  await service.listDevices(true);
  await assert.rejects(service.command("volume", {volume: 0}), VolumeUnavailable);
  supported = true;
  await service.listDevices(true);
  await service.command("volume", {volume: 0});
  assert.deepEqual(endpoints(), ["/me/player", devices, devices, "/me/player/volume?volume_percent=0&device_id=pc"]);
});

test("a direct transfer moves a pinned receiver and leaves Automatic following Connect", async () => {
  for (const pinned of [true, false]) {
    let active = "phone";
    const { service, endpoints } = setup((url, init) => {
      if (url === devices) return {devices: [phone,desktop].map(d => ({...d,is_active:d.id === active}))};
      if (url === "/me/player" && init.method === "PUT") active = JSON.parse(init.body).device_ids[0];
      else if (url === "/me/player") return {device: {...phone,is_active:true}};
    });
    if (pinned) await service.select("phone");
    await service.command("transfer", {deviceId:"pc", play:false}, undefined, web);
    assert.equal(service.selectedId, pinned ? "pc" : "");
    await service.command("pause", {});
    assert.equal(endpoints().at(-1), "/me/player/pause?device_id=pc");
    await service.status();
    await service.command("volume", {volume:0});
    assert.equal(endpoints().at(-1), "/me/player/volume?volume_percent=0&device_id=" + (pinned ? "pc" : "phone"));
  }
});
