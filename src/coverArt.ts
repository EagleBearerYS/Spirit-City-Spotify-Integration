import type { NativeImportResult } from "./nativeImport.js";

// Fetch only the thumbnail returned by Spotify, without any account headers.
// Signed/temporary URLs stay in memory and never become part of a native manifest.
const limit = 1024 * 1024;

export function thumbnailUrl(raw: string | undefined): URL | null {
  if (!raw || raw.length > 4096) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        !/^(?:(?:i|mosaic|image|image-cdn-[a-z]+)\.scdn\.co|(?:image-cdn-[a-z]+|image|image-cdn)\.spotifycdn\.com)$/.test(url.hostname))
      return null;
    return url;
  } catch { return null; }
}

export async function fetchThumbnail(url: URL, signal: AbortSignal, request = fetch): Promise<string> {
  const res = await request(url, {
    redirect: "error", credentials: "omit", signal,
    headers: { accept: "image/jpeg,image/png" },
  });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > limit ||
      !/^image\/(?:jpeg|png)(?:;|$)/i.test(res.headers.get("content-type") ?? "")) {
    await res.body?.cancel();
    throw new Error("Unavailable thumbnail.");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of res.body) {
    length += chunk.byteLength;
    if (length > limit) throw new Error("Thumbnail exceeds the size limit.");
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks);
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) &&
      !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    throw new Error("Unsupported thumbnail.");
  return bytes.toString("base64");
}

// Keep cover latency bounded even with 32 pinned playlists or an offline CDN.
// The playlist writer can retain its previous cover or provide a local fallback.
export class CoverArt {
  private readonly cache = new Map<string, { expires: number; data: Promise<string> }>();
  constructor(private readonly request = fetch) {}

  async prepare(lists: NativeImportResult[]) {
    const prepared = lists.map(({ source, name, tracks, image, syncKey }) => ({
      source, name,
      ...(syncKey ? {syncKey} : {}),
      // The native writer doesn't need the individual 5,000 album URLs.
      tracks: tracks.map(({ image: _image, ...t }) => t),
      coverData: undefined as string | undefined,
      keepCover: Boolean(thumbnailUrl(image)),
    }));
    const deadline = AbortSignal.timeout(3500);
    let next = 0;
    const worker = async () => {
      while (next < lists.length && !deadline.aborted) {
        const index = next++;
        const list = lists[index];
        if (list.source === "spotify:liked") continue;
        const url = thumbnailUrl(list.image);
        if (!url) continue;
        let entry = this.cache.get(url.href);
        if (!entry || entry.expires <= Date.now()) {
          if (this.cache.size >= 32) this.cache.delete(this.cache.keys().next().value!);
          const signal = AbortSignal.any([deadline, AbortSignal.timeout(2000)]);
          entry = { expires: Date.now() + 15 * 60_000, data: fetchThumbnail(url, signal, this.request) };
          this.cache.set(url.href, entry);
        }
        try {
          prepared[index].coverData = await entry.data;
          prepared[index].keepCover = false;
        }
        catch {
          if (this.cache.get(url.href) === entry) this.cache.delete(url.href);
        }
      }
    };
    await Promise.all(Array.from({length: Math.min(4, lists.length)}, worker));
    return prepared;
  }
}
