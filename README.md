# Spirit Sync - Spotify Integration for Spirit City: Lofi Sessions

Control Spotify from **Spirit City: Lofi Sessions** on Steam for Windows. Search for a song, browse Liked Songs or move playback from your phone to your PC without leaving the game. There’s no playlist import step.

**0.3.0 preview** · The source and screenshots show the release candidate. The installer is in testing. The [public 0.1.0 build](https://github.com/EagleBearerYS/Spirit-Sync/releases/tag/v0.1.0) uses a different setup and player.

[Setup guide](docs/guide.md) · [Releases](https://github.com/EagleBearerYS/Spirit-Sync/releases) · [Report a bug](https://github.com/EagleBearerYS/Spirit-Sync/issues/new/choose) · [Privacy](PRIVACY.md)

![Spirit Sync open inside Spirit City’s Music → External menu, with the room, playlist, device and controls visible](docs/images/in-game.jpg)

[See the player up close](docs/images/library.png) · [Choose a device](docs/guide.md#choose-a-device) · [Use the game’s bottom bar](docs/guide.md#custom-playlists)

<details>
<summary>See pinned playlists in Music → Custom</summary>

![Spirit City’s Custom view showing pinned playlists with individual covers, a selected track and its title and artist in the bottom bar](docs/images/pinned.jpg)

Choose **Pin to Custom** on a playlist. If you see **Link folder**, follow the one-time instructions. After that, use **Refresh Folders** in Custom. [Manage pinned playlists](docs/guide.md#custom-playlists)

</details>

## Install and connect with 0.3.0

You’ll need **Windows 10 or 11 x64**, the Steam game, Spotify Premium and a Spotify Connect device such as the desktop app. The preview has no open public sign-in. Access depends on the [registered Spotify app](https://developer.spotify.com/personal/documentation/web-api/concepts/access-tiers).

1. Close the game. Run **SpiritSyncSetup.exe** and choose **Install**. Setup finds your Steam library.
2. Open Spotify Desktop and launch Spirit City from Steam. With a configured build, **sign in through Spotify** in your browser.
3. In the game, open **Music → External → Spirit Sync**. Choose a device and a song. You can also sign in from this screen.

The source build ships without a Spotify registration. If you see **Set up Spirit Sync** or **Invite needed**, follow the [connection guide](docs/guide.md#connect-spotify).

## Play music

| In the game | What you can do |
| --- | --- |
| **Music → Custom** | Pick a generated playlist and use Spirit City’s bottom bar for play, pause, skips, volume, shuffle and loop. |
| **External → Spirit Sync** | Search Spotify, browse playlists and albums, or jump to a song in a long list with **Ctrl+G**. |
| **Device name** | Choose where to listen. Select your computer to move an existing phone session to desktop. |
| **Pin to Custom** | Keep a playlist in the native player. [Link the folder once if prompted](docs/guide.md#custom-playlists), then use **Refresh Folders** to see changes. |

Spotify plays the audio. Spirit Sync gives the native player silent placeholders with song titles, artists and artwork. The bottom bar follows the selected Custom row. The live player shows what Spotify is actually playing.

## Update or uninstall

Run **the same setup app**. Use **Check for updates** to find the latest stable release, then run the newer setup to keep your login and pins. If a Steam update restores the original launcher, close the game and choose **Enable** or **Repair**. Choose **Disable** to keep your settings or **Uninstall** to remove Spirit Sync. [Game updates and recovery](docs/guide.md#steam-updates-and-recovery)

[Release notes](CHANGELOG.md) · [Security](SECURITY.md) · [Build from source](https://github.com/EagleBearerYS/Spirit-Sync/blob/main/CONTRIBUTING.md) · [License](LICENSE)

Spirit Sync is an unofficial, non-commercial community project. It is independent of Spotify, Mooncube Games and Valve. Screenshots use fictional library data and original sample artwork.
