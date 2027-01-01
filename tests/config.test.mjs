import assert from "node:assert/strict";
import test from "node:test";
import { playbackScopes } from "../dist/config.js";

test("Connect asks only for playback controls and library reads, SDK access is opt-in", () => {
  const connect = [
    "user-read-playback-state", "user-modify-playback-state",
    "playlist-read-private", "playlist-read-collaborative", "user-library-read",
  ];
  const sdk = [...connect, "streaming", "user-read-email", "user-read-private"];
  assert.deepEqual(playbackScopes("remote").sort(), connect.sort());
  for (const mode of ["auto", "device"]) {
    assert.deepEqual(playbackScopes(mode).sort(), sdk.sort());
  }
  playbackScopes("remote").push("streaming");
  assert.deepEqual(playbackScopes("remote").sort(), connect);
});
