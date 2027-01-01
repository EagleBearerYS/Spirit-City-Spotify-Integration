import fs from "node:fs/promises";
import { writeJson } from "./atomicJson.js";
import { DEFAULT_NATIVE_IMPORT_LIMIT } from "./nativeImport.js";

import type { SpotifyRequestClient } from "./nativeImport.js";

export const AUTO_EXPORT_SOURCE = "auto";
export const LIKED_EXPORT_SOURCE = "spotify:liked";

export type NativeExportSelection = {
  configured: boolean;
  sources: string[];
  limit: number;
  source: string;
  updatedAt: string | null;
};

export type NativeExportOption = {
  source: string;
  name: string;
  kind: "automatic" | "liked" | "playlist" | "album";
  owner: string;
  trackCount: number | null;
  exportable: boolean;
  spotifyUrl: string;
  image?: string;
};

type StoredNativeExportSelection = {
  source?: unknown;
  sources?: unknown;
  limit?: number;
  updatedAt?: unknown;
};

export type SpotifyPlaylistSummary = {
  images?: Array<{url: string}>;
  collaborative?: boolean;
  external_urls?: { spotify?: string };
  id?: string;
  items?: { total?: number };
  name?: string;
  owner?: { id?: string; display_name?: string };
  tracks?: { total?: number };
  uri?: string;
};

export class NativeExportStore {
  constructor(private readonly filePath: string) {}

  async reset({ verify = false } = {}): Promise<NativeExportSelection> {
    // Sign-out may be the first action on a PC with an overridden preference
    // path. Don't remove unrelated data if that path was set incorrectly.
    if (verify) {
      const info = await fs.lstat(this.filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!info) return defaultSelection();
      if (!info.isFile() || info.size > 128 * 1024) throw new Error("Unexpected preference file.");
      const saved = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      if (!normalizeSources(saved?.sources ?? saved?.source) ||
          Object.keys(saved).some(key => !["source", "sources", "limit", "configured", "updatedAt"].includes(key)))
        throw new Error("Unrecognized preferences.");
      const current = await fs.lstat(this.filePath);
      if (info.ino !== current.ino || info.size !== current.size || info.mtimeMs !== current.mtimeMs)
        throw new Error("The preference file changed during sign-out.");
    }
    await fs.rm(this.filePath, { force: true });
    return defaultSelection();
  }

  async read(): Promise<NativeExportSelection> {
    try {
      const parsed = JSON.parse(
        await fs.readFile(this.filePath, "utf8"),
      ) as StoredNativeExportSelection;
      const sources = normalizeSources(parsed.sources ?? parsed.source);
      if (!sources) {
        return defaultSelection();
      }

      return {
        configured: true,
        source: sources[0],
        sources,
        limit: normalizeLimit(parsed.limit),
        updatedAt:
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return defaultSelection();
      }

      // A corrupt preference must never prevent the bridge or game from starting. The automatic
      // source remains the safe fallback and the manager can overwrite the file on the next save.
      return defaultSelection();
    }
  }

  async write(sourceValue: unknown, limit?: unknown): Promise<NativeExportSelection> {
    const sources = normalizeSources(sourceValue);
    if (!sources) {
      throw new Error("Invalid native Spotify export source.");
    }

    const selection: NativeExportSelection = {
      configured: true,
      source: sources[0], sources, limit: normalizeLimit(limit),
      updatedAt: new Date().toISOString(),
    };
    await writeJson(this.filePath, selection);
    return selection;
  }
}

export function normalizeSources(value: unknown): string[] | null {
  const items: unknown[] = Array.isArray(value) ? value : [value];
  if (!items.length || items.length > 32 || !items.every(item => normalizeNativeExportSource(item))) return null;
  return [...new Set(items as string[])];
}

export function normalizeLimit(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 5000
    ? value : DEFAULT_NATIVE_IMPORT_LIMIT;
}

export function normalizeNativeExportSource(value: unknown): string | null {
  if (value === AUTO_EXPORT_SOURCE || value === LIKED_EXPORT_SOURCE) {
    return value;
  }

  return typeof value === "string" &&
    /^spotify:(playlist|album):[A-Za-z0-9]+$/.test(value)
    ? value
    : null;
}

export async function listNativeExportOptions(
  spotify: SpotifyRequestClient,
  pinned: string[] = [],
): Promise<NativeExportOption[]> {
  return (await nativeExportPage(spotify, pinned, 10)).options;
}

// A small game window should be usable after a single page, even for an
// account with thousands of playlists. The player serves subsequent pages.
export async function nativeExportPage(spotify: SpotifyRequestClient, pinned: string[], pages = 1) {
  const [liked, first] = await Promise.all([
    spotify.request<{ total?: number }>("/me/tracks?limit=1"),
    spotify.request<PlaylistPage>("/me/playlists?limit=50&offset=0"),
  ]);
  const options: NativeExportOption[] = [
    {
      source: AUTO_EXPORT_SOURCE,
      name: "Automatic (current Spotify context)",
      kind: "automatic",
      owner: "Spirit Sync",
      trackCount: null,
      exportable: true,
      spotifyUrl: "",
    },
    {
      source: LIKED_EXPORT_SOURCE,
      name: "Liked Songs",
      kind: "liked",
      owner: "Your Spotify library",
      trackCount: finiteCount(liked.data?.total),
      exportable: true,
      spotifyUrl: "https://open.spotify.com/collection/tracks",
    },
  ];

  const seen = new Set<string>();
  let next: number | null = 0;
  for (let page = 0; page < pages && next !== null; page++) {
    const data: PlaylistPage | null = page === 0 ? first.data :
      (await spotify.request<PlaylistPage>("/me/playlists?limit=50&offset=" + next)).data;
    const playlists: SpotifyPlaylistSummary[] = data?.items ?? [];

    for (const playlist of playlists) {
      if (!playlist) continue;
      const source = playlist.uri ??
        (playlist.id ? `spotify:playlist:${playlist.id}` : "");
      if (!normalizeNativeExportSource(source) || seen.has(source)) {
        continue;
      }

      seen.add(source);
      options.push({
        source,
        name: playlist.name?.trim() || "Untitled playlist",
        kind: "playlist",
        image: (playlist.images?.[1] ?? playlist.images?.[0])?.url,
        owner: playlist.owner?.display_name?.trim() || "Spotify user",
        trackCount: finiteCount(
          playlist.items?.total ?? playlist.tracks?.total,
        ),
        // Access depends on visibility. Let the items endpoint decide at sync time.
        exportable: true,
        spotifyUrl: playlist.external_urls?.spotify ?? "",
      });
    }

    next = data?.next && playlists.length ? next + (data.limit || playlists.length) : null;
  }

  // Search results may be albums or playlists outside /me/playlists. Always keep
  // pinned entries visible so even a now-private playlist can be unpinned.
  const loadPin = async (source: string) => {
    const [, kind, id] = /^spotify:(album|playlist):([A-Za-z0-9]+)$/.exec(source) ?? [];
    if (!id || seen.has(source)) return;
    seen.add(source);
    const { data } = await spotify.request<SpotifyPlaylistSummary & {
      total_tracks?: number; artists?: { name: string }[];
    }>("/" + kind + "s/" + id + (kind === "playlist" ? "?fields=name,owner,images,items(total)" : ""))
      .catch(() => ({ data: null }));
    options.push({
      source, name: data?.name || (kind === "album" ? "Pinned album" : "Pinned playlist"),
      kind: kind === "album" ? "album" : "playlist",
      image: (data?.images?.[1] ?? data?.images?.[0])?.url,
      owner: data?.owner?.display_name ?? data?.artists?.map(artist => artist.name).join(", ") ?? "",
      trackCount: finiteCount(data?.total_tracks ?? data?.items?.total ?? data?.tracks?.total),
      exportable: true, spotifyUrl: "https://open.spotify.com/" + kind + "/" + id,
    });
  };
  for (let start = 0; start < pinned.length; start += 3)
    await Promise.all(pinned.slice(start, start + 3).map(loadPin));
  const builtins = options.slice(0, 2);
  const playlists = options.slice(2).sort((left, right) => {
    if (left.exportable !== right.exportable) {
      return left.exportable ? -1 : 1;
    }
    return left.name.localeCompare(right.name, undefined, {
      sensitivity: "base",
    });
  });
  return { options: [...builtins, ...playlists], next };
}

type PlaylistPage = { items?: SpotifyPlaylistSummary[]; limit?: number; next?: string | null };

export function defaultSelection(): NativeExportSelection {
  return {
    configured: false,
    sources: [AUTO_EXPORT_SOURCE, LIKED_EXPORT_SOURCE],
    limit: DEFAULT_NATIVE_IMPORT_LIMIT,
    source: AUTO_EXPORT_SOURCE,
    updatedAt: null,
  };
}

function finiteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : null;
}
