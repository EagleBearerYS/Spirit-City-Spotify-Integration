import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CoverArt } from "./coverArt.js";
import { largeList, readLargeSource, readNativeCache } from "./nativeCache.js";

import type { MusicLibrary } from "./music.js";
import {
  defaultSelection, LIKED_EXPORT_SOURCE, NativeExportStore,
  type NativeExportSelection, normalizeLimit, normalizeNativeExportSource, normalizeSources,
} from "./nativeExport.js";
import {
  type NativeImportResult, type SpotifyRequestClient, type TrackReadProgress, readTracks, resolveNativeImportTracks,
} from "./nativeImport.js";
import { InputError } from "./playback.js";
import { SpotifyApiError, SpotifyInviteRequired } from "./spotify.js";

export class LibraryUnavailable extends Error {}
export type BuildResult = {
  changed: boolean; playlists: number; folders?: number; tracks: number; generic?: boolean;
  customFolderLinked?: boolean;
};
export type LibraryWriter = ((lists: NativeImportResult[]) => Promise<BuildResult>) & {
  customFolder?: string;
  watchFolder?: (linked: () => void) => () => void;
  existing?: () => Promise<NativeImportResult[]>;
  clear?: () => Promise<void>;
};

export function installedWriter(bridgeRoot: string): LibraryWriter | null {
  const exe = path.join(bridgeRoot, "SpiritCityRuntimePatch.exe");
  if (process.platform !== "win32" || !fs.existsSync(exe)) return null;
  let covers = new CoverArt();
  const invoke = async (mode: "sync-library" | "clear-library" | "check-folder", lists: NativeImportResult[]) => {
    const payload = lists.length ? await covers.prepare(lists) : [];
    return new Promise<BuildResult>((resolve, reject) => {
      const process = spawn(exe, [mode], {
        cwd: bridgeRoot, windowsHide: true, stdio: "pipe",
      });
      let output = "", writeFailed = false;
      process.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
      // Writer exceptions can include local paths and track names.
      process.stderr.resume();
      process.once("error", reject);
      process.once("close", code => {
        if (writeFailed || code !== 0) {
          console.warn("Native library writer failed. Exit code", code);
          if (code === 206) return reject(new LibraryUnavailable(
            "The game folder path is too long for Custom. Use the live player or move the game to a shorter Steam library path."));
          return reject(new LibraryUnavailable("Could not update Custom. Check the game folder and available space."));
        }
        try { resolve(JSON.parse(output) as BuildResult); }
        catch { reject(new LibraryUnavailable("Unexpected library writer response. Reinstall Spirit Sync.")); }
      });
      // Wait for close even on a broken pipe. A subsequent cleanup must never
      // race a writer that's still working on the previous account's folder.
      process.stdin.on("error", () => { writeFailed = true; });
      process.stdin.end(JSON.stringify(payload));
    });
  };
  const writer: LibraryWriter = lists => invoke("sync-library", lists);
  writer.customFolder = path.join(bridgeRoot, "CustomAudio", "Spotify");
  const save = process.env.SPIRIT_SYNC_CUSTOM_SAVE_PATH;
  if (save && /^[a-z]:\\[^:]*\\Saved\\SaveGames\\SCLS_CustomMusic\.sav$/i.test(save)) {
    // Only while someone is linking a folder. Observe metadata, including a
    // missing file's creation. The native reader still validates the entire save.
    writer.watchFolder = linked => {
      let stopped = false, checking = false;
      const changed = async (file: fs.Stats) => {
        if (stopped || checking || !file.isFile() || !file.size) return;
        checking = true;
        try {
          const result = await invoke("check-folder", []);
          if (!stopped && result.customFolderLinked) linked();
        } catch { /* The next write or library sync checks again. */ }
        finally { checking = false; }
      };
      fs.watchFile(save, { interval: 1000, persistent: false }, changed);
      return () => { stopped = true; fs.unwatchFile(save, changed); };
    };
  }
  writer.clear = async () => {
    covers = new CoverArt();
    const result = await invoke("clear-library", []);
    if (!result.generic && (result.playlists !== 0 || result.tracks !== 0))
      throw new LibraryUnavailable("The previous library is still present.");
  };
  writer.existing = () => readNativeCache(bridgeRoot);
  return writer;
}

type ReadProgress = TrackReadProgress & { completed: number; collections: number | null };
type SyncProgress = ReadProgress & { phase: "loading" | "writing" | "saving"; pinSource?: string };
type SyncStatus = {
  state: "ready" | "updating" | "offline" | "idle" | "error";
  tracks: number; playlists: number; folders?: number; sources: string[];
  customFolderLinked?: boolean;
  message: string;
  progress?: SyncProgress;
};

function progressMessage(progress: SyncProgress) {
  const count = progress.loaded.toLocaleString("en-US");
  const unit = progress.loaded === 1 ? " song" : " songs";
  if (progress.phase === "writing") return "Preparing " + count + unit + " in Custom…";
  if (progress.phase === "saving") return "Saving Custom · " + count + unit;
  const target = progress.total ? " of " + progress.total.toLocaleString("en-US") : "";
  const lists = progress.collections && progress.collections > 1
    ? " · " + progress.completed + "/" + progress.collections + " lists ready" : "";
  return "Loading " + count + target + (progress.total ? " songs" : unit) + lists;
}

function failureMessage(error: unknown) {
  if (error instanceof LibraryUnavailable || error instanceof SpotifyInviteRequired) return error.message;
  if ((error instanceof Error && error.name === "UnauthorizedError") ||
      (error instanceof SpotifyApiError && error.status === 401)) return "Sign in to Spotify, then refresh Custom.";
  if (error instanceof SpotifyApiError && error.status === 429) {
    const delay = error.retryAfter ? " in " + error.retryAfter + " seconds" : " shortly";
    return "Spotify’s request limit was reached. Try again" + delay + ".";
  }
  return "Could not refresh Custom. Your previous library is still available.";
}

export async function libraryPlan(
  spotify: SpotifyRequestClient, music: MusicLibrary, selection: NativeExportSelection,
  keep: NativeImportResult[] = [],
  report?: (progress: ReadProgress) => void,
  cache?: NativeImportResult[],
): Promise<NativeImportResult[]> {
  const lists = new Map<string, NativeImportResult>();
  const max = 5000;
  let remaining = max;
  // Page callbacks are cumulative per source. Replace each worker's last count
  // so concurrent pages and filtered tracks cannot inflate the running total.
  const reads = new Map<string, TrackReadProgress>();
  let collections: number | null = null, completed = 0;
  const update = (source: string, page: TrackReadProgress) => {
    if (!report) return;
    reads.set(source, page);
    let loaded = 0, total: number | null = collections === reads.size ? 0 : null;
    for (const item of reads.values()) {
      loaded += item.loaded;
      total = total === null || item.total === null ? null : total + item.total;
    }
    report({ loaded, total, collections, completed });
  };
  const finish = (source: string, loaded: number) => {
    completed++;
    update(source, { loaded, total: loaded });
  };
  const add = (list: NativeImportResult, optional = false) => {
    if (lists.has(list.source)) return;
    if (!list.tracks.length || (["spotify:liked", "spotify:queue"].includes(list.source) && list.tracks.length < 2)) {
      if (optional) return;
      throw new LibraryUnavailable(list.name + " has too few playable songs. Choose another playlist.");
    }
    if (list.tracks.length > remaining)
      throw new LibraryUnavailable("The selected playlists exceed 5,000 songs. Choose fewer songs per playlist.");
    remaining -= list.tracks.length;
    lists.set(list.source, list);
  };

  if (selection.configured) {
    // Keep small libraries quick on launch. Limit concurrent requests and avoid
    // fetching multiple whole collections if the second would exceed the budget.
    const sources = [...new Set(selection.sources)];
    collections = sources.filter(source => !keep.some(list => list.source === source)).length;
    const load = async (source: string) => {
      const existing = keep.find(list => list.source === source);
      if (existing) return existing;
      try {
        const limit = Math.min(selection.limit, remaining + 1);
        const progress = (page: TrackReadProgress) => update(source, page);
        const list = cache && limit >= largeList &&
          (source === LIKED_EXPORT_SOURCE || source.startsWith("spotify:playlist:"))
          ? await readLargeSource(spotify, source, limit, progress, cache.find(item => item.source === source))
          : await resolveNativeImportTracks(spotify, limit, source, progress);
        finish(source, list.tracks.length);
        return list;
      } catch (error) {
        if (error instanceof SpotifyApiError && [403, 404].includes(error.status))
          throw new LibraryUnavailable("Spotify did not share the tracks for one of those playlists. Your previous library is intact.");
        throw error;
      }
    };
    while (sources.length) {
      const pair = selection.limit <= 500 && remaining >= selection.limit * 2;
      const chunk = sources.splice(0, pair ? 2 : 1);
      const batch = await Promise.all(chunk.map(load));
      for (const list of batch) add(list);
    }
  } else {
    // Nothing to choose on first launch. Keep discovery bounded regardless of library size.
    // Launchers can use the existing mirror while this fills in the background.
    const [active, home] = await Promise.all([
      resolveNativeImportTracks(spotify, selection.limit, "auto", page => update("auto", page)),
      music.home(),
    ]);
    add(active, true);
    const targets = home.collections
      .filter(item => !lists.has(item.source) && item.trackCount !== 0)
      .slice(0, 3);
    if (!lists.has(LIKED_EXPORT_SOURCE))
      targets.unshift({ source: LIKED_EXPORT_SOURCE, name: "Liked Songs", owner: "", image: "", trackCount: null });
    collections = targets.length + 1;
    finish("auto", active.tracks.length);
    // Two workers keep startup bounded without flooding Spotify for large libraries.
    const fetchTarget = async (target: (typeof targets)[number]) => {
      try {
        const tracks = await readTracks(spotify, target.source, selection.limit, page => update(target.source, page));
        finish(target.source, tracks.length);
        return { source: target.source, name: target.name, ...(target.image ? {image: target.image} : {}), tracks };
      } catch (error) {
        // Only inaccessible individual playlists are optional. Network or quota failures
        // should leave the last complete library alone.
        if (!(error instanceof SpotifyApiError && [403, 404].includes(error.status))) throw error;
        finish(target.source, 0);
        return null;
      }
    };
    for (let i = 0; i < targets.length; i += 2) {
      const batch = await Promise.all(targets.slice(i, i + 2).map(fetchTarget));
      for (const list of batch) if (list) add(list, true);
    }
  }
  if (!lists.size) throw new LibraryUnavailable("No playable tracks found. The previous library was kept.");
  return [...lists.values()];
}

export class NativeSync {
  private pending?: Promise<unknown>;
  private offline?: Promise<void>;
  private clearing?: Promise<string | undefined>;
  private lastPlans: NativeImportResult[] = [];
  private account = 0;
  private status: SyncStatus = { state: "idle", tracks: 0, playlists: 0, sources: [], message: "" };
  constructor(
    private readonly spotify: SpotifyRequestClient,
    private readonly music: MusicLibrary,
    private readonly store: NativeExportStore,
    private readonly writer: LibraryWriter | null,
  ) {}

  get current() { return this.status; }

  private stopFolderWatch?: () => void;

  watchFolder() {
    if (!this.writer?.watchFolder || this.status.customFolderLinked !== false) return;
    this.stopFolderWatch?.();
    const stop = () => {
      if (this.stopFolderWatch !== stop) return;
      clearTimeout(timeout);
      unwatch();
      this.stopFolderWatch = undefined;
    };
    const unwatch = this.writer.watchFolder(() => {
      if (this.stopFolderWatch !== stop || this.status.state !== "ready" || this.status.customFolderLinked !== false) return;
      this.status = { ...this.status, customFolderLinked: true, message: "Music → Custom is linked." };
      stop();
    });
    const timeout = setTimeout(stop, 120_000).unref();
    this.stopFolderWatch = stop;
  }

  reset() {
    this.stopFolderWatch?.();
    ++this.account;
    this.lastPlans = [];
    this.status = { state: "idle", tracks: 0, playlists: 0, sources: [], message: "" };
  }

  private async clearLibrary() {
    if (!this.writer) return;
    if (!this.writer.clear) throw new LibraryUnavailable("The library writer needs an update.");
    await this.writer.clear();
  }

  clearOnLogout() {
    if (this.clearing) return this.clearing;
    this.reset();
    // Invalidate work immediately, then let any already-started file operations
    // finish. A late pin write must not recreate the signed-out user's selection.
    this.clearing = Promise.allSettled([this.pending, this.offline]).then(async () => {
      const [pins, library] = await Promise.allSettled([
        this.store.reset({ verify: true }),
        this.clearLibrary(),
      ]);
      const left = [];
      if (pins.status === "rejected") left.push("Custom pins");
      if (library.status === "rejected") left.push("generated titles and artwork");
      if (left.length) return "Signed out. Some " + left.join(" and ") +
        " may remain on this PC. Changed or busy files were kept. In Custom, click Refresh Folders.";
    }).finally(() => { this.clearing = undefined; });
    return this.clearing;
  }

  private run(operation: (check: () => void) => Promise<NativeExportSelection>, pinSource?: string) {
    if (this.clearing) throw new LibraryUnavailable("Sign-out is in progress. Please try again shortly.");
    if (this.pending) throw new LibraryUnavailable("A library refresh is already in progress. Please try again shortly.");
    const previous = this.status;
    this.status = {
      ...previous, state: "updating", message: "Updating Music → Custom…",
      progress: { phase: "loading", loaded: 0, total: null, completed: 0, collections: null, pinSource },
    };
    const account = this.account;
    let live = true;
    const check = () => {
      this.checkAccount(account);
      // A failed member of a parallel batch may leave a sibling page in flight.
      if (!live) throw new LibraryUnavailable("The previous refresh has ended.");
    };
    const task = Promise.resolve(this.offline).catch(() => {}).then(async () => {
      check();
      const selection = await operation(check);
      check();
      return selection;
    }).catch(error => {
      if (account !== this.account) throw error;
      live = false;
      this.status = { ...previous, state: "error", message: failureMessage(error) };
      throw error;
    }).finally(() => { live = false; this.pending = undefined; });
    this.pending = task;
    return task;
  }

  async prepareOffline() {
    if (this.clearing) return;
    if (this.offline) return this.offline;
    if (!this.writer || this.pending || this.status.state === "ready" || this.status.state === "offline") return;
    const account = this.account;
    this.offline = this.writer([]).then(cached => {
      if (this.pending || account !== this.account) return;
      this.status = { ...this.status, state: "offline", playlists: cached.playlists, tracks: cached.tracks,
        folders: cached.folders ?? cached.playlists,
        message: cached.generic ? "Connect Spotify to load your playlists." : "Using the last saved library." };
    }).finally(() => { this.offline = undefined; });
    return this.offline;
  }

  async refresh(launch = false) {
    const account = this.account;
    if (this.pending && this.status.state === "updating") {
      await this.pending;
      this.checkAccount(account);
      return this.current;
    }
    if (this.pending) await this.pending.catch(() => {});
    this.checkAccount(account);
    await this.run(async check => {
      const selection = await this.store.read();
      const cache = launch && selection.configured && selection.limit >= largeList
        ? await this.writer?.existing?.() : undefined;
      return this.apply(selection, check, [], undefined, cache);
    });
    return this.current;
  }

  async pin(value: unknown) {
    const source = normalizeNativeExportSource(value);
    if (!source || source === "auto") throw new InputError("Choose an album, playlist or Liked Songs.");
    const account = this.account;
    // A first click may arrive before automatic discovery has finished. Serialize
    // additions so rapid pins cannot drop one another or erase a prior selection.
    while (this.pending) await this.pending.catch(() => {});
    this.checkAccount(account);
    const selection = await this.run(async check => {
      const saved = await this.store.read();
      check();
      const base = saved.configured ? saved.sources : this.lastPlans.map(plan =>
        plan.source === "spotify:queue" ? "auto" : plan.source);
      const sources = [...new Set([...base, source])];
      if (sources.length > 32)
        throw new LibraryUnavailable("Custom has 32 sources. Remove one in Manage Custom before pinning another.");
      return this.apply({ ...saved, configured: true, sources, source: sources[0] }, check, this.lastPlans,
        () => this.store.write(sources, saved.limit));
    }, source);
    return { selection, library: this.current };
  }

  async configure(body: { sources?: unknown; source?: unknown; limit?: unknown; automatic?: unknown }) {
    const sources = normalizeSources(body.sources ?? body.source);
    if (body.automatic !== true && !sources) throw new InputError("Choose up to 32 Spotify sources.");
    const limit = normalizeLimit(body.limit);
    if (body.limit !== undefined && body.limit !== limit) throw new InputError("Choose 2 to 5,000 songs per playlist.");
    return this.run(async check => {
      if (body.automatic === true) {
        return this.apply(defaultSelection(), check, [], () => this.store.reset());
      }
      return this.apply({ source: sources![0], sources: sources!, limit, configured: true, updatedAt: null },
        check, [], () => this.store.write(sources, limit));
    });
  }

  private checkAccount(account: number) {
    if (this.account !== account) throw new LibraryUnavailable("Spotify account changed. Try again.");
  }

  private async apply(selection: NativeExportSelection, check: () => void, keep: NativeImportResult[] = [],
                      save?: () => Promise<NativeExportSelection>, cache: NativeImportResult[] = []) {
    check();
    const pinSource = this.status.progress?.pinSource;
    const publish = (progress: SyncProgress) => {
      check();
      this.status = { ...this.status, progress: { ...progress, pinSource }, message: progressMessage(progress) };
    };
    // Keep Spotify's own request timeouts and retries. Check the operation before
    // each page so a stale worker never starts reading a different account.
    const spotify: SpotifyRequestClient = {
      request: <T>(endpoint: string, init?: RequestInit) => {
        check();
        return this.spotify.request<T>(endpoint, init);
      },
    };
    const plans = await libraryPlan(spotify, this.music, selection, keep,
      page => publish({ phase: "loading", ...page }), this.writer?.existing ? cache : undefined);
    check();
    const loaded = plans.reduce((sum, list) => sum + list.tracks.length, 0);
    const totals = { loaded, total: loaded, completed: plans.length, collections: plans.length };
    if (this.writer) publish({ phase: "writing", ...totals });
    const result = this.writer ? await this.writer(plans) : null;
    check();
    if (save) {
      publish({ phase: "saving", ...totals });
      selection = await save();
      check();
    }
    this.lastPlans = plans;
    if (result?.customFolderLinked) this.stopFolderWatch?.();
    const folders = result?.folders ?? result?.playlists ?? 0;
    const grouped = result && folders > result.playlists;
    if (result) console.log("libraryReady folders=" + folders + " tracks=" + result.tracks);
    this.status = {
      state: result ? "ready" : "idle",
      sources: plans.map(plan => plan.source),
      playlists: result?.playlists ?? 0,
      folders,
      tracks: result?.tracks ?? 0,
      ...(typeof result?.customFolderLinked === "boolean" && { customFolderLinked: result.customFolderLinked }),
      message: !result ? "Selection saved locally. Use the installed player to update Music → Custom."
        : result.customFolderLinked === false ? "Choose the Spirit Sync folder once in Music → Custom."
        : grouped ? (result.changed ? `${folders} folders ready. In Custom, click Refresh Folders, then choose a folder.`
          : `Music → Custom is up to date · ${folders} folders.`)
        : result.changed ? "In Music → Custom, click Refresh Folders, then choose a folder."
          : "Music → Custom is up to date.",
    };
    return selection;
  }
}
