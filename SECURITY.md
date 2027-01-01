# Security

## Report a security problem

Use [GitHub’s private vulnerability form](https://github.com/EagleBearerYS/Spirit-City-Spotify-Integration/security/advisories/new). Include the Spirit Sync version, Windows version, relevant feature, impact and the smallest safe reproduction you have. Keep real credentials, account details and private playlists out of reports. Please keep security findings private while they’re being addressed.

General bugs go to the [public issue tracker](https://github.com/EagleBearerYS/Spirit-City-Spotify-Integration/issues/new/choose). Fixes target the current development branch and latest release. Older builds may require an upgrade.

## Verify a download

Download from [this repository’s releases](https://github.com/EagleBearerYS/Spirit-City-Spotify-Integration/releases). The setup app is unsigned. Windows may show an unknown-publisher warning. Check the source and compare the SHA-256 hash with the value on the matching release before running the file.

```powershell
Get-FileHash -LiteralPath .\SpiritSyncSetup.exe -Algorithm SHA256
```

Stop if the value differs or the file comes from an unexpected source. A matching [file hash](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/get-filehash) checks the bytes against that release. It cannot verify the publisher’s identity. Keep Windows security protections on.

## What changes on the machine

- Setup runs under your account and calls bundled installation scripts through Windows PowerShell. It checks the embedded package before extraction. It uses a temporary working folder and checks the game folder before changing managed files.
- A standard install backs up the stock launcher and replaces the small root `SpiritCity.exe`. You can choose a Steam launch option to leave that file in place. The shipping game binary stays untouched.
- During play a helper changes a known External menu entry in the running game, reads music events and monitors the game process. This can trigger security alerts. The optional browser fallback uses the game’s local CEF debugging interface. The launch argument `--spirit-sync-no-cef-watch` disables that fallback.
- The bridge listens on `127.0.0.1` and checks host and browser origin. The standard Connect mode keeps bearer tokens out of the player pages. Experimental Web Playback SDK modes expose a local token endpoint to operate the browser device. Local programs running on your machine are part of the trust boundary. Never forward either port.
- Spotify sign-in uses PKCE. The installed bridge protects saved tokens with Windows under your account. Keep credentials, settings, logs, recovery folders and saves private. [Privacy and disconnect instructions](PRIVACY.md)
- Update checks run only on request. Setup checks GitHub for a stable release and opens the project’s official page when you ask. It never silently installs downloaded code.

If an account may have been exposed, [revoke the app’s access](https://www.spotify.com/account/apps/) and remove local access before testing again.
