import { nativeExportPage, type SpotifyPlaylistSummary } from "./nativeExport.js";
import {
  type SpotifyRequestClient, type SpotifyTrackObject,
  toImportTrack, trackPage,
} from "./nativeImport.js";
import { InputError } from "./playback.js";

type Album = SpotifyPlaylistSummary & {
  artists?: Array<{ name: string }>;
  total_tracks?: number;
};
type Page<T> = { items?: Array<T | null>; next?: string | null; total?: number };

function collection(item: Album | null, kind: "playlist" | "album") {
  if (!item?.id || !/^[A-Za-z0-9]+$/.test(item.id)) return [];
  return [{
    source: "spotify:" + kind + ":" + item.id,
    name: item.name || "Untitled",
    image: (item.images?.[1] ?? item.images?.[0])?.url ?? "",
    owner: item.owner?.display_name ?? item.artists?.map(artist => artist.name).join(", ") ?? "",
    trackCount: item.items?.total ?? item.tracks?.total ?? item.total_tracks ?? null,
  }];
}

export function pageOffset(value: unknown) {
  const offset = Number(value ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw new InputError("Invalid page.");
  return offset;
}

// Only short-lived, per-session metadata is cached. Keep the catalog accessible even if
// the Windows Custom folder is missing or the game is using a personal music directory.
export class MusicLibrary {
  private readonly cache = new Map<string, { expires: number; result: Promise<unknown> }>();
  constructor(private readonly spotify: SpotifyRequestClient) {}

  clear() { this.cache.clear(); }

  preferences(pinned: string[], firstPageOnly: boolean) {
    const pages = firstPageOnly ? 1 : 10;
    return this.cached("settings:" + pages + ":" + pinned.join(","),
      () => nativeExportPage(this.spotify, pinned, pages));
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const found = this.cache.get(key);
    if (found && found.expires > Date.now()) return found.result as Promise<T>;
    if (this.cache.size >= 60) this.cache.delete(this.cache.keys().next().value!);
    const result = load().catch(error => {
      if (this.cache.get(key)?.result === result) this.cache.delete(key);
      throw error;
    });
    this.cache.set(key, { result, expires: Date.now() + 45_000 });
    return result;
  }

  home(offset = 0) {
    return this.cached("home:" + offset, async () => {
      const { data } = await this.spotify.request<Page<SpotifyPlaylistSummary>>(
        "/me/playlists?limit=50&offset=" + offset,
      );
      const items = data?.items ?? [];
      return {
        collections: items.flatMap(item => collection(item, "playlist")),
        next: data?.next && items.length ? offset + items.length : null,
        total: data?.total ?? items.length,
      };
    });
  }

  tracks(source: string, offset = 0) {
    if (!/^spotify:(liked|(playlist|album):[A-Za-z0-9]+)$/.test(source))
      throw new InputError("Choose an album, a playlist, or Liked Songs.");
    return this.cached(source + ":" + offset, () => trackPage(this.spotify, source, offset));
  }

  search(text: string, offset = 0) {
    const q = text.trim();
    if (!q || q.length > 200 || offset > 1000) throw new InputError("Enter a shorter search or start a new search.");
    const query = new URLSearchParams({ q, type: "track,album,playlist", limit: "10", offset: String(offset) });
    return this.cached("search:" + query, async () => {
      const { data } = await this.spotify.request<{
        tracks?: Page<SpotifyTrackObject>;
        albums?: Page<Album>;
        playlists?: Page<SpotifyPlaylistSummary>;
      }>("/search?" + query);
      const more = data?.tracks?.next || data?.albums?.next || data?.playlists?.next;
      return {
        tracks: (data?.tracks?.items ?? []).map(toImportTrack).filter(track => track !== null),
        playlists: (data?.playlists?.items ?? []).flatMap(item => collection(item, "playlist")),
        albums: (data?.albums?.items ?? []).flatMap(item => collection(item, "album")),
        next: more && offset < 1000 ? offset + 10 : null,
      };
    });
  }
}
