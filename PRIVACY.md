# Spirit Sync privacy notice

Spirit Sync is a local Windows mod. It has no hosted account service, analytics, advertising or automatic crash uploads. The maintainers receive only information you choose to send, for example in a GitHub report.

## What connects to the internet

- **Spotify** handles sign-in in your browser and plays the music on your selected device. Spirit Sync uses Spotify’s Web API to read playlists, Liked Songs, available devices and playback state, and to send your search and playback requests. Spotify and its image servers receive normal request information, including your IP address. See [Spotify’s privacy policy](https://www.spotify.com/legal/privacy-policy/).
- **Permissions** in the standard Connect mode cover playlist and library reads, playback status and control. The optional browser device modes also request streaming, email and private profile access for the Web Playback SDK. [Spotify explains the scopes](https://developer.spotify.com/personal/documentation/web-api/concepts/scopes).
- **GitHub** receives a request when you check for updates or follow a support or release link. Setup sends its version and requests public release information. It sends no Spotify data, library contents or game paths. See [GitHub’s privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).

## What stays on the PC

| Data | How Spirit Sync uses it |
| --- | --- |
| Spotify app and settings | A configured build includes the registered app’s public Client ID. The game’s `spirit-sync.env` stores local settings and can override that ID. No client secret is required. |
| Saved Spotify sign-in | The installed bridge stores tokens in `SpiritSync\.spotify-tokens.json` using [Windows protection for the current user](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope). It converts a valid older plain-text file on first use. An uninstalled source checkout can use plain JSON. |
| Custom music | Local pins, track names, artists, Spotify identifiers, artwork and silent audio placeholders let the game display and control music. The last working copy survives a connection failure. These files are readable by anyone with access to the folder. |
| Game integration | The launcher can back up a recognized Custom save and set its import folder. The controller reads music settings and audio import events while Spirit City runs. The External menu fallback watches the game’s embedded browser locally. |
| Folder setup | If the game needs a folder selection, **Link folder** displays the generated folder’s path locally. It can contain your Windows username. **Copy folder** copies it to your clipboard. |
| Diagnostics | The installed launcher starts a limited session log at `SpiritSync\spirit-sync.log` each time it runs. It records timing, counts, process events and error types. Inspect it before sharing any excerpt. |

Setup keeps settings, login and pins during an update or repair. Windows protection cannot protect against other software running as you. Use a trusted Windows account and keep the bridge and game browser ports local.

## Disconnect or remove your data

1. In Spirit Sync, open the menu and choose **Log out of Spotify**. Confirm to clear the local login, pins and verified generated library. Use **Music → Custom → Refresh Folders** to refresh the game’s existing view.
2. To withdraw access at Spotify, visit [Apps](https://www.spotify.com/account/apps/) and remove access for the app you used. [Spotify’s instructions](https://support.spotify.com/article/spotify-on-other-apps/)
3. To remove the software and installer-owned settings, close the game and run **SpiritSyncSetup.exe → Uninstall**. **Disable** keeps local data. Modified files, recovery folders, older settings of unknown ownership, launcher backups and game saves can remain. Review any warnings on shared PCs.

For reports involving personal data or account access, use the [private reporting channel](SECURITY.md#report-a-security-problem).
