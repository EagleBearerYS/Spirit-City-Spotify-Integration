# AI Contributor Guide

This file is for automated contributors and future maintainers working on Spirit Sync. It explains what the project is actually trying to do, how the pieces fit together, and which assumptions are easy to get wrong.

## Project Goal

Spirit Sync is a Spotify integration for **Spirit City: Lofi Sessions** on Steam for Windows.

Normal use should run through Spirit City's native **Music -> Custom** list and bottom bar.
**Web Music Player -> External -> Spirit Sync** provides the live Spotify library, search,
direct playback, sign-in and optional pins. An external page cannot populate the game's bottom
bar. Keep the native Custom path operational without a playlist prompt or a required web visit.

Use this product name in public files and releases:

```text
Spirit Sync - Spotify Integration for Spirit City: Lofi Sessions
```

Do not reintroduce names from abandoned predecessor projects. Public docs, release notes, commit messages, executable names, routes, folders, and UI text should use Spirit Sync.

## Architecture

Spirit Sync has four main layers:

1. Local Spotify bridge
2. In-game web player page
3. Replacement game launcher
4. Runtime menu patcher

### Local Spotify Bridge

The TypeScript server lives in `src/` and builds to `dist/`.

- `src/server.ts` owns the loopback listener and exit with the parent launcher.
- `src/app.ts` composes the HTTP routes, authentication and local API.
- `src/signIn.ts` manages short-lived PKCE attempts. A game sign-in returns a quiet result
  page. A standalone browser sign-in returns to the live player. Clear pending attempts on
  logout and serialize token writes so delayed responses cannot restore a previous session.
- `src/music.ts` reads the live catalog. `src/playback.ts` serializes transport and device selection.
  The independent volume queue waits for pending playback or transfers. A slow volume reply
  must never hold up Pause. Ignore stale native retries after device and account changes.
- `src/nativeSync.ts` coordinates native library plans, pins and the short-lived disk writer.
- `src/nativeCache.ts` reassembles generated folders into logical collections. At launch, for
  eligible large pins, validate Spotify access, first page, snapshot or Liked Songs account and
  save dates, limit, time window and complete row digest before reusing the remaining pages.
  A manual refresh bypasses this optimization. `src/coverArt.ts` bounds image reads and concurrency.
- `src/spotify.ts` wraps Spotify Web API calls.
- `src/tokenStore.ts` keeps saved credentials in order with sign-out. For Windows installs,
  `src/windowsSignIn.ts` uses the local runtime's anonymous pipes and current-user DPAPI.
  A valid old grant is migrated on first read. Never fall back to saving plain tokens on failure.
  A source-only server may use plain JSON. Explicit logout clears pins and uses `clear-library`
  for verified generated content after pending operations settle. Never clear on lost connectivity.
- `src/config.ts` loads `.env` and `spirit-sync.env`.
- `src/pkce.ts` handles Spotify Authorization Code with PKCE.

The bridge listens on `127.0.0.1:8012` by default. Keep the redirect URI on `127.0.0.1`; Spotify and the config loader intentionally avoid `localhost`.

Important routes:

```text
GET  /
GET  /spirit-sync
GET  /ingame
GET  /spotify
GET  /spotify-ui
GET  /native-export
GET  /login
GET  /auth/callback
GET  /auth/result/:outcome
GET  /player
GET  /api/health
POST /api/session/start
POST /api/setup/client
POST /api/open-login
POST /api/open-dashboard
POST /api/open-releases
POST /api/open-spotify
POST /logout
GET  /api/music/home
GET  /api/music/tracks
GET  /api/music/search
POST /api/music/refresh
GET  /api/native-library
POST /api/native-library/refresh
POST /api/native-library/pin
POST /api/native-library/folder
GET  /api/config
GET  /api/status
GET  /api/now-playing
GET  /api/token
GET  /api/native-export/selection
GET  /api/native-export
POST /api/native-export
GET  /api/import-tracks
GET  /api/player/devices
POST /api/player/device
POST /api/player/seek
POST /api/player/transfer
POST /api/player/play
POST /api/player/pause
POST /api/player/next
POST /api/player/previous
POST /api/player/shuffle
POST /api/player/repeat
POST /api/player/volume
```

`/api/token` exists only for Web Playback SDK modes. Default Connect mode denies the request.
Do not expose the bridge outside the local machine.

### Browser Pages

The static UI lives in `public/`.

- `public/ingame.html` at `/`, `/spirit-sync` and `/ingame` is the live player. `music.js` boots it.
  `catalog.js` and `track-window.js` handle browsing, `transport.js` playback, `device-picker.js`
  Spotify Connect, `volume.js` target-specific volume, `custom-pins.js` pins and `client-setup.js` first-run configuration.
  `song-jump.js` supports Ctrl+G for lists over 200 songs. Resolve a requested position using
  original Spotify offsets, including unavailable items. Only an explicit play starts music.
  The device picker can open Spotify Desktop through its library deep link when the local
  computer is missing. Keep discovery separate from transfer. Only a device selection can
  move a phone session, and closing the picker cancels extra discovery requests.
  Keep rows in place while the picker is open. Disable disappeared devices immediately.
  An explicit device click checks the live source even if discovery listed the destination
  as active. Transfer once with the source play state, preserving paused sessions.
- `public/export.html` at `/native-export` manages optional native selections. From the player
  it opens in a same-origin dialog so closing it preserves the current track, scroll position
  and playlist. It never blocks launch.
- `public/index.html` at `/player` and `public/player.js` remain available for browser and SDK diagnostics.

Inside the game, playback defaults to `remote`: control Spotify Desktop or another existing Spotify Connect device through the local bridge and Spotify Web API. `SPOTIFY_PLAYBACK_MODE` / `SpotifyPlaybackMode` can still be set to `device` for the experimental Web Playback SDK device or `auto` to try that device before falling back to remote control. Do not rely on Spirit City's embedded CEF reliably becoming a Spotify playback device.

### Replacement Launcher

`tools/SpiritSyncLauncher` publishes as `SpiritCity.exe` for install into the game root.

The installer keeps the real small root launcher as:

```text
<Spirit City>\SpiritCityBackup.exe
```

Then it copies the Spirit Sync launcher to:

```text
<Spirit City>\SpiritCity.exe
```

A newer stock launcher restored by Steam goes to `SpiritCitySteamBackup.exe`. Preserve the
initial backup. The optional `--no-exe-replace` install leaves the stock root launcher in place.
Its Steam launch option invokes the sidecar with `--spirit-sync-steam %command%`.

The launcher starts a private Node bridge with explicit game, token, preference and owner paths.
Only a loopback readiness check gates the game. Login, native refresh and device discovery run
alongside the game. The launcher starts the shipping executable and binds the watcher to its PID.
The optional CEF fallback handles the known Peaceful Piano entry. On 2.4.1, a Custom track can
also reset an open Spirit Sync page to an empty YouTube home while the game remembers that tile
as open. Recover only the same recently observed local player target after a matching native
selection. Never redirect the initial homepage, searches, other videos or a different page.

- Seed `ImportFolderAddress` once to the stable parent `SpiritSync\CustomAudio\Spotify`. Back up
  the save and preserve existing personal folders. Never create a speculative save or overwrite an
  unrecognized property. The game's Refresh Folders button picks up new subfolders during play.
  A fresh game can have no Custom save at all. Only offer Link folder if the installed writer reports
  `customFolderLinked: false`. Return the generated folder path only on explicit same-origin requests.
  Never send the existing personal folder path to the UI. After opening the instructions,
  observe only the Custom save's metadata for up to two minutes. On a change use the read-only
  `check-folder` command and the existing player status response. Never rebuild to check a link.
- `POST /api/session/start` uses the current account without waiting for a playlist choice.
  Automatic uses an accessible active album or playlist, then the queue, then Liked Songs.
  Include Liked Songs and up to three additional library playlists where available. Pins and the
  manager persist sources beside the token store in `.spirit-sync-native-export.json`.
- `sync-library` accepts metadata over stdin and writes only under its own `CustomAudio` folder.
  The version 2 manifest covers all generated subfolders. Use 100 tracks per source by default,
  at most 32 sources and 5,000 rows in total. Retain context positions and duplicate occurrences.
  Never prefix names with a visible number and period. The game cuts the bar at the first period.
  `NativeOrder` uses fixed-width zero-width characters for ordinal sorting. Enforce ordinal
  comparison in .NET and PowerShell because linguistic comparisons can ignore these keys.
  `NativeLabels` transliterates Arabic runs with local Windows ICU for unsupported native fonts.
  Keep original metadata intact. `SPIRIT_SYNC_NATIVE_ARABIC=original` opts out.
- Keep each physical folder at 100 rows or fewer. The game drops rows after 1,000 and loading
  gets slower as tile size grows. Numbered parts have contiguous zero-based `partStart` fields
  (0, 100, …), one shared source, name and sync key. Singles omit `partStart`. A 5,000-song
  library needs at most 81 folders for 32 distinct sources. The writer returns separate counts
  for logical `playlists` and physical `folders`. Lookup, duplicate offsets and queue tails use
  the logical collection. Native controls and relative paths use the actual folder.
- `NativeCover` verifies generated PNGs by hash. A modified picture or WAV must never be removed
  as generated content. `LibraryEdit` journals small changes in `.spotify-edit` and uses manifest
  replacement as its commit point. Recover before reading the live library.
- Validate and stage a complete library, reuse immutable WAVs, and preserve the last good tree
  if Spotify fails or files are unrecognized. Version 1 mirrors migrate from nested manifests.
  Generic offline slots are a last resort for a first launch without usable real rows.

If Spirit Sync fails, the launcher should fall back to starting the game without the integration.

### Runtime Menu Patcher

`tools/SpiritCityRuntimePatch` scans the running Spirit City process and replaces the first known external music entry in memory:

- visible label becomes `Spirit Sync`;
- the external URL becomes `http://127.0.0.1:8012/spirit-sync` by default.

In `watch` mode it also monitors:

```text
%LOCALAPPDATA%\SpiritCity\Saved\SaveGames\SCLS_MusicPlayer.sav
```

`NativeSession` reads the active game's music save and importer log, then feeds `NativePlayback`.
One controller handles row selection, pause/resume, volume, shuffle, loop and four-second
enforcement. Built-in music pauses Spotify. Native and in-game commands share the bridge queue.
An explicit live player command owns playback until a newer native transport action. A volume,
shuffle or repeat edit alone must not override a live pause. Measure automatic advance from the
logged WAV load, including under shuffle or repeat, independently of HTTP retries. A playing
save after a pause can precede a new row by a few frames. Allow up to 300 ms for that row
before resuming the previous song. Keep direct row, pause and mute handling responsive.
If a new mute overlaps a resume or selection, send the mute first and continue processing
Pause while the acknowledgement is pending. Do not apply a saved volume on startup.

Play state is read from `SCLS_MusicPlayer.sav` by detecting the presence of the `IsPlaying` property name, because the game serializes that property only while playing and omits it when paused. Do not "simplify" this to read a boolean value byte expecting 0/1 when paused — the property is absent, not false, when paused.

This is a runtime patch because the current game build stores the Web Music Player list in cooked Unreal data, not in an easy plain JSON file. Keep the patcher conservative and fail-safe. It should only run against the Spirit City process and should tolerate no matches.

The patcher is specific to the currently observed Steam build. If the game updates and the entry stops appearing, inspect the new external music strings and update the replacement table.

### Installer And Uninstaller

The primary Windows download is `SpiritSyncSetup.exe`. Its WPF UI reuses the same scripts
for installation, upgrades, repair, disabling and removal. It checks stable GitHub releases
only on request. Preserve the explicit target requirement on unattended actions. Keep the
payload isolated from credentials or scripts beside the EXE. The compatibility ZIP keeps
both root-level executables.

```text
SpiritSyncInstaller.exe
SpiritSyncUninstaller.exe
```

The ZIP uses thin .NET wrappers around the same scripts.

```text
scripts/install-spirit-sync-launcher.ps1
scripts/uninstall-spirit-sync-launcher.ps1
```

The installer copies the built bridge, runtime patcher, launcher, package files, and dependencies into:

```text
<Spirit City>\SpiritSync
```

It creates or preserves:

```text
<Spirit City>\spirit-sync.env
```

The uninstaller restores the most recent recognized stock launcher. In a dedicated double-click console it prompts to restore only, remove the integration or cancel. CLI calls remove managed files by default and preserve unrelated files. `--keep-files` only restores the launcher. The install inventory records settings ownership. Remove any sidecar launch option when uninstalling.

## Config And Credentials

Never commit local credentials or token stores.

Ignored local files include

```text
.env
spirit-sync.env
spirit-sync.log
.spotify-tokens.json
artifacts/
dist/
node_modules/
bin/
obj/
.spirit-city-snapshots/
```

Release users can configure Spotify from `.env` in the extracted release folder before running the installer. The installer can seed `<Spirit City>\spirit-sync.env` from that file.

Supported config names:

```env
PORT=8012
SPOTIFY_CLIENT_ID=...
SPOTIFY_REDIRECT_URI=http://127.0.0.1:8012/auth/callback
SPOTIFY_CLIENT_SECRET=
SPOTIFY_USER=...
SPOTIFY_DEVICE_NAME=Spirit Sync
SPOTIFY_PLAYBACK_MODE=remote
SPIRIT_SYNC_EXTERNAL_URL=http://127.0.0.1:8012/spirit-sync
```

Compatibility aliases are also accepted:

```env
ClientID=...
ClientSecret=
SpotifyUser=...
SpotifyDeviceName=Spirit Sync
SpotifyPlaybackMode=remote
SpiritSyncExternalUrl=http://127.0.0.1:8012/spirit-sync
```

Client secret is accepted for compatibility, but PKCE means it is not required.

## Build And Package

For source development:

```powershell
npm ci --ignore-scripts
npm run test:all
dotnet build tools\SpiritSyncLauncher\SpiritSyncLauncher.csproj -c Release
dotnet build tools\SpiritCityRuntimePatch\SpiritCityRuntimePatch.csproj -c Release
dotnet build tools\SpiritSyncInstaller\SpiritSyncInstaller.csproj -c Release
dotnet build tools\SpiritSyncUninstaller\SpiritSyncUninstaller.csproj -c Release
dotnet build tools\SpiritSyncSetup\SpiritSyncSetup.csproj -c Release
```

For a release package:

```powershell
.\scripts\build-release-package.ps1 -Version 0.3.0
```

Expected output:

```text
artifacts\SpiritSyncSetup.exe
artifacts\SpiritSync-0.3.0-windows.zip
```

The zip must include:

```text
SpiritSyncInstaller.exe
SpiritSyncUninstaller.exe
bin\SpiritCity.exe
bin\SpiritCityRuntimePatch.exe
bin\node.exe
bin\NODE-LICENSE.txt
README.md
spirit-sync.env.example
dist\
public\
scripts\
node_modules\
```

The `-NoBundledNode` option creates only a separate `-no-node.zip` for Node.js 22+ on PATH.

Do not commit `artifacts/`. Run `tests/setup.test.ps1 -Setup artifacts\SpiritSyncSetup.exe`
and check both hashes before attaching the setup and ZIP to a release.

## Test Checklist

Use this checklist before publishing a functional release. Run `npm run test:all` first and run `tests/install.test.ps1` and `tests/launcher.test.ps1` with `-ReleaseRoot` against an extracted package in isolation. Include `-LargeLibrary` for uninstall, `node tests/library-stress.mjs <extracted-root> --full` for the writer and `python tests/ui-layout.py` for compact and large layouts. `python tests/browser-package.py <extracted-root>` exercises the real browser, local bridge and writer with simulated Spotify endpoints and desktop openers.

1. Run `npm run build`.
2. Build the launcher, patcher, installer, and uninstaller .NET projects.
3. Run `.\scripts\build-release-package.ps1 -Version <version>`.
4. Confirm the zip has both install and uninstall EXEs at the root.
5. Confirm the zip does not include `.env` or `.spotify-tokens.json`.
6. Run `SpiritSyncInstaller.exe` from the extracted release folder.
7. Verify the game root contains `SpiritSync`, `spirit-sync.env`, replacement `SpiritCity.exe`, and `SpiritCityBackup.exe`.
8. Start the installed bridge or launch the game, then verify `http://127.0.0.1:8012/spirit-sync` returns the in-game page.
9. Open **Music -> Web Music Player -> External** in game and verify the `Spirit Sync` entry appears.
   Play a Custom row, return to External and confirm the live player and device picker are reachable.
10. Open **Music -> Custom**, check automatic lists and Pin to Custom followed by Refresh Folders, and verify the native list/bar show the mirrored track/artist filenames and playlist/album folder.
11. Verify selecting multiple native rows starts their exact mapped Spotify URIs; verify play/pause, next/previous, volume, shuffle, and repeat, and verify a normal built-in Spirit City list pauses Spotify.
12. Run `SpiritSyncUninstaller.exe` and verify the original `SpiritCity.exe` is restored.
13. Reinstall afterward if the local machine should remain patched for continued testing.

Before release, scan committed files and the zip for:

- predecessor project names;
- local assistant/tool names;
- secrets, tokens, and private app credentials;
- accidental build output committed to git.

## Current Limitations

The historical 2.4.1 findings below remain useful. On Steam build 27153197 (CL 2284), an unmodified game also confirmed nested Custom playlists, live Refresh Folders, alphabetical filenames and encoded WAV lengths. A live release test is still required after changes to either side.

- The external tile currently reuses an existing game thumbnail.
- The in-game page defaults to Web API remote control of an existing Spotify device. Acting as its own Spotify Connect device is experimental and depends on Spotify's Web Playback SDK working inside Spirit City's embedded CEF browser.
- The native bottom song bar reads Custom audio filenames. Visible filenames start with `<title> - <artist>`. Replace internal periods with middle dots to keep the full text available. Generic `Spotify NN` rows exist only as a first-launch fallback.
- **Arbitrary live title mutation is still a confirmed hard limit — do NOT re-attempt memory patching of the bar title.** Investigated exhaustively in 2.4.1 with three escalating experiments: (1) patching the track's source FStrings updates the Music *list* view but not the bottom bar; (2) patching the bar's `.wav` path string (both writable copies) does not change the bar on a track change; (3) patching *every* copy including read-only (via VirtualProtect) still does not change it. A memory-wide search for displayed text returned no direct string while visible; the bar is rasterized Slate glyphs and its title is baked from the filename at folder-scan time. Use truthful filenames, pin and refresh folders for native list changes, and show live Spotify metadata on the External page.
- **The whole native bottom bar drives Spotify**: play/pause, volume, shuffle, repeat/loop, next, and previous. Volume/shuffle/repeat come from `SCLS_MusicPlayer.sav`; the exact current row normally comes from the logged WAV size (see "Native track selection" below). A real manifest starts the exact URI and retains the original album/playlist context or ordered URI remainder. Save-driven volume/shuffle/repeat remain only-on-change with a per-session baseline, so entering the proxy does not clobber Spotify's existing state.
- A native row must never be sent as a one-track request. Playlist/album manifests always start their
  full context with an offset, including under shuffle. Liked Songs/queue manifests always send the
  ordered URI remainder. The bridge applies the native shuffle state after establishing that context,
  so playback can continue rather than stopping after the selected song.
- The [December 2026 corrections](https://developer.spotify.com/personal/documentation/web-api/references/changes/december-2026) allow reading accessible user-owned playlists beyond the signed-in user’s own playlists. Let Spotify decide visibility. On 403/404 use a queue fallback for Automatic, but report a blocked explicit pin. Network errors, 429 and failed refreshes must leave the last working library intact.
- Native built-in list playback pauses Spotify through the runtime patcher's save-file monitor (verified working). On a fresh launch the game may auto-start a built-in list, which keeps Spotify paused until you play the Spotify Custom proxy track instead.
- Runtime menu patching depends on strings observed in the current Steam build. The External entry's YouTube URL and "Peaceful Piano" label were both still present and patchable in 2.4.1.

## Verified Native Save Behavior

Confirmed by toggling native music in-game and diffing `%LOCALAPPDATA%\SpiritCity\Saved\SaveGames`:

- `SCLS_MusicPlayer.sav` serializes the `IsPlaying` BoolProperty **only while playing** and omits the whole property when paused (playing save ~1903 bytes, paused ~1863 bytes). So the presence of the `IsPlaying` property name is itself the play signal; the patcher matches that name. The class name `SAVE_Sessions_MusicPlayer_C` does not contain "IsPlaying", so there is no false match.
- The same save also carries `currentVolume` (DoubleProperty 0-1, updated when the volume slider moves), `isShuffle`, and `isLoop` (both BoolProperty, serialized **only while on**, same presence pattern as `IsPlaying`). The proxy controller forwards these to Spotify (`/api/player/volume`, `/api/player/shuffle`, `/api/player/repeat`; loop on -> repeat `context`). The save does NOT record the current track index — next/previous are not here (see below).
- Custom-imported playlists get `currentPlaylistID` in `[200, 300)` (e.g. "Liked songs" = 200, the first imported folder = 201). The Spotify-proxy detector keys on this range.
- `SCLS_CustomMusic.sav` stores only `ImportFolderAddress`. The track list is NOT stored — the game **auto-scans that folder on launch** and builds the custom playlist (folder name = playlist/album, file name = track title). This is why seeding the import folder makes the proxy playlist appear without a manual import.
- **`ImportFolderAddress` must follow UE's FString encoding or the proxy silently fails to appear.** An ASCII-only path serializes as UTF-8 with a **positive** length; a path containing ANY non-ASCII character (e.g. a Japanese or accented artist folder) MUST serialize as **UTF-16LE with a NEGATIVE** length (magnitude = code units including the null terminator). Writing non-ASCII as positive-length UTF-8 makes the game read the bytes as Latin-1, look for a folder that does not exist, and show only the built-in "Liked songs" slot (id 200). The launcher's writer (`TryReplaceTaggedString`) and both readers (launcher + patcher `TryFindTaggedString`/`ReadImportFolderAddress`) handle both encodings; correctness is byte-round-trip verified. ASCII artists happened to work before this fix because UTF-8 == ASCII.
- On a fresh launch the save's `currentPlaylistID` can briefly reflect the previous session until the game rewrites it, so the patcher's first reads after launch may lag the visible UI.

### Native track selection

The save has no track index. Each padded, duration-matched WAV has a unique byte count in
the root manifest. On this game build `LogRuntimeAudioImporter` logs the encoded size followed
by a successful import marker. `AudioImportLog` follows only a new session's successful WAV
decodes. Reject startup history, incomplete lines and failures. File-change events wake the
controller immediately, backed by a 35 ms poll. A pause/resume usually has no new decode.

When the game does not log a usable signal, `LoadedPathFallback` retains the bounded, read-only
loaded-path detector. Generic slots still map relative skips. Keep the expensive fallback lazy,
avoid scanning while paused, and keep native playback independent of the optional menu patch.
Disable selection detection with `--no-native-track-skip`. The older `trackscan` diagnostic expects
an individual WAV subfolder.

Albums and playlists use context with a URI offset or a positional offset for duplicate tracks.
Liked Songs and queue rows retain an ordered remainder up to 100 tracks, wrapping the final row
to avoid a one-track request. Apply shuffle after play, never by truncating the queue.
A naturally aligned advance should preserve Spotify's current position.

### Patcher lifecycle (must stop with the game)

The runtime patcher runs in `watch` mode and drives Spotify from this session’s **new saves and WAV decodes** — play/pause each poll plus a 4s enforcement that re-pauses (built-in track active) or re-resumes (proxy active) so an external change can't desync it while the game is up. Because it acts on the save, not on a live game signal, it MUST stop when the game stops; otherwise an orphaned patcher keeps pausing/resuming Spotify every 4s for the full `--duration-sec` (12h), which the user experiences as **Spotify starting and pausing on its own**. The launcher kills the patcher on a clean game exit, but that path is skipped if the launcher itself is force-killed (e.g. Steam's Stop button) or the game is relaunched. Two defenses cover this: (1) every controller checks the game's `process.HasExited` at the top of each poll and self-terminates within ~1.5s of exit, independent of the launcher; (2) the launcher calls `StopOrphanedRuntimePatchers()` to kill any leftover `SpiritCityRuntimePatch` before starting a new one. Verified by force-killing the launcher and then the game: the orphaned patcher exited ~2s later. The 4s enforcement itself is correct **while the game runs** — do not remove it; only the missing liveness check was the bug.

## Useful Investigation Tools

`scripts/snapshot-spirit-city-state.ps1` snapshots local Spirit City data before and after manual in-game changes. Use it when investigating whether a real custom Web Music Player entry can be seeded through saves or user data instead of runtime memory patching.

`tools/SpiritCityAssetProbe` is for exploring cooked Unreal assets. It is auxiliary and not part of the normal release flow.

## Safety Rules

- Treat the game install directory as user data.
- Preserve `SpiritCityBackup.exe` whenever it exists.
- Do not delete or replace files outside the resolved Spirit City game root.
- Keep installer and uninstaller operations reversible.
- Keep the local bridge bound to loopback.
- Make game-launch failure paths start Spirit City normally whenever possible.
- Keep public-facing text brand-clean and focused on Spirit Sync.
