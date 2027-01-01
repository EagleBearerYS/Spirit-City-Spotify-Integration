# Spirit Sync setup and troubleshooting

[Installation](#installation) · [Connect Spotify](#connect-spotify) · [Devices](#choose-a-device) · [Custom](#custom-playlists) · [Recovery](#steam-updates-and-recovery) · [Uninstall](#uninstall)

## Installation

1. Launch Spirit City once through Steam, then close the game. This lets the game create its settings. If you already use a personal Custom folder, Spirit Sync leaves it selected.
2. Use the **SpiritSyncSetup.exe** asset from the [project’s GitHub releases](https://github.com/EagleBearerYS/Spirit-City-Spotify-Integration/releases). Choose the version matching this guide, 0.3.0 or newer. GitHub’s automatic source archives are for developers.
3. Open setup. If your game doesn’t appear, in Steam right-click the game and select **Manage → Browse local files**. In setup, click **Browse** and select `SpiritCity.exe` in that directory.
4. Select **Install**. The standard setup includes the runtime. Keep the EXE or download it again when you need it.

The standard install backs up the small Steam launcher and puts Spirit Sync in its place. It leaves the shipping game executable and game assets intact. The [security guide](../SECURITY.md) explains the runtime changes and how to check a download.

<img src="images/installer.png" alt="Spirit Sync Setup showing the detected Steam folder, optional Steam launch setting and Install button" width="550">

<details>
<summary>Keep Steam’s original launcher in place</summary>

Select **Use a Steam launch option** before installing. Click **Copy launch option**, then paste that line into the game’s **Properties → General → Launch Options** in Steam. Save any existing options first.

Use one launch method at a time. Remove the Spirit Sync launch option when you disable the mod, switch to the standard installation or uninstall. Setup leaves Steam account settings under your control.

</details>

## Connect Spotify

The app owner needs Premium for the [Personal Web API tier](https://developer.spotify.com/personal/documentation/web-api/concepts/access-tiers). Access to a particular integration depends on its registered app and [user list](https://developer.spotify.com/personal/documentation/web-api/concepts/user-management). Spirit Sync includes no shared credentials.

1. Sign in to Spotify Desktop. Start Spirit City from Steam and open **Music → Web Music Player → External → Spirit Sync**.
2. Click **Open Spotify Developer Dashboard**. Use the [dashboard](https://developer.spotify.com/dashboard) to open the Web API app you are authorized to use. For your own personal project, [Spotify’s app guide](https://developer.spotify.com/personal/documentation/web-api/concepts/apps) explains registration.
3. Copy the **redirect URI** shown in the game into the app settings. Save it exactly. The default is `http://127.0.0.1:8012/auth/callback`. Spotify requires the numeric [loopback address](https://developer.spotify.com/personal/documentation/web-api/concepts/redirect_uri).
4. Copy the **Client ID** from app settings. Paste it in Spirit Sync and choose **Save and log in to Spotify**. Check the account on Spotify’s consent page before approving. Return to the game after the confirmation.

![The setup screen and redirect URI](images/setup.png)

If you see only **Log in to Spotify**, your Client ID is already configured. If your browser cannot finish setup, check the redirect address, app access and active Spotify account. For a mistaken Client ID, close the game, correct the existing Client ID line in `spirit-sync.env` in the game folder and relaunch.

## Choose a device

Click the device name in Spirit Sync. Choose your PC to transfer the current session from your phone, preserving play or pause. If the PC is missing, choose **Open Spotify Desktop**, then select it when it appears. Opening the app or refreshing the list leaves the current device selected.

![Spotify Connect device picker with the current PC and two other devices](images/devices.png)

- **Automatic** follows the active device. Check the target before pressing Play, especially if you use shared speakers.
- **Offline** means the app stopped responding. Open Spotify on that device with the same account and refresh. If the previous phone is asleep, wake it before transferring.
- **Use device** means Spotify cannot change that device’s volume remotely. Use its physical controls. For the game’s own volume slider, select a generated Custom row first.

## Custom playlists

**Automatic** tries an accessible current playlist or album, the queue and then Liked Songs. It can include Liked Songs and up to three more library playlists. Pick the generated **Spotify** folder for Liked Songs. Spirit City’s built-in Liked songs list is separate.

Open a collection in Spirit Sync and choose **Pin to Custom** to keep it. **Manage Music → Custom** lets you adjust the selection, set the number of songs per list or return to Automatic. When the update finishes, click **Refresh Folders** in Custom and reselect the tile.

![Managing pinned playlists and the number of songs shown in Custom](images/custom.png)

| Limit | What to expect |
| --- | --- |
| 100 songs per folder | Larger lists use numbered parts. The game’s Next and shuffle work inside one part. |
| 32 sources, 5,000 songs total | These limits apply to Custom. The live player loads Spotify pages as you browse. |
| Ctrl+G in lists over 200 songs | Enter the original Spotify position to highlight a song. Press Enter on the row or click it to play. |

The game reads titles from filenames at scan time. A period appears as a middle dot so the title fits the game’s filename rules. On supported Windows systems, native labels transliterate Arabic where the game font cannot display it. Add `SPIRIT_SYNC_NATIVE_ARABIC=original` to the game’s `spirit-sync.env` and restart to keep the script. The live player uses the original metadata.

## Steam updates and recovery

The last game build used for live integration checks was **2.4.1, Steam build 27153197**. Future builds can change the External menu, Custom scanner or music save. Setup warns when it detects a different Steam build.

| What happened | What to do |
| --- | --- |
| Steam updated the game or verified its files | Finish the Steam update, close the game and rerun setup. Choose **Enable**, **Update** or **Repair**. Keep the launch option selected if you use that method. |
| Spirit Sync disappeared from External | Check **Music → Custom** and the [local player](http://127.0.0.1:8012/spirit-sync) while the game runs. The External tile reuses a game thumbnail and can stop working after game updates. |
| The game won’t start | Close the game, choose **Disable** or remove the Steam launch option. Verify the game’s files in Steam. Try the unmodified game before re-enabling Spirit Sync. |
| Setup reports an unknown launcher or unexpected files | Preserve the files. Check for other mods and finish Steam’s update. If a recovery folder is shown, keep it until you’ve confirmed your launcher and settings are intact. |
| Setup shows an access or lock error | Close the game and any standalone bridge. Wait for Steam to finish. Check folder permissions and available space. Keep Windows security protections enabled. |

The initial launcher stays at `SpiritCityBackup.exe`. After a Steam update the latest recognized launcher can be saved separately as `SpiritCitySteamBackup.exe`. Removal keeps an already-restored Steam launcher or restores the most recent verified backup. If the runtime menu changed, reinstalling the same version may leave it unsupported. Include the game build in a [bug report](https://github.com/EagleBearerYS/Spirit-City-Spotify-Integration/issues/new/choose).

## Playback troubleshooting

- **No music** — verify the selected Spotify device and volume. A built-in Spirit City playlist can pause Spotify. Select a Custom song or play from Spirit Sync.
- **Empty Custom list** — wait for sync, refresh folders and select the playlist again. If you have a personal folder or no recognized game save, you can choose `SpiritSync\CustomAudio\Spotify` in the game folder once. Keep your original path if you plan to switch back.
- **Missing playlist tracks** — Spotify controls access. Try the collection’s Play button. If a refresh fails or Spotify limits requests, the last working folders stay in place.
- **Connection problem** — while the game runs, check [bridge health](http://127.0.0.1:8012/api/health) and the most recent `SpiritSync\spirit-sync.log`. Check for another service using port 8012. If you change `PORT`, update Spotify’s registered redirect URI and any custom external URL.
- **Title mismatch** — the native bar follows the selected Custom row. A selection made in Spotify or the web player updates the live view. Selecting a new native row returns control to Custom.

## Uninstall

1. Close the game and remove any Spirit Sync launch option in Steam.
2. Open **SpiritSyncSetup.exe**. **Disable** restores the Steam launcher and keeps the mod files. **Uninstall** removes the program, login, pins, verified generated folders and settings created by setup.
3. Read any warnings about retained files. Earlier versions may have created settings without recording ownership. The uninstaller preserves those settings and the launcher backups. It leaves game saves alone. If needed, reselect your personal music folder in Custom.

To revoke the grant on Spotify too, remove access on [Spotify’s Apps page](https://www.spotify.com/account/apps/). See [privacy and local storage](../PRIVACY.md).
