import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { collectionInfo, readTracks, trackPage, type ImportTrack, type NativeImportResult,
  type SpotifyRequestClient, type TrackReadProgress } from "./nativeImport.js";

export const largeList = 250;
const maxAge = 6 * 60 * 60_000;
const pageSize = 100;
const maxSources = 32;
const maxTracks = 5000;
const maxFolders = maxSources + Math.floor((maxTracks - maxSources) / pageSize);

// The existing generated manifest is the only disk cache. Never follow a path
// supplied by its content or copy artwork URLs, files or credentials out of it.
export async function readNativeCache(bridgeRoot: string): Promise<NativeImportResult[]> {
  try {
    let file = bridgeRoot;
    for (const child of ["", "CustomAudio", "Spotify", "manifest.json"]) {
      file = path.join(file, child);
      const info = await lstat(file);
      if (info.isSymbolicLink() || (child === "manifest.json"
        ? !info.isFile() || info.size > 16 * 1024 * 1024 : !info.isDirectory())) return [];
    }
    const manifest = JSON.parse(await readFile(file, "utf8"));
    if (manifest?.version !== 2 || !Array.isArray(manifest.playlists) || manifest.playlists.length > maxFolders) return [];
    const lists: NativeImportResult[] = [];
    const seen = new Set<string>();
    let count = 0;
    // Mirror the writer's validation. The verification key covers one Spotify
    // collection in its original order, regardless of the number of Custom tiles.
    let previous: { partStart?: number; name: string; size: number } | undefined;
    for (const page of manifest.playlists) {
      if (!Array.isArray(page?.tracks) || !page.tracks.length || (count += page.tracks.length) > maxTracks ||
          typeof page.name !== "string" || typeof page.source !== "string" ||
          (page.partStart != null && page.tracks.length > pageSize)) return [];
      let list = lists.at(-1);
      if (list && list.source === page.source) {
        if (previous?.partStart == null || previous.size !== pageSize ||
            page.partStart !== list.tracks.length || previous.name !== page.name || page.syncKey !== list.syncKey) return [];
      } else {
        if (previous?.partStart === 0 || (page.partStart ?? 0) !== 0 ||
            seen.has(page.source) || seen.size >= maxSources) return [];
        seen.add(page.source);
        list = {source:page.source, name:"", syncKey:page.syncKey, tracks:[]};
        lists.push(list);
      }
      previous = { partStart:page.partStart, name:page.name, size:page.tracks.length };
      for (const row of page.tracks) {
        const { title, artist, uri, durationMs, contextPosition } = row;
        if (typeof title !== "string" || !title.trim() || typeof artist !== "string" ||
            typeof uri !== "string" || !/^spotify:track:[a-zA-Z0-9]+$/.test(uri) ||
            !Number.isSafeInteger(durationMs) || durationMs < 0 ||
            (contextPosition != null && (!Number.isSafeInteger(contextPosition) || contextPosition < 0))) return [];
        list.tracks.push({title, artist, uri, durationMs, ...(contextPosition != null ? {contextPosition} : {})});
      }
    }
    if (previous?.partStart === 0) return [];
    return lists.filter(list => list.tracks.length >= largeList && typeof list.syncKey === "string" &&
      /^[a-f0-9]{64}$/.test(list.syncKey) && /^spotify:(liked|playlist:[a-zA-Z0-9]+)$/.test(list.source));
  } catch {
    // First launch, upgrade, damaged or concurrently replaced mirror. Read Spotify.
    return [];
  }
}

const rowKey = (t: ImportTrack) => [t.uri, t.title, t.artist, t.durationMs, t.contextPosition ?? null];

// Called only for explicit large collections. Always read the first page so an
// offline file can never stand in for permission to view a playlist. Manual
// refreshes pass no prior list and rebuild the verification key from fresh data.
export async function readLargeSource(spotify: SpotifyRequestClient, source: string, limit: number,
                                      onPage: (page: TrackReadProgress) => void,
                                      prior?: NativeImportResult): Promise<NativeImportResult> {
  const liked = source === "spotify:liked";
  let snapshot = "";
  let dates: string[] = [];
  const [info, first] = await Promise.all([
    liked ? {name:"Liked Songs"} : collectionInfo(spotify, "playlist", source.split(":")[2], id => { snapshot = id; }),
    trackPage(spotify, source, 0, 50, added => { dates = added; }),
  ]);

  // Liked Songs has no snapshot ID. Bind the newest 50 saves and the total
  // to the account. Keep the short-lived comparison out of the public catalog.
  const eligible = first.next === 50 && first.tracks.length === 50 &&
    Number.isSafeInteger(first.total) && first.total >= largeList;
  if (liked && eligible && dates.length === 50) {
    const { data } = await spotify.request<{ id?: string; account_id?: string }>("/me").catch(error => {
      if (error?.status === 403 || error?.status === 404) return { data:null };
      throw error;
    });
    const account = data?.account_id || data?.id;
    if (typeof account === "string" && account) snapshot = JSON.stringify([account, dates]);
  }
  const verify = eligible && snapshot ? JSON.stringify([
    "native-v1", Math.floor(Date.now() / maxAge), source, limit, first.total, snapshot, first.tracks.map(rowKey),
  ]) : "";
  const key = (tracks: ImportTrack[]) =>
    createHash("sha256").update(verify).update(JSON.stringify(tracks.map(rowKey))).digest("hex");
  if (verify && prior?.source === source && prior.tracks.length === Math.min(first.total, limit) &&
      prior.syncKey === key(prior.tracks)) {
    onPage({loaded:prior.tracks.length, total:prior.tracks.length});
    return {source, ...info, tracks:prior.tracks, syncKey:prior.syncKey};
  }
  const tracks = await readTracks(spotify, source, limit, onPage, first);
  // Filtered or incomplete sources must be read again on the next launch.
  const complete = tracks.length === Math.min(first.total, limit);
  return {source, ...info, tracks, ...(verify && complete ? {syncKey:key(tracks)} : {})};
}
