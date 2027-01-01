import test from "node:test";
import assert from "node:assert/strict";
import { SpotifyClient } from "../dist/spotify.js";
import { TokenStore } from "../dist/tokenStore.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const good = {
  accessToken: "old", refreshToken: "refresh", tokenType: "Bearer", scope: "library play",
  expiresAt: Date.now() + 600000,
};
const renewed = { access_token: "new", token_type: "Bearer", expires_in: 3600 };
const tokenUrl = "https://accounts.spotify.com/api/token";
const config = {
  clientId: "stub", scopes: ["library", "play"], redirectUri: "http://127.0.0.1:8012/auth/callback",
};
function fake(t, request, tokens = good) {
  const calls = [];
  const store = {
    value: tokens, writes: 0,
    async read() { return this.value; },
    async write(next) { this.writes++; this.value = next; },
    async clear() { this.value = null; },
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return request(url, options);
  });
  return { api: new SpotifyClient(config, store), store, calls };
}

test("interactive sign-in requests consent, using only the PKCE challenge in the browser", t => {
  const { api, calls } = fake(t, () => { throw new Error("Unexpected network request"); });
  const url = new URL(api.buildAuthorizeUrl("state-value", "challenge-value"));
  assert.equal(url.origin + url.pathname, "https://accounts.spotify.com/authorize");
  assert.equal(url.searchParams.get("show_dialog"), "true");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), "challenge-value");
  assert.equal(url.searchParams.get("state"), "state-value");
  assert.equal(url.searchParams.get("redirect_uri"), config.redirectUri);
  assert.equal(url.searchParams.has("client_secret"), false);
  assert.equal(url.searchParams.has("code_verifier"), false);
  assert.equal(calls.length, 0);
});

test("token exchange, refresh and API calls refuse redirects and discard private error text", async t => {
  const { api, calls, store } = fake(t, (url, options) => {
    assert.equal(options.redirect, "error");
    if (url === tokenUrl && options.body.get("grant_type") === "authorization_code")
      return Response.json({error:"invalid_request",error_description:"private-sentinel"}, {status:400});
    if (url === tokenUrl) return new Response("private-sentinel", {status: 403});
    return Response.json({error:{message:"private-sentinel"}}, {status:403});
  });
  const safe = status => error => error.status === status && !error.message.includes("private-sentinel");
  await assert.rejects(api.exchangeCodeForTokens("code", "verifier"), safe(400));
  await assert.rejects(api.request("/me/player"), safe(403));
  store.value = {...good,expiresAt:0};
  await assert.rejects(api.getValidTokens(), safe(403));
  assert.equal(calls.length, 3);
  assert.equal(store.writes, 0);
});

test("simultaneous client, player and library reads refresh once, keeping the previous scopes", async t => {
  const { api, store, calls } = fake(t, async (url, options) => {
    assert.equal(url, tokenUrl);
    assert.equal(options.body.get("grant_type"), "refresh_token");
    assert.equal(options.body.get("refresh_token"), good.refreshToken);
    return Response.json(renewed);
  }, { ...good, expiresAt: 0 });
  const tokens = await Promise.all(Array.from({ length: 16 }, () => api.getValidTokens()));
  assert.ok(tokens.every(token => token.accessToken === "new" && token.scope === good.scope));
  assert.equal(store.value.refreshToken, good.refreshToken);
  assert.equal(calls.length, 1);
  assert.equal(store.writes, 1);
});

test("a rejected access token refreshes once and retries the same API request", async t => {
  const { api, calls } = fake(t, async (url, options) => {
    if (url === tokenUrl) return Response.json(renewed);
    assert.equal(url, "https://api.spotify.com/v1/me/player");
    if (options.headers.Authorization === "Bearer old") return new Response("", { status: 401 });
    assert.equal(options.headers.Authorization, "Bearer new");
    return Response.json({ is_playing: false });
  });
  assert.equal((await api.request("/me/player")).data.is_playing, false);
  assert.equal(calls.length, 3);
});

test("a revoked grant reports that login is needed instead of erasing stored preferences", async t => {
  const { api, store } = fake(t, () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    { ...good, expiresAt: 0 });
  await assert.rejects(api.getValidTokens(), { status: 401 });
  assert.equal(store.writes, 0);
});

test("signing out during a pending refresh cannot recreate the session", async t => {
  let release, began;
  const request = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { began = resolve; });
  const { api, store } = fake(t, () => { began(); return request; }, { ...good, expiresAt: 0 });
  const tokens = api.getValidTokens();
  await started;
  await api.disconnect();
  release(Response.json(renewed));
  await assert.rejects(tokens, { status: 401 });
  assert.equal(await api.getValidTokens(), null);
  assert.equal(store.writes, 0);
});

test("logout wins if a token refresh is already writing the file", async t => {
  const { api, store } = fake(t, () => Response.json(renewed), { ...good, expiresAt: 0 });
  let wrote, release;
  const waiting = new Promise(done => { wrote = done; });
  const gate = new Promise(done => { release = done; });
  store.write = async value => { wrote(); await gate; store.value = value; };
  const refreshing = api.getValidTokens();
  await waiting;
  const logout = api.disconnect();
  release();
  await Promise.all([logout, assert.rejects(refreshing, { status:401 })]);
  assert.equal(store.value, null);
  assert.equal(await api.getValidTokens(), null);
});

test("a late authorization reply cannot reconnect after sign-out", async t => {
  let release;
  const gate = new Promise(done => { release = done; });
  const { api, store } = fake(t, () => gate);
  const exchanging = api.exchangeCodeForTokens("test", "test");
  await api.disconnect();
  release(Response.json({ ...renewed, refresh_token:"test" }));
  await assert.rejects(exchanging, { status:401 });
  assert.equal(store.writes, 0);
  assert.equal(store.value, null);
});

test("damaged old credentials prompt for a fresh login, without deleting the file", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spirit-grant-"));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const file = path.join(dir, "test.json");
  const store = new TokenStore(file);
  for (const content of ['{"broken":', 'null', '{}', JSON.stringify({ ...good, refreshToken: 83 })]) {
    await writeFile(file, content);
    assert.equal(await store.read(), null);
    assert.equal(await readFile(file, "utf8"), content);
  }
  await writeFile(file, "\uFEFF" + JSON.stringify(good));
  assert.deepEqual(await store.read(), good);
});

test("an incomplete token response cannot overwrite a valid refresh grant", async t => {
  const { api, store } = fake(t, () => Response.json({ expires_in:3600 }), { ...good, expiresAt:0 });
  await assert.rejects(api.getValidTokens(), { status:502 });
  assert.equal(store.writes, 0);
});

test("429 Retry-After cools down playback, status and catalog requests together", async t => {
  const { api, calls } = fake(t, async () => new Response("", {
    status: 429, headers: { "retry-after": "35" },
  }));
  await assert.rejects(api.request("/me/player"), { status: 429, retryAfter: 35 });
  await assert.rejects(api.request("/me/playlists"), { status: 429 });
  await assert.rejects(api.request("/me/player/pause", { method: "PUT" }), { status: 429 });
  assert.equal(calls.length, 1);
});


test("a transient catalog page retries once without replaying a player command", async t => {
  let fail = true;
  const { api, calls } = fake(t, async (_url, init) => {
    if (init.method === "POST") throw new TypeError("network transport failed");
    if (fail) { fail = false; return new Response("", { status: 503 }); }
    return Response.json({ items: [1] });
  });
  const page = await api.request("/me/tracks?limit=50&offset=2700");
  assert.deepEqual(page.data.items, [1]);
  await assert.rejects(api.request("/me/player/next", { method: "POST" }), TypeError);
  assert.equal(calls.length, 3);
});

test("a command submitted under a previous session cannot be resent to a new account", async t => {
  let release, began;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { began = resolve; });
  const { api, store, calls } = fake(t, () => { began(); return pending; });
  const response = api.request("/me/player/next", { method: "POST" });
  await started;
  await api.disconnect();
  await store.write({ ...good, accessToken: "new" });
  release(new Response("", { status: 401 }));
  await assert.rejects(response, { status: 401 });
  assert.equal(calls.length, 1);
});
