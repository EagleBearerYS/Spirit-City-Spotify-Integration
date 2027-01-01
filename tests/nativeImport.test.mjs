import assert from "node:assert/strict";
import test from "node:test";
import { SpotifyApiError } from "../dist/spotify.js";

import {
  clampImportLimit,
  readTracks,
  resolveNativeImportTracks,
  toImportTrack,
} from "../dist/nativeImport.js";

function spotifyTrack(id, name = `Track ${id}`, artist = "Artist", durationMs = 123_000) {
  return {
    name,
    uri: `spotify:track:${id}`,
    type: "track",
    duration_ms: durationMs,
    artists: [{ name: artist }],
  };
}

function mockSpotify(handler) {
  const endpoints = [];
  return {
    endpoints,
    async request(endpoint) {
      endpoints.push(endpoint);
      const data = await handler(endpoint);
      return { status: 200, data };
    },
  };
}

test("tracks skipped near the limit preserve positions and fetch the next complete page", async () => {
  const spotify = mockSpotify(endpoint => {
    const url = new URL(endpoint, "https://example.invalid");
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = Number(url.searchParams.get("limit"));
    return {items:Array.from({length:limit}, (_, i) => (offset+i >= 49 && offset+i < 73)
      ? null : {item:spotifyTrack(i+offset)}), next:"next"};
  });
  const result = await readTracks(spotify, "spotify:playlist:p", 50);
  assert.equal(result.length,50);
  assert.equal(result[49].contextPosition,73);
  assert.equal(spotify.endpoints.length,2);
});

test("a 5,000-song playlist retains the final song and fetches only its 100 pages", async () => {
  const spotify = mockSpotify(endpoint => {
    const offset = Number(new URL(endpoint, "https://example.invalid").searchParams.get("offset"));
    return {items:Array.from({length:50}, (_,i) => ({item:spotifyTrack(offset+i)})), next:"next"};
  });
  const result = await readTracks(spotify, "spotify:playlist:test", 5000);
  assert.equal(spotify.endpoints.length, 100);
  assert.equal(result.length, 5000);
  assert.equal(result.at(-1).contextPosition, 4999);
  assert.equal(result.at(-1).uri, "spotify:track:4999");
});

test("uses Spotify's 2026 playlist items endpoint and retains the context", async () => {
  const spotify = mockSpotify((endpoint) => {
    if (endpoint === "/me/player") {
      return { context: { uri: "spotify:playlist:owned", type: "playlist" } };
    }
    if (endpoint.startsWith("/playlists/owned?")) {
      return { name: "Focus Mix", images:[{url:"large"},{url:"https://i.scdn.co/image/mix"}] };
    }
    if (endpoint === "/playlists/owned/items?limit=30") {
      return {
        items: [
          { item: spotifyTrack("one", "One") },
          { item: spotifyTrack("two", "Two") },
        ],
      };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });

  const result = await resolveNativeImportTracks(spotify, 30);

  assert.equal(result.source, "spotify:playlist:owned");
  assert.equal(result.name, "Focus Mix");
  assert.equal(result.image, "https://i.scdn.co/image/mix");
  assert.deepEqual(result.tracks.map((track) => track.uri), [
    "spotify:track:one",
    "spotify:track:two",
  ]);
  assert.ok(spotify.endpoints.includes("/playlists/owned/items?limit=30"));
  assert.ok(!spotify.endpoints.some((endpoint) => endpoint.includes("/tracks?")));
});

test("falls back to the live queue for a public playlist whose items are forbidden", async () => {
  const spotify = mockSpotify((endpoint) => {
    if (endpoint === "/me/player") {
      return { context: { uri: "spotify:playlist:public", type: "playlist" } };
    }
    if (endpoint.startsWith("/playlists/public?")) {
      return { name: "Public Mix" };
    }
    if (endpoint === "/playlists/public/items?limit=3") {
      throw new SpotifyApiError(403, "Forbidden");
    }
    if (endpoint === "/me/player/queue") {
      return {
        currently_playing: spotifyTrack("current", "Current"),
        queue: [
          { name: "Podcast", uri: "spotify:episode:skip", duration_ms: 99_000 },
          spotifyTrack("next", "Next"),
          spotifyTrack("later", "Later"),
        ],
      };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });

  const result = await resolveNativeImportTracks(spotify, 3);

  assert.equal(result.source, "spotify:queue");
  assert.equal(result.name, "Public Mix");
  assert.deepEqual(result.tracks.map((track) => track.uri), [
    "spotify:track:current",
    "spotify:track:next",
    "spotify:track:later",
  ]);
});

test("uses an album as a playable native context", async () => {
  const spotify = mockSpotify((endpoint) => {
    if (endpoint === "/me/player") {
      return { context: { uri: "spotify:album:album1", type: "album" } };
    }
    if (endpoint === "/albums/album1") {
      return { name: "Album One" };
    }
    if (endpoint === "/albums/album1/tracks?limit=2") {
      return { items: [spotifyTrack("a"), spotifyTrack("b")] };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });

  const result = await resolveNativeImportTracks(spotify, 2);

  assert.equal(result.source, "spotify:album:album1");
  assert.equal(result.name, "Album One");
  assert.equal(result.tracks.length, 2);
});

test("uses the playlist explicitly selected by the native export manager", async () => {
  const spotify = mockSpotify((endpoint) => {
    if (endpoint.startsWith("/playlists/chosen?")) {
      return { name: "Chosen Mix" };
    }
    if (endpoint === "/playlists/chosen/items?limit=2") {
      return {
        items: [
          { item: spotifyTrack("chosenOne") },
          { item: spotifyTrack("chosenTwo") },
        ],
      };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });

  const result = await resolveNativeImportTracks(
    spotify,
    2,
    "spotify:playlist:chosen",
  );

  assert.equal(result.source, "spotify:playlist:chosen");
  assert.equal(result.name, "Chosen Mix");
  assert.equal(result.tracks.length, 2);
  assert.ok(!spotify.endpoints.includes("/me/player"));
});

test("uses explicitly selected Liked Songs without requiring active playback", async () => {
  const spotify = mockSpotify((endpoint) => {
    if (endpoint === "/me/tracks?limit=1") {
      return { items: [{ track: spotifyTrack("likedExplicit") }] };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });

  const result = await resolveNativeImportTracks(
    spotify,
    1,
    "spotify:liked",
  );

  assert.equal(result.source, "spotify:liked");
  assert.deepEqual(result.tracks.map((track) => track.uri), [
    "spotify:track:likedExplicit",
  ]);
  assert.ok(!spotify.endpoints.includes("/me/player"));
});

test("falls back to Liked Songs when playback and queue are unavailable", async () => {
  const spotify = mockSpotify((endpoint) => {
    if (endpoint === "/me/player" || endpoint === "/me/player/queue") {
      throw new SpotifyApiError(404, "No active device");
    }
    if (endpoint === "/me/tracks?limit=2") {
      return {
        items: [
          { track: spotifyTrack("liked") },
          { track: { ...spotifyTrack("local"), is_local: true } },
        ],
      };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });

  const result = await resolveNativeImportTracks(spotify, 2);

  assert.equal(result.source, "spotify:liked");
  assert.equal(result.name, "Liked Songs");
  assert.deepEqual(result.tracks.map((track) => track.uri), [
    "spotify:track:liked",
  ]);
});

test("normalizes limits and filters non-track objects", () => {
  assert.equal(clampImportLimit(undefined, 30), 30);
  assert.equal(clampImportLimit(0, 30), 30);
  assert.equal(clampImportLimit(99, 30), 99);
  assert.equal(clampImportLimit(1.6, 30), 2);

  assert.equal(toImportTrack({ uri: "spotify:episode:nope" }), null);
  assert.equal(
    toImportTrack({ ...spotifyTrack("local"), is_local: true }),
    null,
  );
  assert.deepEqual(toImportTrack(spotifyTrack("ok", "  Name  ", "  Artist  ")), {
    title: "Name",
    artist: "Artist",
    uri: "spotify:track:ok",
    durationMs: 123_000,
  });
});
