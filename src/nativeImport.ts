import { SpotifyApiError } from "./spotify.js";

export const DEFAULT_NATIVE_IMPORT_LIMIT = 100;

export type ImportTrack = {
  title: string;
  artist: string;
  uri: string;
  durationMs: number;
  contextPosition?: number;
  image?: string;
};

export type NativeImportResult = {
  source: string;
  name: string;
  image?: string;
  syncKey?: string;
  tracks: ImportTrack[];
};

export type TrackReadProgress = { loaded: number; total: number | null };
type OnPage = (progress: TrackReadProgress) => void;

export type SpotifyRequestClient = {
  request<T>(
    endpoint: string,
    init?: RequestInit,
  ): Promise<{ status: number; data: T | null }>;
};

export type SpotifyTrackObject = {
  is_playable?: boolean;
  album?: { images?: Array<{ url: string }> };
  name?: string;
  uri?: string;
  type?: string;
  duration_ms?: number;
  is_local?: boolean;
  artists?: Array<{ name?: string }>;
};

type SpotifyPlaybackContext = {
  context?: { uri?: string; type?: string };
};

export function clampImportLimit(
  raw: unknown,
  fallback = DEFAULT_NATIVE_IMPORT_LIMIT,
): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }

  return Math.min(5000, Math.max(1, Math.round(value)));
}

export function toImportTrack(
  track: SpotifyTrackObject | null | undefined,
): ImportTrack | null {
  // Only Spotify catalogue tracks can be started by URI. Local files and podcast episodes can be
  // present in playlist/queue responses but cannot back a native WAV proxy slot reliably.
  if (!track?.uri || track.is_local || track.is_playable === false || !/^spotify:track:[A-Za-z0-9]+$/.test(track.uri)) {
    return null;
  }

  return {
    title: track.name?.trim() || "Unknown track",
    artist:
      track.artists
        ?.map((artist) => artist.name)
        .filter(Boolean)
        .join(", ")
        .trim() || "Unknown artist",
    uri: track.uri,
    ...(track.album?.images?.length ? { image: (track.album.images[1] ?? track.album.images[0]).url } : {}),
    durationMs: Number.isFinite(track.duration_ms)
      ? Math.max(0, Number(track.duration_ms))
      : 0,
  };
}

/**
 * Chooses what Spirit City should mirror natively.
 *
 * An explicit native-export selection wins. Automatic mode uses this preferred order:
 * 1. An accessible album or playlist context, because Spotify can resume it with a native
 *    row's URI as an offset and preserve the real context/queue.
 * 2. The live Spotify queue (current track + upcoming tracks) if the items are unavailable.
 * 3. Liked Songs as an always-understandable fallback.
 */
export async function resolveNativeImportTracks(
  spotify: SpotifyRequestClient,
  limit: number,
  preferredSource = "auto",
  onPage?: OnPage,
): Promise<NativeImportResult> {
  if (preferredSource === "spotify:liked") {
    return {
      source: "spotify:liked",
      name: "Liked Songs",
      tracks: await readTracks(spotify, preferredSource, limit, onPage),
    };
  }

  const selected = /^spotify:(album|playlist):([A-Za-z0-9]+)$/.exec(preferredSource);
  if (selected) {
    const [info, tracks] = await Promise.all([
      collectionInfo(spotify, selected[1], selected[2]),
      readTracks(spotify, preferredSource, limit, onPage),
    ]);
    return { source: preferredSource, ...info, tracks };
  }

  if (preferredSource !== "auto") {
    throw new Error(`Unsupported native export source: ${preferredSource}`);
  }

  const player = await spotify.request<SpotifyPlaybackContext>("/me/player").catch(missingContent);
  const contextUri = player?.data?.context?.uri ?? "";
  const [, type, id] = /^spotify:(album|playlist):([A-Za-z0-9]+)$/.exec(contextUri) ?? [];
  let context: {name: string; image?: string} = { name: "Spotify Queue" };
  if (id) {
    const [info, tracks] = await Promise.all([
      collectionInfo(spotify, type, id),
      readTracks(spotify, contextUri, limit, onPage).catch(missingContent),
    ]);
    context = info;
    if (tracks?.length) return { source: contextUri, ...info, tracks };
  }

  const tracks = await fetchQueueTracks(spotify, limit).catch(missingContent);
  if (tracks && tracks.length > 1) {
    return { source: "spotify:queue", ...context, tracks };
  }

  return {
    source: "spotify:liked",
    name: "Liked Songs",
    tracks: await readTracks(spotify, "spotify:liked", limit, onPage),
  };
}

// A missing device or a restricted context may use a fallback. Never replace a
// working mirror with partial results on a network, sign-in or rate-limit failure.
function missingContent(error: unknown): null {
  if (error instanceof SpotifyApiError && [403, 404].includes(error.status)) return null;
  throw error;
}

type TrackWrapper = {
  is_local?: boolean;
  added_at?: string;
  item?: SpotifyTrackObject | null;
  track?: SpotifyTrackObject | null;
};

// One paged reader for the in-game library and the disk mirror. Offsets always count
// the original Spotify entries, including any unavailable items that we skip.
export async function trackPage(
  spotify: SpotifyRequestClient, source: string, offset = 0, limit = 50,
  onAdded?: (dates: string[]) => void,
) {
  const [, kind, id] = /^spotify:(album|playlist):([a-zA-Z0-9]+)$/.exec(source) ?? [];
  if (!kind && source !== "spotify:liked") throw new Error("Invalid Spotify source.");
  const url = kind === "album" ? "/albums/" + id + "/tracks"
    : kind === "playlist" ? "/playlists/" + id + "/items" : "/me/tracks";
  const { data } = await spotify.request<{
    items?: Array<SpotifyTrackObject & TrackWrapper | null>;
    next?: string | null;
    total?: number;
  }>(withQuery(url, { limit: Math.min(50, limit), offset: offset || undefined }));
  const items = data?.items ?? [];
  if (onAdded && !kind && items.length && items.every(item => typeof item?.added_at === "string" && item.added_at))
    onAdded(items.map(item => item!.added_at!));
  const tracks: ImportTrack[] = [];
  items.forEach((entry, index) => {
    if (!entry || entry.is_local) return;
    const track = toImportTrack(kind === "album" ? entry : entry.item ?? entry.track);
    // The player can jump by song number in Liked Songs too. Preserve the
    // original position even when local or unavailable rows are skipped.
    if (track) tracks.push({ ...track, contextPosition: offset + index });
  });
  const next = data?.next && items.length ? offset + items.length : null;
  return { tracks, next, total: data?.total ?? items.length };
}

export async function readTracks(spotify: SpotifyRequestClient, source: string, limit: number, onPage?: OnPage,
                                 first?: Awaited<ReturnType<typeof trackPage>>) {
  const tracks: ImportTrack[] = [];
  let offset: number | null = 0;
  // Bound pages even for a playlist containing only unplayable files.
  for (let page = 0; page < Math.ceil(limit / 50) + 2 && offset !== null && tracks.length < limit; page++) {
    // An unavailable row near the cap must not turn every subsequent page
    // into a one-song fetch. Preserve offsets in the full Spotify collection.
    const batch: Awaited<ReturnType<typeof trackPage>> = page === 0 && first ? first :
      await trackPage(spotify, source, offset, page === 0 ? Math.min(50, limit) : 50);
    tracks.push(...batch.tracks);
    offset = batch.next;
    if (onPage) {
      // Count playable songs, not API offsets. Some lists contain local files
      // or omit a total, so only show a denominator when it is meaningful.
      const loaded = Math.min(limit, tracks.length);
      const total = loaded === limit || offset === null ? loaded : Number.isSafeInteger(batch.total) && batch.total > offset
        ? Math.min(limit, batch.total) : null;
      onPage({ loaded, total });
    }
  }
  return tracks.slice(0, limit);
}

async function fetchQueueTracks(
  spotify: SpotifyRequestClient,
  limit: number,
): Promise<ImportTrack[]> {
  const result = await spotify.request<{
    currently_playing?: SpotifyTrackObject | null;
    queue?: SpotifyTrackObject[];
  }>("/me/player/queue");

  return [result.data?.currently_playing, ...(result.data?.queue ?? [])]
    .map(toImportTrack)
    .filter((track): track is ImportTrack => track !== null)
    .slice(0, limit);
}

export async function collectionInfo(spotify: SpotifyRequestClient, type: string, id: string,
                                     onSnapshot?: (revision: string) => void) {
  const fallback = type === "album" ? "Spotify Album" : "Spotify Playlist";
  try {
    const { data } = await spotify.request<{ name?: string; images?: {url: string}[]; snapshot_id?: string }>(
      type === "album" ? `/albums/${id}` :
        withQuery(`/playlists/${id}`, { fields: onSnapshot ? "name,images,snapshot_id" : "name,images" }),
    );
    if (typeof data?.snapshot_id === "string" && data.snapshot_id) onSnapshot?.(data.snapshot_id);
    const image = (data?.images?.[1] ?? data?.images?.[0])?.url;
    return { name: data?.name?.trim() || fallback, ...(image ? {image} : {}) };
  } catch (error) {
    missingContent(error);
    return { name: fallback };
  }
}

function withQuery(
  endpoint: string,
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const url = new URL(endpoint, "https://api.spotify.com");

  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== "") {
      url.searchParams.set(key, `${value}`);
    }
  }

  return `${url.pathname}${url.search}`;
}
