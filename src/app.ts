import cookieParser from "cookie-parser";
import express from "express";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { AppConfig } from "./config.js";
import { ClientSetup } from "./clientSetup.js";
import { localOnly, localOrigin } from "./localOnly.js";
import {
  clampImportLimit,
  DEFAULT_NATIVE_IMPORT_LIMIT,
  resolveNativeImportTracks,
} from "./nativeImport.js";
import { NativeExportStore } from "./nativeExport.js";
import { mountSignIn } from "./signIn.js";
import { SpotifyApiError, SpotifyClient, SpotifyInviteRequired, spotifyErrorMessage } from "./spotify.js";
import { TokenStore } from "./tokenStore.js";
import { MusicLibrary, pageOffset } from "./music.js";
import { installedWriter, LibraryUnavailable, NativeSync, type LibraryWriter } from "./nativeSync.js";
import { DeviceUnavailable, InputError, PlaybackService, type Playback, VolumeUnavailable } from "./playback.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicPath = path.join(root, "public");
const version: string = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8").replace(/^\uFEFF/, "")).version;

function openOnWindows(destination: string) {
  return new Promise<void>((resolve, reject) => {
    if (process.platform !== "win32") return reject(new Error("Windows is required."));
    const child = spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe"),
      [destination], { windowsHide: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", resolve);
  });
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function toNowPlaying(playback: Playback | null) {
  const item = playback?.item;

  if (!item) {
    return {
      title: "Nothing playing",
      artist: "Spotify",
      uri: "",
      album: "",
      albumArt: "",
      deviceName: playback?.device?.name ?? "",
      isPlaying: false,
      shuffle: false,
      repeat: "off",
    };
  }

  return {
    title: item.name ?? "Unknown track",
    artist:
      item.artists
        ?.map((artist) => artist.name)
        .filter(Boolean)
        .join(", ") || "Unknown artist",
    uri: item.uri ?? "",
    album: item.album?.name ?? "",
    albumArt: item.album?.images?.[0]?.url ?? "",
    deviceName: playback?.device?.name ?? "",
    isPlaying: Boolean(playback?.is_playing),
    shuffle: Boolean(playback?.shuffle_state),
    repeat: playback?.repeat_state ?? "off",
  };
}

export function createBridge(config: AppConfig, spotify = new SpotifyClient(config, new TokenStore(config.tokenStorePath)),
    writer: LibraryWriter | null = installedWriter(root), open = openOnWindows) {
  const app = express();
  const baseUrl = () => localOrigin(config.port);
  const nativeExportStore = new NativeExportStore(config.nativeExportPath);
  const clientSetup = new ClientSetup(config);
  const player = new PlaybackService(spotify, config);
  const music = new MusicLibrary(spotify);
  const native = new NativeSync(spotify, music, nativeExportStore, writer);
  let signingOut: Promise<string | undefined> | undefined;

  function getMissingScopes(grantedScope: string | undefined): string[] {
    const granted = new Set(
      (grantedScope ?? "")
        .split(/\s+/)
        .map((scope) => scope.trim())
        .filter(Boolean),
    );
    return config.scopes.filter((scope) => !granted.has(scope));
  }

  app.disable("x-powered-by");
  app.disable("etag");
  app.use(localOnly(config));
  app.use(cookieParser());
  app.use(express.json({ limit: "128kb" }));
  app.use(express.static(publicPath, { index: false }));

  app.get(["/", "/spirit-sync", "/ingame"], (_request, response) => {
    response.sendFile(path.join(publicPath, "ingame.html"));
  });

  app.get("/native-export", (_request, response) => {
    response.sendFile(path.join(publicPath, "export.html"));
  });

  app.get(["/spotify", "/spotify-ui"], (_request, response) => {
    response.redirect("https://open.spotify.com/");
  });

  app.get(["/spirit-sync-setup", "/setup"], (_request, response) => {
    response.redirect("/login");
  });

  app.get("/player", (_request, response) => { response.sendFile(path.join(publicPath, "index.html")); });
  // A new login or launch must not read the last user's pins or publish a
  // new account's library while the old one is being cleared.
  app.use(["/login", "/auth/callback", "/api/session/start"], async (_req, _res, next) => {
    if (signingOut) await signingOut;
    next();
  });
  const signIn = mountSignIn(app, config, spotify, () => {
    player.reset();
    music.clear();
    native.reset();
    warmup();
  });

  app.get("/api/config", (_request, response) => {
    response.json({
      version,
      hasClientId: Boolean(config.clientId),
      canConfigureClient: clientSetup.available,
      clientSecretProvided: config.clientSecretProvided,
      spotifyDeviceName: config.spotifyDeviceName,
      spotifyPlaybackMode: config.spotifyPlaybackMode,
      redirectUri: config.redirectUri,
      scopes: config.scopes,
    });
  });

  app.post("/api/setup/client", async (request, response) => {
    if (request.get("origin") !== baseUrl()) {
      response.status(403).json({ error: "Open Spirit Sync on this PC to configure Spotify." });
      return;
    }
    await clientSetup.save(request.body?.clientId);
    response.json({ ok: true });
  });

  app.get("/api/token", async (_request, response) => {
    // Only the explicitly enabled Web Playback SDK needs a bearer token.
    // Connect controls use the bridge, including the diagnostics player.
    if (config.spotifyPlaybackMode !== "auto" && config.spotifyPlaybackMode !== "device") {
      response.status(403).json({ error: "sdk_disabled" });
      return;
    }
    const tokens = await spotify.getValidTokens();

    if (!tokens) {
      response.status(401).json({ error: "not_connected" });
      return;
    }
    if (getMissingScopes(tokens.scope).length) {
      response.status(403).json({ error: "reauthorization_required" });
      return;
    }

    response.json({
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
    });
  });

  function offline() {
    if (signingOut) return;
    void native.prepareOffline().catch(() => console.warn("Could not prepare the offline folder."));
  }

  function warmup() {
    if (signingOut) return;
    void player.listDevices().catch(() => {});
    if (writer) void native.refresh(true).catch(() => {
      console.warn("Custom refresh failed. Keeping the previous native library.");
      offline();
    });
  }

  async function authStatus() {
    const tokens = await spotify.getValidTokens();
    const missingScopes = getMissingScopes(tokens?.scope);
    return {
      connected: !!tokens, authorizationReady: !!tokens && !missingScopes.length,
      missingScopes, expiresAt: tokens?.expiresAt,
    };
  }

  app.get("/api/health", (_req, res) => {
    res.json({ service: "spirit-sync", protocol: 2, pid: process.pid, native: Boolean(writer) });
  });

  app.post("/api/session/start", async (_req, res) => {
    // The previous library stays on disk. Start a writer only when we have real tracks,
    // or when discovery has actually failed and a first-launch fallback is needed.
    if (!config.clientId) {
      offline();
      res.json({ hasClientId: false, connected: false, authorizationReady: false });
      return;
    }
    const auth = await authStatus().catch(error => { offline(); throw error; });
    if (auth.authorizationReady) warmup();
    else offline();
    res.json({ hasClientId: true, ...auth });
  });

  // External links open outside CEF. Only this player can launch them, and
  // neither the browser nor an environment variable supplies a web destination.
  async function launch(res: express.Response, destination: string, fallback: string) {
    try { await open(destination); }
    catch { res.status(409).json({ error: fallback }); return; }
    res.json({ ok: true });
  }
  function browserLink(route: string, url: () => string, fallback: string) {
    app.post(route, (req, res) => {
      if (req.get("origin") !== baseUrl()) return res.status(403).json({ error: "Open this link from Spirit Sync." });
      if (!req.body || Array.isArray(req.body) || Object.keys(req.body).length)
        throw new InputError("This link does not accept any options.");
      if (route === "/api/open-login" && !config.clientId)
        return res.status(409).json({ error: "Configure the Spotify client ID first." });
      return launch(res, url(), fallback);
    });
  }
  browserLink("/api/open-login", () => baseUrl() + "/login?from=game", "Open /login in your browser on this PC.");
  browserLink("/api/open-dashboard", () => "https://developer.spotify.com/dashboard",
    "Open the Spotify Developer Dashboard in your browser.");
  browserLink("/api/open-releases", () => "https://github.com/EagleBearerYS/Spirit-Sync/releases/latest",
    "Open Spirit Sync releases on GitHub in your browser.");

  // Open only recognized Spotify destinations, on deliberate same-origin clicks.
  // An in-game navigation would otherwise replace the entire embedded player.
  app.post("/api/open-spotify", (req, res) => {
    if (req.get("origin") !== baseUrl()) {
      res.status(403).json({ error: "Open this link from Spirit Sync." });
      return;
    }
    const uri = asString(req.body?.uri);
    if (!uri || !/^spotify:(liked|(playlist|album|track):[A-Za-z0-9]{1,64})$/.test(uri))
      throw new InputError("Choose a Spotify playlist, album or track.");
    const destination = uri === "spotify:liked" ? "spotify:collection:tracks" : uri;
    return launch(res, destination, "Could not open Spotify Desktop.");
  });

  async function signOut() {
    signIn.reset();
    player.reset();
    music.clear();
    const [login, cleanup] = await Promise.allSettled([spotify.disconnect(), native.clearOnLogout()]);
    if (login.status === "rejected") throw login.reason;
    return cleanup.status === "fulfilled" ? cleanup.value :
      "Signed out. Custom pins, titles or artwork may remain on this PC.";
  }
  app.post("/logout", async (_req, res) => {
    signingOut ??= signOut().finally(() => { signingOut = undefined; });
    const warning = await signingOut;
    res.json({ ok: true, warning });
  });

  app.get(["/api/status", "/api/now-playing"], async (req, res) => {
    const nowPlaying = req.path.endsWith("/now-playing");
    try {
      const auth = await authStatus();
      const playback = auth.authorizationReady ? await player.status() : null;
      res.json({ ...auth, signInOutcome: auth.authorizationReady ? undefined : signIn.outcome(),
        customFolderLinked: !nowPlaying && auth.authorizationReady && native.current.state === "ready"
          ? native.current.customFolderLinked : undefined,
        playback: nowPlaying ? toNowPlaying(playback) : playback });
    } catch (error) {
      // While changing accounts an older, revoked grant may still be on disk.
      // Let the game follow the browser attempt instead of trapping it on the old error.
      const signInOutcome = signIn.outcome();
      if (!signInOutcome || !(error instanceof SpotifyInviteRequired ||
          (error instanceof SpotifyApiError && error.status === 401))) throw error;
      res.json({ connected: false, authorizationReady: false, signInOutcome,
        playback: nowPlaying ? toNowPlaying(null) : null });
    }
  });

  app.get("/api/player/devices", async (req, res) => {
    const devices = await player.listDevices(req.query.refresh === "1");
    res.json({ devices, selectedId: player.selectedId });
  });

  app.post("/api/player/:command", async (req, res) => {
    const name = req.params.command;
    const source = req.get("x-spirit-sync-source");
    const stamp = req.get("x-spirit-sync-save");
    const cancelled = new AbortController();
    res.on("close", () => { if (!res.writableEnded) cancelled.abort(); });
    const started = performance.now();
    const result = await player.command(name, req.body ?? {}, cancelled.signal, { source, stamp });
    if (!("ignored" in result && result.ignored))
      console.log("playerLatency " + name + " " + Math.round(performance.now() - started) + "ms");
    res.json(result);
  });

  app.post("/api/music/refresh", (_req, res) => {
    music.clear();
    res.json({ ok: true });
  });
  app.get("/api/music/home", async (req, res) => {
    res.json(await music.home(pageOffset(req.query.offset)));
  });
  app.get("/api/music/tracks", async (req, res) => {
    res.json(await music.tracks(asString(req.query.source) ?? "", pageOffset(req.query.offset)));
  });
  app.get("/api/music/search", async (req, res) => {
    res.json(await music.search(asString(req.query.q) ?? "", pageOffset(req.query.offset)));
  });

  app.get("/api/native-library", (_req, res) => { res.json(native.current); });
  app.use(["/api/native-export", "/api/import-tracks", "/api/native-library"], async (_req, res, next) => {
    const auth = await authStatus();
    if (!auth.authorizationReady) {
      res.status(auth.connected ? 403 : 401).json({
        error: auth.connected ? "reauthorization_required" : "not_connected",
        missingScopes: auth.missingScopes, loginUrl: "/login",
      });
      return;
    }
    next();
  });
  app.get("/api/native-export/selection", async (_req, res) => {
    const selection = await nativeExportStore.read();
    const { state, tracks, customFolderLinked } = native.current;
    if (selection.configured && state === "updating") res.json({ ...selection, customFolderPending: true });
    else res.json(state === "ready" && tracks > 0 ? { ...selection, customFolderLinked } : selection);
  });
  // The installation path can contain a Windows username. Send it only to the
  // local player's folder dialog. Never return the user's current music path.
  app.post("/api/native-library/folder", (req, res) => {
    if (req.get("origin") !== baseUrl()) {
      res.status(403).json({ error: "Open Spirit Sync on this PC to copy the folder." });
      return;
    }
    const { state, tracks, customFolderLinked } = native.current;
    if (!writer?.customFolder || state !== "ready" || tracks < 1 || customFolderLinked !== false) {
      res.status(409).json({ error: "Refresh Music → Custom to check the folder again." });
      return;
    }
    try { native.watchFolder(); } catch { /* Folder setup also works without detection. */ }
    res.json({ folder: writer.customFolder });
  });
  app.post("/api/native-library/refresh", async (_req, res) => {
    music.clear();
    res.json(await native.refresh());
  });
  app.post("/api/native-library/pin", async (req, res) => {
    res.json(await native.pin(req.body?.source));
  });
  app.get("/api/native-export", async (req, res) => {
    const selection = await nativeExportStore.read();
    const page = await music.preferences(selection.sources, req.query.first === "1");
    res.json({ selection, ...page, library: native.current });
  });
  app.post("/api/native-export", async (req, res) => {
    res.json(await native.configure(req.body ?? {}));
  });
  app.get("/api/import-tracks", async (req, res) => {
    const selection = await nativeExportStore.read();
    const limit = clampImportLimit(req.query.limit, selection.limit ?? DEFAULT_NATIVE_IMPORT_LIMIT);
    const result = await resolveNativeImportTracks(spotify, limit, selection.source);
    if (selection.configured && !result.tracks.length) throw new LibraryUnavailable("No playable tracks.");
    res.json(result);
  });

  app.use((_req, res) => { res.status(404).json({ error: "Not found." }); });
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof SpotifyInviteRequired) {
      res.status(err.status).json({ code: err.code, error: err.message });
      return;
    }
    if (err instanceof SpotifyApiError && err.retryAfter) res.set("Retry-After", String(err.retryAfter));
    const status = err.name === "UnauthorizedError" ? 401 :
      err instanceof InputError || err instanceof SyntaxError ? 400 :
      err instanceof DeviceUnavailable ? 409 :
      err instanceof LibraryUnavailable || err instanceof VolumeUnavailable ? 422 :
      err instanceof SpotifyApiError ? (err.status < 500 ? err.status : 502) :
      err.name === "TimeoutError" ? 504 : 500;
    res.status(status).json({
      error: status >= 500 ? "Spotify is temporarily unavailable. Try again shortly." :
        err instanceof SyntaxError ? "Invalid JSON." :
        err instanceof SpotifyApiError || status === 401 ? spotifyErrorMessage(status) : err.message,
    });
  });
  return app;
}
