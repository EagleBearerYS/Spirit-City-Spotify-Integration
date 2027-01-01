import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  listNativeExportOptions,
  NativeExportStore,
  normalizeNativeExportSource,
} from "../dist/nativeExport.js";

function mockSpotify(handler) {
  const endpoints = [];
  return {
    endpoints,
    async request(endpoint) {
      endpoints.push(endpoint);
      return { status: 200, data: await handler(endpoint) };
    },
  };
}

test("normalizes only supported native export sources", () => {
  assert.equal(normalizeNativeExportSource("auto"), "auto");
  assert.equal(
    normalizeNativeExportSource("spotify:playlist:AbC123"),
    "spotify:playlist:AbC123",
  );
  assert.equal(normalizeNativeExportSource("spotify:liked"), "spotify:liked");
  assert.equal(normalizeNativeExportSource("spotify:album:albumId"), "spotify:album:albumId");
  assert.equal(normalizeNativeExportSource("spotify:artist:nope"), null);
  assert.equal(normalizeNativeExportSource("spotify:playlist:bad/path"), null);
});

test("allows followed playlists to be checked for access alongside owned and collaborative ones", async () => {
  const spotify = mockSpotify((endpoint) => {
    if (endpoint === "/me") {
      return { id: "current-user" };
    }
    if (endpoint === "/me/tracks?limit=1") {
      return { total: 41, items: [] };
    }
    if (endpoint === "/me/playlists?limit=50&offset=0") {
      return {
        limit: 50,
        next: "next-page",
        items: [
          {
            uri: "spotify:playlist:owned",
            name: "My Focus",
            owner: { id: "current-user", display_name: "Me" },
            items: { total: 12 },
            external_urls: { spotify: "https://open.spotify.com/playlist/owned" },
          },
          {
            uri: "spotify:playlist:followed",
            name: "Followed Mix",
            owner: { id: "someone-else", display_name: "Someone" },
            items: { total: 99 },
          },
          {
            uri: "spotify:playlist:collab",
            name: "Shared Mix",
            collaborative: true,
            owner: { id: "friend", display_name: "Friend" },
            tracks: { total: 8 },
          },
        ],
      };
    }
    if (endpoint === "/me/playlists?limit=50&offset=50") {
      return { limit: 50, next: null, items: [] };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });

  const options = await listNativeExportOptions(spotify);

  assert.equal(options[0].source, "auto");
  assert.equal(options[1].source, "spotify:liked");
  assert.equal(options[1].trackCount, 41);
  assert.equal(
    options.find((option) => option.source === "spotify:playlist:owned")
      .exportable,
    true,
  );
  assert.equal(
    options.find((option) => option.source === "spotify:playlist:collab")
      .exportable,
    true,
  );
  assert.equal(
    options.find((option) => option.source === "spotify:playlist:followed")
      .exportable,
    true,
  );
  assert.ok(
    spotify.endpoints.includes("/me/playlists?limit=50&offset=50"),
  );
});

test("persists a native export choice and reports whether setup is complete", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "spirit-sync-native-export-"),
  );
  const file = path.join(directory, "selection.json");

  try {
    const store = new NativeExportStore(file);
    assert.deepEqual(await store.read(), {
      configured: false,
      source: "auto",
      sources: ["auto", "spotify:liked"],
      limit: 100,
      updatedAt: null,
    });

    const written = await store.write("spotify:playlist:chosen");
    assert.equal(written.configured, true);
    assert.equal(written.source, "spotify:playlist:chosen");
    assert.equal((await store.read()).source, "spotify:playlist:chosen");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
