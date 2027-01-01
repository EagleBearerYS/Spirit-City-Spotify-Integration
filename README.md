# Spirit Sync - Spotify Integration for Spirit City: Lofi Sessions

Control Spotify from **Spirit City: Lofi Sessions** on Steam for Windows. Search for a song, browse Liked Songs or move playback from your phone to your PC without leaving the game. There’s no playlist import step.

**0.3.0 preview** · The source and screenshots show the release candidate. The installer is in testing. The [public 0.1.0 build](https://github.com/EagleBearerYS/Spirit-Sync/releases/tag/v0.1.0) uses a different setup and player.

[Setup guide](docs/guide.md) · [Releases](https://github.com/EagleBearerYS/Spirit-Sync/releases) · [Report a bug](https://github.com/EagleBearerYS/Spirit-Sync/issues/new/choose) · [Privacy](PRIVACY.md)

![Spirit Sync open inside Spirit City’s Music → External menu, with the room, playlist, device and controls visible](docs/images/in-game.jpg)

[See the player up close](docs/images/library.png) · [Choose a device](docs/guide.md#choose-a-device) · [Use the game’s bottom bar](docs/guide.md#custom-playlists)

## Install and connect with 0.3.0

You’ll need **Windows 10 or 11 x64**, the Steam game, Spotify Premium, a Spotify Connect device such as the desktop app, and access to a Spotify Web API app. Spotify’s [access tiers](https://developer.spotify.com/personal/documentation/web-api/concepts/access-tiers) determine which accounts can connect.

1. Close the game. Run **SpiritSyncSetup.exe** from the release and choose **Install**. Setup finds Steam libraries automatically.
2. Open Spotify Desktop and launch Spirit City from Steam. Go to **Music → Web Music Player → External → Spirit Sync**.
3. Follow the in-game instructions to add the redirect URI to your [Spotify app](https://developer.spotify.com/dashboard). The default is `http://127.0.0.1:8012/auth/callback`.
4. Paste the app’s **Client ID** and finish signing in through Spotify in your browser. Keep your client secret private.

<details>
<summary>See the connection screen</summary>

![First-run instructions with the Spotify dashboard, redirect URI and Client ID field](docs/images/setup.png)

</details>

## Play music

| In the game | What you can do |
| --- | --- |
| **Music → Custom** | Pick a generated playlist and use Spirit City’s bottom bar for play, pause, skips, volume, shuffle and loop. |
| **External → Spirit Sync** | Search Spotify, browse playlists and albums, or jump to a song in a long list with **Ctrl+G**. |
| **Device name** | Choose where to listen. Select your computer to move an existing phone session to desktop. |
| **Pin to Custom** | Keep a playlist in the native player. Use **Refresh Folders** in Custom to see changes during the same session. |

Spotify plays the audio. Spirit Sync gives the native player silent placeholders with song titles, artists and artwork. The bottom bar follows the selected Custom row. The live player shows what Spotify is actually playing.

## Update or uninstall

Run **the same setup app**. Use **Check for updates** to find the latest stable release, then run the newer setup to keep your login and pins. If a Steam update restores the original launcher, close the game and choose **Enable** or **Repair**. Choose **Disable** to keep your settings or **Uninstall** to remove Spirit Sync. [Game updates and recovery](docs/guide.md#steam-updates-and-recovery)

[Release notes](CHANGELOG.md) · [Security](SECURITY.md) · [Build from source](https://github.com/EagleBearerYS/Spirit-Sync/blob/main/CONTRIBUTING.md) · [License](LICENSE)

Spirit Sync is an unofficial, non-commercial community project. It is independent of Spotify, Mooncube Games and Valve. Screenshots use fictional library data and original sample artwork.
