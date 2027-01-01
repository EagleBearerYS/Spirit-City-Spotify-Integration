# Release notes

## 0.3.0 · Release candidate

- **One Windows setup app** finds Steam libraries, installs the mod, preserves existing sign-ins during upgrades and can repair, disable or uninstall it. An optional Steam launch setting keeps the original executable in place.
- **Browser sign-in** lets invited testers use a configured build without developer setup. Spirit Sync checks library access before saving the login and explains how to recover from cancellation or a missing invite.
- **Browse directly** in the game. Search, Liked Songs, playlists and albums work without a startup import. The player adjusts to compact windows and can jump to a position in a large list.
- **Native playback** uses track titles and artists, playlist artwork and ordered folders of up to 100 tracks. Covers leave space for game labels. Rapid changes to playback settings are detected even when two saves share a timestamp. Pin up to 32 sources with a combined 5,000 tracks.
- **Link folder** helps first-time players set up the optional Custom list. It appears when Spirit City still needs a folder selection.
- **Spotify Connect** lets you move a paused or playing session to another available device. Volume follows the selected device, including mute and device-specific restrictions.
- **Recovery and privacy** include Steam launcher backups, guarded file replacement, Windows protection for saved logins, tighter browser access and explicit disconnect cleanup.
- **Updates** are user-initiated. Run a newer setup to update in place.

### Upgrading from an older build

Close the game. Run the new setup over your existing installation. You may see a Spotify consent screen if the older grant lacks library permissions. In Custom, select **Refresh Folders** and reselect the playlist. Remove any old Spirit Sync Steam launch option if you’re switching to the standard installation.

### Known limits

The External menu depends on the game build. The native bar shows the selected Custom row. Use the live player for changes made directly in Spotify. Some devices restrict remote volume. Spotify controls which playlists are accessible. [Setup and recovery](docs/guide.md)

## 0.1.0

[First public test build](https://github.com/EagleBearerYS/Spirit-Sync/releases/tag/v0.1.0) with separate install and removal tools. Its setup and player differ from 0.3.0.
