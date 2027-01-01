import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBridge } from "../dist/app.js";
import { SpotifyApiError, SpotifyInviteRequired } from "../dist/spotify.js";

const song = id => ({
  uri: "spotify:track:" + id, name: "Song " + id, duration_ms: 60000,
  artists: [{ name: "Artist" }], album: { images: [{ url: "https://example.org/cover" }] },
});
const ok = { scope: "library", expiresAt: Date.now() + 3600000, accessToken: "stub" };
const items = [{ track: song(1) }, { track: song(2) }];
async function start(t, { reply, tokens = ok, writer = null, overrides = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spirit-bridge-"));
  const config = {
    host: "127.0.0.1", port: 0, scopes: ["library"], clientId: "test",
    nativeExportPath: path.join(dir, "selection.json"), spotifyDeviceName: "Spirit Sync",
    spotifyPlaybackMode: "remote", ...overrides,
  };
  const calls = [];
  const spotify = {
    getValidTokens: async () => tokens,
    disconnect: async () => { tokens = null; },
    buildAuthorizeUrl: () => "https://accounts.spotify.com/authorize",
    request: async (endpoint, init = {}) => {
      calls.push({ endpoint, init });
      const route = new URL(endpoint, "https://api.spotify.com");
      const custom = await reply?.(route, init);
      if (custom !== undefined) return { status: 200, data: custom };
      let data = null;
      switch (route.pathname) {
        case "/me/playlists": data = { items: [{ id: "one", name: "First" }], total: 1 }; break;
        case "/me/tracks": data = { items, total: items.length }; break;
        case "/me/player/devices": data = { devices: [{ id: "pc", type: "Computer", name: "Desktop" }] }; break;
        case "/playlists/one": data = { name: "First" }; break;
        case "/playlists/one/items": data = { items, total: items.length }; break;
      }
      return { status: data ? 200 : 204, data };
    },
  };
  const opened = [];
  const app = createBridge(config, spotify, writer, async destination => { opened.push(destination); });
  const server = app.listen(0, config.host);
  await once(server, "listening");
  config.port = server.address().port;
  const origin = "http://127.0.0.1:" + config.port;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  const get = (uri, headers = {}) => fetch(origin + uri, { headers });
  const post = (uri, body = {}, headers = {}) => fetch(origin + uri, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin, ...headers },
  });
  // Send browser-only metadata and alternate Host headers without changing
  // the network destination or following any redirect outside the fixture.
  const local = (uri, headers = {}, method = "GET", body) => new Promise((resolve, reject) => {
    const req = request({ hostname: config.host, port: config.port, method, path: uri, headers }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; });
      res.once("end", () => resolve({status:res.statusCode, headers:res.headers, text}));
      res.once("error", reject);
    });
    req.once("error", reject);
    req.end(body);
  });
  return { dir, config, calls, get, post, origin, spotify, opened, local };
}

test("explicit disconnect forgets pins and generated data once, then allows a fresh sign-in", async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let clears = 0, disconnects = 0, authorizations = 0;
  const writer = async () => ({changed:true, playlists:1, tracks:2});
  writer.clear = async () => { ++clears; started.resolve(); await release.promise; };
  const {post, get, local, config, spotify} = await start(t, {writer});
  const forget = spotify.disconnect;
  spotify.disconnect = async () => { ++disconnects; await forget(); };
  spotify.buildAuthorizeUrl = () => { ++authorizations; return "https://accounts.spotify.com/authorize"; };
  assert.equal((await post("/api/native-export", {source:"spotify:liked"})).status, 200);
  assert.equal((await (await get("/api/native-library")).json()).tracks, 2);
  const logout = post("/logout");
  await started.promise;
  const duplicate = post("/logout");
  const login = local("/login");
  assert.equal((await (await get("/api/status")).json()).authorizationReady, false);
  assert.equal((await get("/api/native-export/selection")).status, 401);
  assert.deepEqual((await (await get("/api/native-library")).json()).sources, []);
  assert.equal(authorizations, 0);
  release.resolve();
  for (const result of await Promise.all([logout, duplicate])) assert.deepEqual(await result.json(), {ok:true});
  assert.equal(disconnects, 1);
  assert.equal(clears, 1);
  await assert.rejects(readFile(config.nativeExportPath), {code:"ENOENT"});
  assert.equal((await login).status, 302);
  assert.equal(authorizations, 1);
});

test("only a deliberate disconnect requests cleanup and warns if generated files are protected", async t => {
  let clears = 0;
  const writer = async () => ({changed:false, playlists:1, tracks:2});
  writer.clear = async () => { ++clears; throw new Error("private file information"); };
  const {post, get, local, config} = await start(t, {writer, tokens:null});
  const pin = JSON.stringify({source:"spotify:liked"});
  await writeFile(config.nativeExportPath, pin);
  assert.equal((await post("/api/session/start")).status, 200);
  assert.equal((await post("/api/native-library/refresh")).status, 401);
  assert.equal((await get("/api/native-export/selection")).status, 401);
  assert.equal((await local("/auth/callback?error=access_denied")).status, 303);
  assert.equal((await post("/logout", {}, {origin:"https://external.invalid"})).status, 403);
  assert.equal(await readFile(config.nativeExportPath, "utf8"), pin);
  assert.equal(clears, 0);
  const result = await (await post("/logout")).json();
  assert.equal(result.ok, true);
  assert.match(result.warning, /generated titles and artwork/);
  assert.doesNotMatch(result.warning, /private file information/);
  await assert.rejects(readFile(config.nativeExportPath), {code:"ENOENT"});
  assert.equal(clears, 1);
});

test("disconnect does not remove unrelated data at the configured preference path", async t => {
  const {post, config} = await start(t);
  const original = JSON.stringify({source:"spotify:liked", unrelated:"kept"});
  await writeFile(config.nativeExportPath, original);
  const result = await (await post("/logout")).json();
  assert.equal(result.ok, true);
  assert.match(result.warning, /Custom pins/);
  assert.equal(await readFile(config.nativeExportPath, "utf8"), original);
});

test("disconnect reports failed credential removal and can retry after a write failure", async t => {
  const {post, spotify} = await start(t);
  const disconnect = spotify.disconnect;
  spotify.disconnect = async () => { throw new Error("private token path"); };
  const failed = await post("/logout");
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /private token path/);
  spotify.disconnect = disconnect;
  assert.deepEqual(await (await post("/logout")).json(), {ok:true});
});

test("a partial grant prompts for new permissions before polling playback", async t => {
  const { get, calls } = await start(t, { tokens: { ...ok, scope: "legacy" }, overrides:{ spotifyPlaybackMode:"device" } });
  for (const path of ["/api/status", "/api/now-playing"]) {
    const response = await get(path);
    assert.equal(response.status, 200);
    const auth = await response.json();
    assert.equal(auth.connected, true);
    assert.equal(auth.authorizationReady, false);
    assert.deepEqual(auth.missingScopes, ["library"]);
    if (path === "/api/status") assert.equal(auth.playback, null);
    else assert.equal(auth.playback.isPlaying, false);
  }
  assert.equal(calls.length, 0);
  const token = await get("/api/token");
  assert.equal(token.status, 403);
  assert.deepEqual(await token.json(), { error:"reauthorization_required" });
});

test("loopback checks precede credentials, JSON parsing and route matching", async t => {
  const { local, origin, spotify, calls } = await start(t);
  let reads = 0;
  spotify.getValidTokens = async () => { ++reads; return ok; };
  const host = new URL(origin).host;
  for (const headers of [
    { host:"external.invalid", "x-forwarded-host":host },
    { host:"127.0.0.1" }, { host:host.replace("127.0.0.1","localhost") },
    { origin:"null" }, { origin:origin + ".invalid" }, { origin:"http://127.0.0.1:2" },
    { "sec-fetch-site":"same-site" }, { "sec-fetch-site":"cross-site" },
    { referer:"http://127.0.0.1:2/" }, { referer:origin + "@external.invalid/" },
  ]) {
    const result = await local("/API/ToKen/", headers);
    assert.equal(result.status, 403);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(result.headers["access-control-allow-origin"], undefined);
    assert.doesNotMatch(result.text, /stub|external\.invalid/);
  }
  for (const path of ["/api/status", "/Api/Player/Devices", "/api/native-export/selection"])
    assert.equal((await local(path, { "sec-fetch-site":"same-site" })).status, 403);
  const outside = {origin:"https://external.invalid", "content-type":"application/json"};
  assert.equal((await local("/api/player/play", outside, "POST", "{invalid")).status, 403);
  assert.equal((await local("/logout", outside, "POST", "{}")).status, 403);
  assert.equal((await local("/api/token", outside, "OPTIONS")).status, 403);
  assert.equal(reads, 0);
  assert.deepEqual(calls, []);
});

test("only same-origin SDK fetches and local clients can read the token", async t => {
  const { local, origin, spotify } = await start(t, { overrides:{ spotifyPlaybackMode:"device" } });
  let reads = 0;
  spotify.getValidTokens = async () => { ++reads; return {...ok,refreshToken:"private-refresh"}; };
  for (const headers of [
    { "sec-fetch-site":"none" },
    { "sec-fetch-mode":"navigate", "sec-fetch-dest":"document" },
    { "sec-fetch-mode":"no-cors" },
    { "sec-fetch-dest":"image" }, { "sec-fetch-dest":"script" }, { "sec-fetch-dest":"iframe" },
  ]) assert.equal((await local("/api/token", headers)).status, 403);
  assert.equal((await local("/api/token", {}, "HEAD")).status, 403);
  assert.equal(reads, 0);
  for (const headers of [{}, {origin,referer:origin + "/spirit-sync",
    "sec-fetch-site":"same-origin","sec-fetch-dest":"empty","sec-fetch-mode":"same-origin"}]) {
    const reply = await local("/api/token", headers);
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.text), {accessToken:ok.accessToken, expiresAt:ok.expiresAt});
    assert.equal(reply.headers.etag, undefined);
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
    assert.equal(reply.headers["referrer-policy"], "no-referrer");
  }
  assert.equal(reads, 2);
  const cef = { "sec-fetch-site":"cross-site", "sec-fetch-mode":"navigate", "sec-fetch-dest":"document" };
  assert.equal((await local("/spirit-sync", cef)).status, 200);
});

test("the browser can only start a local sign-in and return through its own one-time callback", async t => {
  const { local, spotify } = await start(t);
  const top = { "sec-fetch-mode":"navigate", "sec-fetch-dest":"document" };
  const foreign = { ...top, "sec-fetch-site":"cross-site" };
  for (const route of ["/login", "/SETUP", "/spirit-sync-setup/"]) {
    assert.equal((await local(route, foreign)).status, 403);
    assert.equal((await local(route, { "sec-purpose":"prefetch" })).status, 403);
    assert.equal((await local(route, {}, "HEAD")).status, 403);
  }
  const login = await local("/login?from=game", {...top, "sec-fetch-site":"none"});
  assert.equal(login.status, 302);
  const cookie = login.headers["set-cookie"][0].split(";")[0];
  const callback = "/auth/callback?code=private-code&state=" + cookie.split("=")[1];
  let exchanged = 0;
  spotify.exchangeCodeForTokens = async () => { ++exchanged; return ok; };
  for (const headers of [
    {origin:"https://external.invalid"}, {"sec-fetch-dest":"iframe"}, {"sec-fetch-dest":"image"},
    {"sec-fetch-mode":"no-cors"}, {"purpose":"prefetch"},
  ]) assert.equal((await local(callback, {...foreign, cookie, ...headers})).status, 403);
  assert.equal((await local(callback, {...foreign, cookie}, "HEAD")).status, 403);
  assert.equal(exchanged, 0);
  const result = await local(callback, {...foreign, cookie, origin:"https://accounts.spotify.com"});
  assert.equal(result.status, 303);
  assert.equal(result.headers.location, "/auth/result/connected?from=game");
  assert.equal(result.headers["cache-control"], "no-store");
  assert.doesNotMatch(result.text, /private-code|state=/);
  assert.equal(exchanged, 1);
});

test("browser buttons open only fixed destinations on an explicit same-origin request", async t => {
  const { get, post, local, opened, origin } = await start(t);
  const config = await (await get("/api/config")).json();
  const pkg = JSON.parse(await readFile(new URL("../package.json",import.meta.url), "utf8"));
  assert.equal(config.version, pkg.version);
  assert.equal(config.clientId, undefined);
  assert.equal(config.tokenStorePath, undefined);
  const links = {
    "/api/open-dashboard":"https://developer.spotify.com/dashboard",
    "/api/open-releases":"https://github.com/EagleBearerYS/Spirit-Sync/releases/latest",
    "/api/open-login":origin + "/login?from=game",
  };
  for (const url of Object.keys(links)) {
    assert.equal((await post(url, {}, { origin:"https://external.invalid" })).status, 403);
    assert.equal((await local(url, {"content-type":"application/json"}, "POST", "{}")).status, 403);
    assert.equal((await post(url, {url:"https://external.invalid/"})).status, 400);
    assert.equal((await get(url)).status, 404);
  }
  assert.deepEqual(opened, []);
  for (const url of Object.keys(links)) assert.deepEqual(await (await post(url)).json(), {ok:true});
  assert.deepEqual(opened, Object.values(links));
});

test("neither an upstream error nor an unknown callback path echoes sensitive details", async t => {
  const { get } = await start(t, { reply: () => { throw new SpotifyApiError(403, "private-grant-value"); } });
  const result = await get("/api/status");
  assert.equal(result.status, 403);
  assert.doesNotMatch(await result.text(), /private-grant-value/);
  const unknown = await get("/auth/callback/private-code");
  assert.equal(unknown.status, 404);
  assert.doesNotMatch(await unknown.text(), /private-code/);
});

test("a game sign-in is single-use and returns to a quiet confirmation page", async t => {
  const { origin, spotify, calls, post } = await start(t);
  const exchanges = [];
  const begin = async (from = "?from=game") => {
    const login = await fetch(origin + "/login" + from, { redirect:"manual" });
    assert.equal(login.headers.get("cache-control"), "no-store");
    const cookies = login.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    assert.match(cookies[0], /HttpOnly; SameSite=Lax/);
    const cookie = cookies[0].split(";")[0];
    const state = cookie.split("=")[1];
    const callback = params => fetch(origin + "/auth/callback?state=" + state + "&" + params,
      { redirect:"manual", headers:{ cookie, "sec-fetch-site":"cross-site" } });
    return { state, callback };
  };
  spotify.exchangeCodeForTokens = async (code, verifier) => {
    assert.ok(verifier.length >= 43);
    exchanges.push(code);
    if (code === "failure") throw new Error("private-error");
    return code === "partial" ? { ...ok, scope:"" } : ok;
  };
  const check = async (reply, result, text) => {
    assert.equal(reply.status, 303);
    const target = reply.headers.get("location");
    assert.ok(target.startsWith("/auth/result/" + result));
    assert.doesNotMatch(target, /code=|state=|verifier/);
    const response = await fetch(origin + target);
    const html = await response.text();
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(html, text);
    assert.doesNotMatch(html, /private-error|attempt-code|private-reason|<script/);
    return html;
  };
  const { state, callback } = await begin();
  const wrongBrowser = await fetch(origin + "/auth/callback?state=" + state + "&code=test", { redirect:"manual" });
  await check(wrongBrowser, "expired", /Start sign-in again/);
  const result = await callback("code=attempt-code");
  const html = await check(result, "connected", /Return to Spirit City/);
  assert.doesNotMatch(html, /\/login/);
  assert.equal(calls.filter(row => row.init.method).length, 0);
  await check(await callback("code=attempt-code"), "expired", /Start sign-in again/);
  const cancelled = await check(await (await begin()).callback("error=access_denied&error_description=private-reason"),
    "cancelled", /Sign-in cancelled/);
  assert.match(cancelled, /href="\/login\?from=game"/);
  await check(await (await begin()).callback("code=failure"), "failed", /Couldn’t connect/);
  await check(await (await begin()).callback("code=partial"), "permissions", /Allow access/);
  assert.equal((await (await begin("")).callback("code=browser")).headers.get("location"), "/");
  const pending = await begin();
  spotify.disconnect = async () => {};
  assert.equal((await post("/logout")).status, 200);
  await check(await pending.callback("code=late"), "expired", /Start sign-in again/);
  assert.deepEqual(exchanges, ["attempt-code", "failure", "partial", "browser"]);
});

test("game sign-in reports pending, cancellation, invite and retry without exposing authorization data", async t => {
  const { origin, get, post, spotify, calls } = await start(t, { tokens: null });
  const status = async () => {
    const result = await get("/api/status");
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.doesNotMatch(JSON.stringify(body), /spotify_state|verifier|private|token|code=/i);
    return body;
  };
  const begin = async () => {
    const login = await fetch(origin + "/login?from=game", { redirect: "manual" });
    const cookie = login.headers.getSetCookie()[0].split(";")[0];
    assert.equal((await status()).signInOutcome, "pending");
    return async params => {
      const response = await fetch(origin + "/auth/callback?state=" + cookie.split("=")[1] + "&" + params,
        { redirect: "manual", headers: { cookie } });
      return response.headers.get("location");
    };
  };
  assert.equal((await status()).signInOutcome, undefined);
  const older = await begin(), current = await begin();
  await older("error=access_denied");
  assert.equal((await status()).signInOutcome, "pending");
  await current("error=access_denied");
  assert.equal((await status()).signInOutcome, "cancelled");
  spotify.exchangeCodeForTokens = async () => { throw new SpotifyInviteRequired(); };
  const result = await (await begin())("code=private");
  assert.equal(result, "/auth/result/invite?from=game");
  const html = await (await get(result)).text();
  assert.match(html, /Try another account/);
  assert.doesNotMatch(html, /dashboard|Client ID|private|<script/i);
  assert.equal((await status()).signInOutcome, "invite");
  assert.equal((await status()).connected, false);
  assert.equal(calls.length, 0);
  spotify.exchangeCodeForTokens = async () => ({ ...ok, scope: "" });
  await (await begin())("code=partial");
  assert.equal((await status()).signInOutcome, "permissions");
  spotify.exchangeCodeForTokens = async () => { spotify.getValidTokens = async () => ok; return ok; };
  assert.equal(await (await begin())("code=valid"), "/auth/result/connected?from=game");
  assert.equal((await status()).signInOutcome, undefined);
  assert.equal((await status()).authorizationReady, true);
  assert.ok(calls.every(call => !call.init.method || call.init.method === "GET"));
  await post("/logout");
  assert.equal((await status()).signInOutcome, undefined);
});

test("a revoked invitation stays distinct from playlist and device restrictions during reauthorization", async t => {
  const { get, origin } = await start(t, { reply: () => { throw new SpotifyInviteRequired(); } });
  for (const path of ["/api/status", "/api/player/devices", "/api/music/home"]) {
    const reply = await get(path);
    assert.equal(reply.status, 412, path);
    assert.equal((await reply.json()).code, "spotify_invite_required");
  }
  await fetch(origin + "/login?from=game", { redirect: "manual" });
  const session = await (await get("/api/status")).json();
  assert.equal(session.signInOutcome, "pending");
  assert.equal(session.authorizationReady, false);
});

test("default Connect mode never reads or exposes bearer credentials to local pages", async t => {
  const { get, local, spotify } = await start(t);
  let reads = 0;
  spotify.getValidTokens = async () => { ++reads; return ok; };
  const token = await get("/api/token");
  assert.equal(token.status, 403);
  assert.deepEqual(await token.json(), { error:"sdk_disabled" });
  assert.equal(reads, 0);
  const status = await get("/api/status");
  assert.equal(status.status, 200);
  const auth = await status.json();
  assert.equal(auth.authorizationReady, true);
  assert.ok(!Object.hasOwn(auth, "accessToken"));
  const native = {"content-type":"application/json", "x-spirit-sync-source":"native","x-spirit-sync-save":"1"};
  assert.equal((await local("/api/player/pause", native, "POST", "{}")).status, 200);
});

test("in-game pages, health and local-only SDK and command endpoints", async t => {
  const { get, post, origin, calls } = await start(t, { overrides:{ spotifyPlaybackMode:"auto" } });
  assert.equal((await (await get("/api/health")).json()).protocol, 2);
  for (const uri of ["/", "/spirit-sync", "/ingame"]) assert.match(await (await get(uri)).text(), /music\.js/);
  for (const uri of ["/music.js", "/music.css", "/export.js", "/native-export", "/player"])
    assert.equal((await get(uri)).status, 200);
  const token = await get("/api/token");
  assert.equal(token.headers.get("cache-control"), "no-store");
  assert.equal((await token.json()).accessToken, "stub");
  assert.equal((await get("/api/token", { origin: "https://example.org" })).status, 403);
  assert.equal((await post("/api/player/play", {}, { origin: "null" })).status, 403);
  assert.equal((await post("/api/player/play", {}, { "content-type": "text/plain" })).status, 415);
  const bad = await fetch(origin + "/api/player/play", {
    method: "POST", body: '{"password":', headers: { "content-type": "application/json" },
  });
  assert.equal(bad.status, 400);
  assert.doesNotMatch(await bad.text(), /password/);
  assert.equal(calls.length, 0);
});

test("the desktop deep-link opener rejects foreign origins and unrecognized paths", async t => {
  const { post, calls } = await start(t);
  for (const uri of ["file:///C:/", "https://example.com", "spotify:track:a&b",
    "spotify:playlist:../a", "spotify:track:name with spaces", "spotify:track:abc?play=1", "spotify:queue"])
    assert.equal((await post("/api/open-spotify", {uri})).status, 400);
  assert.equal((await post("/api/open-spotify", {uri:"spotify:liked"}, {origin:"null"})).status, 403);
  assert.equal(calls.length, 0);
});

for (const initial of [true, false]) {
  test("device choice preserves a " + (initial ? "playing" : "paused") + " session and commits only on success", async t => {
    let fail = true, receiver = "phone", playing = initial;
    const devices = () => [
      {id:"phone",type:"Smartphone",is_active:receiver === "phone"},
      {id:"pc",type:"Computer",is_active:receiver === "pc"},
    ];
    const { get, post, calls } = await start(t, { reply: (route, init) => {
      if (route.pathname === "/me/player/devices") return {devices:devices()};
      if (route.pathname === "/me/player") {
        if (!init.method || init.method === "GET")
          return {device:devices().find(d => d.is_active), is_playing:playing, item:song(1), progress_ms:23000};
        assert.equal(init.method,"PUT");
        const body = JSON.parse(init.body);
        assert.deepEqual(body, {device_ids:["pc"],play:initial});
        if (fail) throw new SpotifyApiError(404,"gone");
        receiver = body.device_ids[0];
        playing = body.play;
      }
    }});
    const change = () => post("/api/player/device", {deviceId:"pc",transfer:true},
      {"x-spirit-sync-source":"ingame"});
    assert.equal((await change()).status,409);
    assert.equal((await (await get("/api/player/devices")).json()).selectedId, "");
    fail = false;
    assert.deepEqual(await (await change()).json(), {ok:true,selectedId:"pc",deviceId:"pc",transferred:true});
    assert.equal((await (await get("/api/player/devices")).json()).selectedId,"pc");
    assert.equal(receiver,"pc");
    assert.equal(playing,initial);
    assert.equal((await post("/api/player/pause")).status,200);
    assert.deepEqual(calls.filter(c => c.init.method && c.init.method !== "GET").map(c => c.endpoint),
      ["/me/player","/me/player","/me/player/pause?device_id=pc"]);
  });
}

test("unsupported volume reports actionable feedback without sending a control", async t => {
  const { post, calls } = await start(t, { reply: route => route.pathname === "/me/player/devices"
    ? {devices:[{id:"dev",type:"Computer",supports_volume:false}]} : undefined });
  const res = await post("/api/player/volume", {volume:30});
  assert.equal(res.status, 422);
  assert.match((await res.json()).error, /another device/);
  assert.equal(calls.length, 1);
});

test("session start skips offline writer with valid tokens and lets the live library open before the writer finishes", async t => {
  let release, started;
  const built = new Promise(resolve => { release = resolve; });
  const preparing = new Promise(resolve => { started = resolve; });
  const writes = [];
  const { get, post, calls } = await start(t, { writer: async lists => {
    writes.push(lists);
    if (!lists.length) throw new Error("unnecessary offline initialization");
    started();
    return built;
  } });
  const auth = await (await post("/api/session/start")).json();
  assert.equal(auth.authorizationReady, true);
  await preparing;
  assert.equal((await (await get("/api/native-library")).json()).state, "updating");
  assert.equal((await (await get("/api/music/home")).json()).collections[0].name, "First");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].map(p => p.source), ["spotify:liked", "spotify:playlist:one"]);
  assert.equal(calls.filter(c => c.endpoint.startsWith("/me/playlists")).length, 1);
  assert.ok(calls.every(c => !c.init.method), "startup must not change playback");
  release({ changed: true, playlists: 2, tracks: 4 });
});

test("a disconnected first start requests one safe offline fallback and never prompts for a playlist", async t => {
  const writes = [];
  const { post, get, calls } = await start(t, { tokens: null, overrides:{ spotifyPlaybackMode:"device" }, writer: async lists => {
    writes.push(lists);
    return { changed: true, playlists: 1, tracks: 12, generic: true };
  } });
  await Promise.all([post("/api/session/start"), post("/api/session/start")]);
  assert.deepEqual(writes, [[]]);
  assert.equal(calls.length, 0);
  assert.equal((await (await get("/api/native-library")).json()).state, "offline");
  assert.equal((await post("/api/native-export", { source: "spotify:liked" })).status, 401);
  assert.equal((await get("/api/token")).status, 401);
});

test("a library pin takes effect without restarting and failure retains the previous choice", async t => {
  let writes = 0;
  const { post, get } = await start(t, {
    writer: async lists => {
      writes++;
      return { changed: true, playlists: lists.length, tracks: 4 };
    },
    reply: url => {
      if (url.pathname.startsWith("/playlists/blocked")) throw new SpotifyApiError(403, "private");
      if (url.pathname.startsWith("/playlists/unavailable")) throw new SpotifyApiError(429, "slow down", 7);
    },
  });
  const config = { sources: ["spotify:liked", "spotify:playlist:one"], limit: 500 };
  const saved = await (await post("/api/native-export", config)).json();
  assert.deepEqual(saved.sources, config.sources);
  assert.equal(saved.limit, 500);
  assert.equal((await post("/api/native-export", { sources: ["spotify:playlist:blocked"] })).status, 422);
  const throttled = await post("/api/native-export", { source: "spotify:playlist:unavailable" });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get("retry-after"), "7");
  assert.equal((await post("/api/native-export", { source: "../invalid" })).status, 400);
  assert.equal(writes, 1);
  assert.deepEqual(await (await get("/api/native-export/selection")).json(), saved);
  assert.equal((await (await post("/api/native-export", { automatic: true })).json()).configured, false);
  assert.equal(writes, 2);
});

test("paginated Spotify data keeps original offsets through missing and unplayable entries", async t => {
  const { get, post, calls } = await start(t, { reply: url => {
    if (url.pathname === "/playlists/one/items") return {
      items: [null, { item: song(2) }, { item: { ...song(3), is_playable: false } }, { item: song(2) }],
      next: "more", total: 150,
    };
    if (url.pathname === "/search") {
      assert.equal(url.searchParams.get("q"), "quiet & calm?");
      return {
        tracks: { items: [null, song(1)], next: "next" },
        playlists: { items: [null, { id: "one", name: "First" }] },
        albums: { items: [{ id: "album", artists: [{ name: "test artist" }], name: "Album" }] },
      };
    }
  } });
  const route = "/api/music/tracks?source=spotify:playlist:one&offset=50";
  const page = await (await get(route)).json();
  assert.deepEqual(page.tracks.map(row => row.contextPosition), [51, 53]);
  assert.equal(page.next, 54);
  assert.equal(page.total, 150);
  assert.deepEqual(await (await get(route)).json(), page);
  assert.equal(calls.length, 1);
  assert.equal((await post("/api/music/refresh")).status, 200);
  assert.deepEqual(await (await get(route)).json(), page);
  assert.equal(calls.length, 2);
  const search = await (await get("/api/music/search?q=quiet%20%26%20calm%3F")).json();
  assert.equal(search.tracks.length, 1);
  assert.equal(search.playlists[0].source, "spotify:playlist:one");
  assert.equal(search.albums[0].owner, "test artist");
  assert.equal(search.next, 10);
  assert.equal((await get(route + "x")).status, 400);
  assert.equal((await get("/api/music/tracks?source=file:bad")).status, 400);
});

test("normal web and native requests use one player queue with ownership timestamps", async t => {
  const { calls, post } = await start(t);
  const selected = await post("/api/player/play", {
    contextUri: "spotify:playlist:one", offsetUri: "spotify:track:2",
  }, { "x-spirit-sync-source": "ingame" });
  assert.equal(selected.status, 200);
  const ignored = await post("/api/player/pause", {}, {
    "x-spirit-sync-source": "native", "x-spirit-sync-save": "100",
  });
  assert.equal((await ignored.json()).ignored, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].endpoint, "/me/player/play?device_id=pc");
  assert.equal(JSON.parse(calls[1].init.body).offset.uri, "spotify:track:2");
});


test("first-time Custom help returns only the generated folder, on demand and on this origin", async t => {
  let linked = false, pause;
  const writer = async () => {
    if (pause) {
      pause.started.resolve();
      await pause.finish.promise;
    }
    return { changed:false, playlists:1, folders:2, tracks:2, customFolderLinked:linked };
  };
  writer.customFolder = String.raw`C:\My Games\SpiritSync\CustomAudio\Spotify`;
  const { get, post, local, config, calls } = await start(t, { writer });
  const target = "/api/native-library/folder";
  assert.equal((await post(target)).status, 409);
  const pin = await (await post("/api/native-library/pin", {source:"spotify:liked"})).json();
  assert.equal(pin.library.customFolderLinked, false);
  assert.match(pin.library.message, /Choose the Spirit Sync folder once/);
  assert.equal((await readFile(config.nativeExportPath, "utf8")).includes("customFolder"), false);
  for (const api of ["/api/native-library", "/api/native-export/selection", "/api/native-export?first=1"]) {
    const data = await (await get(api)).json();
    assert.equal((data.library ?? data).customFolderLinked, false);
    assert.equal(JSON.stringify(data).includes("My Games"), false);
  }
  assert.equal((await get(target)).status, 404);
  assert.equal((await local(target, { "content-type":"application/json" }, "POST", "{}")).status, 403);
  assert.equal((await post(target, {}, {origin:"https://example.org"})).status, 403);
  const reply = await post(target, { folder:"C:\\unrelated" });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("cache-control"), "no-store");
  assert.deepEqual(await reply.json(), {folder:writer.customFolder});
  linked = true;
  pause = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
  const refresh = post("/api/native-library/refresh");
  await pause.started.promise;
  try {
    const selection = await (await get("/api/native-export/selection")).json();
    assert.equal(selection.customFolderPending, true);
    assert.equal("customFolderLinked" in selection, false);
    assert.equal((await post(target)).status, 409);
  } finally { pause.finish.resolve(); pause = null; }
  const status = await (await refresh).json();
  assert.equal(status.customFolderLinked, true);
  assert.doesNotMatch(status.message, /Choose the Spirit Sync folder/);
  assert.equal((await post(target)).status, 409);
  linked = undefined; // A standalone writer does not know the game's setting.
  await post("/api/native-library/refresh");
  assert.equal("customFolderLinked" in await (await get("/api/native-export/selection")).json(), false);
  assert.equal((await post(target)).status, 409);
  assert.equal(calls.some(c => c.init.method && c.init.method !== "GET"), false);
  await post("/logout");
  assert.equal((await post(target)).status, 401);
});

test("Custom detects a one-time folder link without refreshing or leaking a previous session", async t => {
  const checks = [];
  let stopped = 0, writes = 0;
  const writer = async () => {
    writes++;
    return { changed: false, playlists: 1, tracks: 2, customFolderLinked: false };
  };
  writer.customFolder = "local-folder";
  writer.clear = async () => {};
  writer.watchFolder = linked => { checks.push(linked); return () => { stopped++; }; };
  const { post, get, calls } = await start(t, { writer });
  const target = "/api/native-library/folder";
  await post("/api/native-library/pin", { source:"spotify:liked" });
  assert.equal(checks.length, 0);
  const before = calls.length;
  await post(target);
  await post(target);
  assert.equal(stopped, 1);
  checks[0]();
  assert.equal((await (await get("/api/native-library")).json()).customFolderLinked, false);
  checks[1]();
  assert.equal(stopped, 2);
  assert.equal(writes, 1);
  assert.equal(calls.length, before);
  assert.equal((await (await get("/api/native-export/selection")).json()).customFolderLinked, true);
  assert.equal((await post(target)).status, 409);
  const status = await (await get("/api/status")).json();
  assert.equal(status.customFolderLinked, true);
  assert.equal(JSON.stringify(status).includes("local-folder"), false);
  assert.equal("customFolderLinked" in await (await get("/api/now-playing")).json(), false);
  await post("/api/native-library/refresh");
  await post(target);
  await post("/logout");
  assert.equal(stopped, 3);
  checks[2]();
  assert.equal("customFolderLinked" in await (await get("/api/native-library")).json(), false);
  assert.equal("customFolderLinked" in await (await get("/api/status")).json(), false);
});

test("concurrent pins keep existing selections, fetch only new metadata and remain manageable outside the playlist list", async t => {
  const writes = [];
  const { post, get, calls } = await start(t, {
    writer: async lists => {
      writes.push(lists.map(list => list.source));
      return { changed: true, playlists: lists.length, tracks: 4 };
    },
    reply(url) {
      if (url.pathname === "/albums/A") return { name: "Outside album", total_tracks: 2 };
      if (url.pathname === "/albums/A/tracks") return { items: [song(4), song(5)], total: 2 };
      if (url.pathname === "/playlists/B") return { name: "Outside playlist" };
      if (url.pathname === "/playlists/B/items") return { items };
    },
  });
  await post("/api/native-export", { source: "spotify:liked", limit: 200 });
  const target = "/api/native-library/pin";
  const a = "spotify:album:A", b = "spotify:playlist:B";
  const pins = await Promise.all([post(target, { source: a }), post(target, { source: b })]);
  assert.ok(pins.every(reply => reply.status === 200));
  const same = await (await post(target, { source: a })).json();
  assert.equal(same.library.state, "ready");
  assert.equal(same.selection.limit, 200);
  assert.deepEqual(new Set(same.selection.sources), new Set(["spotify:liked", a, b]));
  assert.equal(same.selection.sources.length, 3);
  assert.equal(writes.at(-1).length, 3);
  assert.equal(calls.filter(c => c.endpoint.startsWith("/me/tracks")).length, 1);
  assert.equal(calls.filter(c => c.endpoint.startsWith("/albums/A/tracks")).length, 1);
  assert.equal((await post(target, { source: "auto" })).status, 400);
  const manager = await (await get("/api/native-export")).json();
  assert.equal(manager.options.find(o => o.source === a).name, "Outside album");
  assert.equal(manager.options.find(o => o.source === b).name, "Outside playlist");
});

test("Custom settings open in one playlist page, reuse cached choices, and resume beyond playlist 500", async t => {
  const { get, post, calls } = await start(t, { reply: url => {
    if (url.pathname !== "/me/playlists") return;
    const offset = Number(url.searchParams.get("offset"));
    return { items: Array.from({ length: Math.min(50, 507 - offset) },
      (_, i) => ({id: String(i+offset), name:"Playlist " + (i+offset+1)})),
      limit:50, next:offset<500 ? "next" : null, total:507 };
  } });
  const list = () => calls.filter(c => c.endpoint.startsWith("/me/playlists")).length;
  const open = async () => (await get("/api/native-export?first=1")).json();
  const page = await open();
  assert.equal(page.next, 50);
  assert.equal(page.options.length, 52);
  assert.deepEqual(await open(), page);
  assert.equal(list(),1);
  const last = await (await get("/api/music/home?offset=500")).json();
  assert.equal(last.collections.at(-1).name,"Playlist 507");
  assert.equal(last.next, null);
  await post("/api/music/refresh", {});
  await open();
  assert.equal(list(),3);
});

test("first-run setup fills only an empty local Client ID and works without restarting", async t => {
  const { dir, config, calls, get, post, origin } = await start(t, { tokens: null, overrides: { clientId: "" } });
  assert.equal((await (await get("/api/config")).json()).canConfigureClient, false);
  const file = path.join(dir, "spirit-sync.env");
  const text = '# comment\r\nPORT=8012\r\nClientID="" # public\r\nSpotifyDeviceName="PC"\r\n';
  await writeFile(file, text);
  config.clientSetupPath = file;
  assert.equal((await (await get("/api/config")).json()).canConfigureClient, true);
  const invalid = await post("/api/setup/client", { clientId: "bad\nPORT=1" });
  assert.equal(invalid.status, 400);
  assert.equal(await readFile(file, "utf8"), text);
  const value = "0123456789abcdef";
  const absentOrigin = await fetch(origin + "/api/setup/client", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: value }),
  });
  assert.equal(absentOrigin.status, 403);
  const saved = await post("/api/setup/client", { clientId: value, path: "../wrong", secret: "ignore" });
  assert.equal(saved.status, 200);
  assert.equal(await readFile(file, "utf8"), text.replace('ClientID=""', 'ClientID="' + value + '"'));
  assert.equal((await (await get("/api/config")).json()).hasClientId, true);
  assert.equal((await post("/api/setup/client", { clientId: "differentclient123" })).status, 400);
  assert.equal(config.clientId, value);
  assert.equal(calls.length, 0);
});
