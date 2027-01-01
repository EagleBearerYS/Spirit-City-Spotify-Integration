import test from "node:test";
import assert from "node:assert/strict";
import { CoverArt, fetchThumbnail, thumbnailUrl } from "../dist/coverArt.js";

const image = "https://mosaic.scdn.co/300/abc";
const list = { source: "spotify:playlist:first", name: "First", image,
  tracks: [{ title: "One", uri: "spotify:track:one", durationMs: 60000, image: "https://i.scdn.co/private" }] };
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
const picture = (bytes = jpeg) => new Response(bytes, {headers:{"content-type":"image/jpeg"}});

test("only Spotify thumbnail hosts on normal HTTPS can supply a native tile", () => {
  for (const url of [image, "https://i.scdn.co/image/x", "https://image-cdn-ak.spotifycdn.com/image/key?hash=1"])
    assert.ok(thumbnailUrl(url));
  for (const url of ["", "bad", "http://i.scdn.co/x", "https://127.0.0.1:8012/api/token",
    "https://mosaic.scdn.co.bad.example/300", "https://user@i.scdn.co/", "https://i.scdn.co:9000/",
    "https://open.spotify.com/playlist/id", "file:///C:/cover.png", "https://i.scdn.co/" + "x".repeat(5000)])
    assert.equal(thumbnailUrl(url), null);
});

test("cover requests are anonymous, deduplicated, and strip expiring URLs from the writer payload", async () => {
  let requests = 0;
  const cache = new CoverArt(async (url, init) => {
    requests++;
    assert.equal(String(url), image);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.deepEqual(Object.keys(init.headers), ["accept"]);
    return picture();
  });
  const prepared = await cache.prepare([list, { ...list, source: "spotify:album:second" }, { ...list, source: "spotify:liked" }]);
  assert.equal(prepared[0].coverData, jpeg.toString("base64"));
  assert.equal(prepared[1].coverData, prepared[0].coverData);
  assert.equal(prepared[2].coverData, undefined);
  assert.doesNotMatch(JSON.stringify(prepared), /https?:|private/);
  assert.equal((await cache.prepare([list]))[0].coverData, prepared[0].coverData);
  assert.equal(requests, 1);
});

test("an unreachable CDN preserves the last tile, then retries on refresh with bounded concurrency", async () => {
  let pending = 0, peak = 0, attempts = 0;
  const covers = new CoverArt(async () => {
    peak = Math.max(peak, ++pending);
    await new Promise(r => setTimeout(r, 2));
    pending--;
    if (++attempts === 1) throw new Error("offline");
    return picture();
  });
  const batch = Array.from({length:32}, (_,i) => ({...list, source:"spotify:playlist:p" + i, image:image + i}));
  const first = await covers.prepare(batch);
  assert.equal(first.filter(p => p.keepCover).length, 1);
  assert.equal(first.filter(p => p.coverData).length, 31);
  assert.equal(peak, 4);
  assert.ok((await covers.prepare(batch)).every(p => p.coverData));
  assert.ok(!JSON.stringify(first).includes("mosaic"));
});

test("redirects, malformed images, oversized buffers and non-image content never reach the renderer", async () => {
  for (const res of [
    new Response(null, { status: 302, headers:{location: "http://127.0.0.1:8012/"}}),
    new Response("not a picture"), picture([1, 2, 3]), picture(Buffer.alloc(1024 * 1024 + 1)),
    new Response(jpeg, { headers: { "content-type":"image/jpeg", "content-length":"99999999" } }),
  ]) {
    await assert.rejects(fetchThumbnail(thumbnailUrl(image), AbortSignal.timeout(500), async () => res));
  }
});
