# Contributing to Spirit Sync

Use a Windows x64 development machine with Node.js 22 or newer, npm, the .NET 10 SDK, .NET Framework 4.8 targeting pack and PowerShell. For browser tests install Python 3, Playwright and its Chromium build. See [the architecture guide](AGENTS.md) for game-specific behavior.

## Local development

```powershell
npm ci --ignore-scripts
npm run test:all
```

For a standalone bridge, create a private `.env` from `.env.example`, set your authorized Client ID and run `npm run dev`. Open `http://127.0.0.1:8012/spirit-sync`. The standalone development server uses a plain JSON sign-in file. Avoid shared directories. Never commit or send local credentials.

## Build and verify a Windows release

Set the version in both package files. Use a clean checkout. The standard build downloads the pinned Node.js distribution and verifies the archive, binary and signature. The one-file setup includes the same program files as the compatibility ZIP. The ZIP also has separate command-line tools for existing workflows. The optional `-NoBundledNode` switch builds a separate ZIP for machines with Node.js on PATH.

```powershell
npm run test:all
.\scripts\build-release-package.ps1
.\tests\release.test.ps1
$version = (Get-Content -Raw .\package.json | ConvertFrom-Json).version
$package = ".\artifacts\qa-$version"
Expand-Archive ".\artifacts\SpiritSync-$version-windows.zip" $package
.\tests\setup.test.ps1 -Setup .\artifacts\SpiritSyncSetup.exe
.\tests\install.test.ps1
.\tests\install.test.ps1 -ReleaseRoot $package -LargeLibrary
.\tests\launcher.test.ps1 -ReleaseRoot $package
node tests/package-smoke.mjs $package
node tests/library-stress.mjs $package --full
python tests/ui-layout.py
python tests/browser-package.py $package
```

Use a new empty extraction folder each time. The installer and launcher tests create isolated fixtures. Add `-UpgradeFrom <previous-extracted-folder>` for a 0.2.x or newer installation. For 0.1.0, run `tests\legacy-upgrade.test.ps1 -Setup <new-setup> -LegacyRoot <old-extracted-folder>`. This test recreates the old layout without running its installer. Do not point any test at a live game folder.

### Configured test builds

The default build omits Spotify registration. For a private test, register `http://127.0.0.1:8012/auth/callback` on your app and confirm the test account has [access](https://developer.spotify.com/personal/documentation/web-api/concepts/user-management). A configured build lets the player sign in through Spotify without entering app settings. It cannot expand the app’s [access tier](https://developer.spotify.com/personal/documentation/web-api/concepts/access-tiers).

Set `SPIRIT_SYNC_PUBLISHER_CLIENT_ID` in the build process to the authorized app’s **public Client ID**. Anyone with the package can read this value. Never supply a client secret, refresh token or another app’s ID.

```powershell
.\scripts\build-release-package.ps1 -WithSpotifyApp
.\tests\release.test.ps1 -WithSpotifyApp
```

Both outputs go to `artifacts\with-spotify-app\`. Run the same clean installation and browser tests against those outputs. The browser test checks that the player opens without a dashboard visit, settings edit or playback action. Keep personal builds out of public releases.

### Final checks

- Recreate the fictional player screenshots with `python tests/release-screenshots.py`. Capture the full game and Custom list separately in Spirit City with sample data.
- Inspect setup layouts with `dotnet run --project tests/Setup.Tests -c Release -- artifacts\setup-preview`.
- Test the real game only with a consenting account and a known audio output. Check the native bar, External view, device transfer, Steam repair and uninstall. Record which builds were tested.
- Review the Git diff and both artifacts for credentials, machine-specific data and unintended files. Verify hashes against the draft assets. Keep the version marked as a preview until the candidate is approved for distribution.

## Submitting changes

Keep fixes focused. Include a regression test or a short reproduction. For UI changes include a compact-window screenshot with fictional data. For changes touching saves or installation, demonstrate how unrelated files and the stock launcher are preserved.

Use the [issue forms](https://github.com/EagleBearerYS/Spirit-Sync/issues/new/choose) for bugs and feature requests. Follow [SECURITY.md](SECURITY.md) for private reports.
