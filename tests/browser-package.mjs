// Use the packaged Spotify client, token store, bridge, UI and native writer. No real Spotify traffic.
import { EventEmitter, once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import { appendFileSync, constants, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const pkg = resolve(process.argv[2]);
const withApp = existsSync(join(pkg, "dist", "spotify-client-id.txt"));
// Only the extracted distribution may configure this test. Keep a developer's
// environment and registered redirect addresses out of the offline fixture.
for (const key of Object.keys(process.env)) {
  if (/^(SPOTIFY_|SPIRIT_SYNC_|SPIRIT_CITY_|CLIENT_ID$|ClientID$|PORT$|TOKEN_STORE_PATH$)/i.test(key))
    delete process.env[key];
}
const work = process.cwd();
assert.equal(dirname(work).toLowerCase(), resolve(tmpdir()).toLowerCase());
assert.ok(basename(work).startsWith("spirit-sync-check-"), "Run this fixture through browser-package.py");
const local = file => join(work, file);
const load = file => import(pathToFileURL(join(pkg, "dist", file + ".js")));
process.env.COMPUTERNAME = "Studio PC";
// A player who has never chosen a Custom folder has no game save for it.
// The real writer may only inspect this temporary profile.
process.env.SPIRIT_SYNC_CUSTOM_SAVE_PATH = local("Saved/SaveGames/SCLS_CustomMusic.sav");
const trace = entry => appendFileSync(local("trace.jsonl"), JSON.stringify(entry) + "\n");
const reply = data => Response.json(data);
const titles = ["Window Seat", "Sunrise at the Pier", "A Little More Time", "Faded Polaroid",
  "Terracotta", "After the Last Train", "春の光", "Midnight Letters", "The Old Tram", "Pine & Clover"];
const artists = ["Mae Fenn", "Harbor Trio", "Lumière", "Sunday Study Club", "The Apricot Trees",
  "Sol Marin", "Nami", "Summer Library", "Nico Breeze", "Calico & June"];
const image = i => [{ url: "https://covers.invalid/" + (i % 10) + ".svg" }];
const song = i => ({
  uri: "spotify:track:T" + i, name: titles[i % 10], artists: [{ name: artists[i % 10] }],
  duration_ms: 169000 + i % 7 * 9100, album: { name: "Woven", images: image(i) },
});
const library = ["After Hours", "Study Room", "Daydreaming", "Ocean Drive", "Sunday Coffee", "Blue Hour"].map((name, i) => ({
  name, id: "PL" + i, images: image(i + 1), items: { total: 5000 }, owner: { display_name: artists[i] },
}));
const number = uri => Number(uri.split(":T")[1]);
let current = 3, progress = 48500, device = "phone", playing = true, volume = 62, context = "spotify:playlist:PL0";
let desktopOpen = false;
let queue, repeat = "off", shuffle = false;
function devices() {
  return [{ type: "Computer", id: "pc", name: "Studio PC", is_active: device === "pc", volume_percent: volume, supports_volume: true },
  { type: "Smartphone", id: "phone", name: "Phone", is_active: device === "phone", volume_percent: null, supports_volume: false }]
    .filter(d => desktopOpen || d.id === "phone");
}
const config = {
  host: "127.0.0.1", port: 0, clientId: "", clientSetupPath: local("fixture.env"),
  spotifyPlaybackMode: "remote", spotifyDeviceName: "Spirit Sync",
  tokenStorePath: local("fixture.json"), nativeExportPath: local("prefs.json"),
};
writeFileSync(config.clientSetupPath, "ClientID=\r\n", { flag: "wx" });
const writer = local("SpiritCityRuntimePatch.exe");
copyFileSync(join(pkg, "bin", "SpiritCityRuntimePatch.exe"), writer, constants.COPYFILE_EXCL);

// Validate the actual opener arguments, but never open a real desktop client.
// The writer can run only with the fixture's isolated working directory.
const spawn = childProcess.spawn;
childProcess.spawn = (exe, args, options) => {
  if (exe === writer) {
    assert.equal(args.length, 1);
    assert.ok(["sync-library", "clear-library", "check-folder"].includes(args[0]));
    assert.equal(options.cwd, work);
    trace({ event: args[0] });
    return spawn(exe, args, options);
  }
  assert.equal(basename(exe).toLowerCase(), "explorer.exe");
  assert.equal(args.length, 1);
  if (args[0] === config.redirectUri.replace("auth/callback", "login?from=game")) {
    trace({ event: "login-requested" });
  } else if (args[0] === "https://developer.spotify.com/dashboard") {
    trace({ event: "dashboard-requested" });
  } else if (args[0] === "https://github.com/EagleBearerYS/Spirit-Sync/releases/latest") {
    trace({ event: "releases-requested" });
  } else {
    assert.deepEqual(args, ["spotify:collection:tracks"]);
    desktopOpen = true;
    trace({ event: "desktop-opened" });
  }
  const simulated = new EventEmitter();
  queueMicrotask(() => simulated.emit("spawn"));
  return simulated;
};
syncBuiltinESMExports();

globalThis.fetch = async (url, init = {}) => {
  try {
    const { origin, pathname, searchParams: q } = new URL(url);
    if (origin === "https://accounts.spotify.com") {
      assert.equal(pathname, "/api/token");
      assert.equal(init.body.get("code"), "local-fixture");
      assert.ok(init.body.get("code_verifier").length >= 43);
      assert.equal(init.body.get("redirect_uri"), config.redirectUri);
      assert.ok(init.body.get("client_id") === config.clientId);
      assert.equal(init.body.has("client_secret"), false);
      trace({ event: "signed-in" });
      return reply({ access_token: "offline", refresh_token: "local-only", scope: config.scopes.join(" "), token_type: "Bearer", expires_in: 3600 });
    }
    assert.equal(origin, "https://api.spotify.com");
    assert.equal(init.headers.Authorization, "Bearer offline");
    assert.ok(pathname.startsWith("/v1/"));
    const path = pathname.slice(3);
    if ((init.method || "GET") === "GET") {
      if (path === "/me/player") return reply({
        is_playing: playing, progress_ms: progress, device: devices().find(d => d.is_active),
        shuffle_state: shuffle, repeat_state: repeat, context: context ? { uri: context } : null, item: song(current)
      });
      if (path === "/me/player/devices") return reply({ devices: devices() });
      if (path === "/me/player/queue") return reply({ currently_playing: song(current), queue: [song(current + 1), song(current + 2)] });
      if (path === "/me/playlists") return reply({ items: library, total: library.length });
      if (/^\/playlists\/PL\d$/.test(path)) return reply(library[Number(path.at(-1))]);
      if (path === "/me/tracks" || /^\/playlists\/PL\d\/items$/.test(path)) {
        const offset = Number(q.get("offset")), limit = Number(q.get("limit")), end = Math.min(offset + limit, 5000);
        trace({ event: "read", path, offset });
        if (offset >= 100) await delay(85);
        const items = Array.from({ length: end - offset }, (_, i) => {
          const j = offset + i;
          if (j === 1233) return null;
          const t = song(j);
          return path === "/me/tracks" ? { track: t } : { item: t };
        });
        return reply({ items, total: 5000, next: end < 5000 ? "more" : null });
      }
      if (path === "/search") return reply({ tracks: { items: [song(7)] }, albums: { items: [] }, playlists: { items: [] } });
      throw Error("Unexpected read " + path);
    }
    const body = init.body ? JSON.parse(init.body) : null;
    const action = path.split("/").at(-1);
    const target = q.get("device_id");
    await delay(35);
    if (action === "player") {
      assert.equal(init.method, "PUT");
      assert.equal(typeof body.play, "boolean");
      assert.equal(body.device_ids.length, 1);
      device = body.device_ids[0];
      // Model a receiver that pauses on play:false instead of inheriting the
      // previous device's playback state.
      playing = body.play;
    } else {
      assert.equal(target, device);
      switch (action) {
        case "volume": assert.equal(device, "pc"); volume = Number(q.get("volume_percent")); break;
        case "seek": progress = Number(q.get("position_ms")); break;
        case "pause": playing = false; break;
        case "play":
          if (body?.context_uri || body?.uris) {
            context = body.context_uri;
            queue = body.uris?.map(number);
            current = queue?.[0] ?? body.offset?.position ?? (body.offset?.uri ? number(body.offset.uri) : 0);
            progress = body.position_ms || 0;
          }
          playing = true; break;
        case "next": current = queue ? queue[queue.indexOf(current) + 1] : current + 1; progress = 0; break;
        case "previous": current = queue ? queue[queue.indexOf(current) - 1] : current - 1; progress = 0; break;
        case "shuffle": shuffle = q.get("state") === "true"; break;
        case "repeat": repeat = q.get("state"); break;
        default: throw Error("Unexpected mutation " + action);
      }
    }
    assert.ok(Number.isInteger(current));
    trace({ event: "command", action, device, current, playing, progress, volume, repeat, shuffle, body });
    return new Response(null, { status: 204 });
  } catch (e) { trace({ event: "error", message: e.message }); throw e; }
};
const { createBridge } = await load("app");
const { installedWriter } = await load("nativeSync");
const { loadConfig, playbackScopes } = await load("config");
config.scopes = playbackScopes("remote");
config.clientId = loadConfig().clientId;
assert.equal(!!config.clientId, withApp);
const app = createBridge(config, undefined, installedWriter(work));
const server = createServer((req, res) => {
  if (req.url.startsWith("/login")) {
    const header = res.setHeader.bind(res);
    res.setHeader = (key, value) => {
      // Browser request interception alone cannot see the second hop in a
      // redirect chain. Keep the mock consent exchange on loopback.
      if (key.toLowerCase() === "location") {
        const redirect = new URL(value);
        assert.equal(redirect.origin + redirect.pathname, "https://accounts.spotify.com/authorize");
        const p = redirect.searchParams;
        assert.ok(p.get("client_id") === config.clientId);
        assert.equal(p.has("client_secret"), false);
        assert.equal(p.get("code_challenge_method"), "S256");
        assert.equal(p.get("redirect_uri"), config.redirectUri);
        assert.equal(p.get("scope").split(" ").length, 5);
        return header(key, "/auth/callback?" + new URLSearchParams({ state: p.get("state"), code: "local-fixture" }));
      }
      return header(key, value);
    };
  }
  app(req, res);
});
server.listen(0, config.host);
await once(server, "listening");
config.port = server.address().port;
const origin = "http://" + config.host + ":" + config.port;
config.redirectUri = origin + "/auth/callback";
console.log(origin);
process.stdin.resume();
process.stdin.once("end", () => { server.close(); server.closeAllConnections() });
