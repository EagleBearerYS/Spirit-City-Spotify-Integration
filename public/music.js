import { $, api, dismissNotice, notify } from "./music-ui.js";
import { Catalog } from "./catalog.js";
import { Transport } from "./transport.js";
import { DevicePicker } from "./device-picker.js";
import { setupCustomDialog } from "./preferences-dialog.js";
import { ClientSetup } from "./client-setup.js";
import { setupSongJump } from "./song-jump.js";
import { openLogout } from "./logout.js";

const embedded = location.pathname === "/spirit-sync" || location.pathname === "/ingame";
let config, authorized, sdkStarted, openPanel;
const setup = new ClientSetup(async () => {
  config = { ...config, hasClientId: true, canConfigureClient: false };
  setAuthorized(false);
  await connect();
});
const catalog = new Catalog(
  (track, body) => player.play(track, body),
  () => player.toggle(),
  handleError,
);
const player = new Transport(
  (uri, playing, context, blocked) => catalog.markPlaying(uri, playing, context, blocked),
  status => {
    setAuthorized(status.connected && status.authorizationReady !== false);
    if (!authorized) return;
    picker.observe(status.playback);
  },
  handleError,
);

const picker = new DevicePicker(player, showPanel, handleError);
setupCustomDialog(() => showPanel(null), () => catalog.pins.refresh());
setupSongJump(catalog, () => showPanel(null));

function handleError(error) {
  if (error.loginRequired) setAuthorized(false);
  else if (error.status === 409) {
    notify(error.message);
    showPanel("devices");
  } else if ($("welcome").hidden) notify(error.message || "Couldn’t reach Spirit Sync.");
}

function setAuthorized(ready) {
  if (config?.hasClientId === false) ready = false;
  if (ready && authorized === false) {
    location.reload();
    return;
  }
  authorized = ready;
  if (!ready) {
    if ($("customDialog").open) $("customDialog").close();
    if ($("jumpDialog").open) $("jumpDialog").close();
    if (openPanel) showPanel(null);
    const missing = config?.hasClientId === false;
    const canSetup = setup.show(config);
    $("welcome").hidden = false;
    $("notice").hidden = true;
    for (const section of document.querySelectorAll(".topbar, .workspace, .now-playing")) section.inert = true;
    $("welcomeTitle").textContent = missing ? "Set up Spirit Sync" : "Connect Spotify";
    $("welcomeText").hidden = canSetup;
    $("welcomeText").textContent = missing ? "Enter your Spotify client ID in spirit-sync.env and restart the bridge."
      : "Sign in to play your music inside Spirit City.";
    $("connect").hidden = missing;
    if (missing && !canSetup) $("authHint").textContent = "Redirect address " + config.redirectUri;
    player.polling = !missing;
    return;
  }
  if (config && !sdkStarted && ["auto", "device"].includes(config.spotifyPlaybackMode)) {
    sdkStarted = true;
    void startSdk();
  }
}

$("connect").onclick = connect;
async function connect() {
  if (!embedded) {
    location.href = "/login";
    return;
  }
  $("connect").disabled = true;
  try {
    await api("/api/open-login", { body: {} });
    $("authHint").textContent = "Sign in through your browser. This player will update automatically.";
  } catch {
    $("authHint").textContent = "Open " + location.origin + "/login?from=game in your desktop browser.";
  } finally {
    $("connect").disabled = false;
    player.loginPending = true;
    player.schedule(1500);
  }
}

function showPanel(name, refresh = true) {
  openPanel = name;
  for (const panel of ["devices", "menu"]) {
    $(panel + "Panel").hidden = panel !== name;
    $(panel + "Button").setAttribute("aria-expanded", String(panel === name));
  }
  picker.panelChanged(name === "devices", refresh);
}

for (const panel of ["devices", "menu"]) {
  $(panel + "Button").onclick = () => showPanel(openPanel === panel ? null : panel);
}
// In the smallest game window the list is one song tall. Clear old feedback
// as soon as the listener resumes browsing or using a control.
for (const event of ["pointerdown", "wheel", "keydown"]) {
  document.addEventListener(event, () => {
    if (!$("notice").hidden) dismissNotice();
  }, { capture: true, passive: true });
}
document.addEventListener("pointerdown", event => {
  if (openPanel && !event.target.closest(".popover, #menuButton, #devicesButton")) showPanel(null);
});
document.addEventListener("keydown", event => {
  if (!$("welcome").hidden || document.querySelector("dialog[open]")) return;
  if (event.ctrlKey && event.key.toLowerCase() === "g" && catalog.view?.window && catalog.openJump) {
    event.preventDefault();
    catalog.openJump();
    return;
  }
  if (event.key === "Escape") {
    if (openPanel) { $(openPanel + "Button").focus(); showPanel(null); }
    else if (document.body.classList.contains("library-open")) {
      catalog.menu(false);
      $("showLibrary").focus();
    }
    else if ($("search").value) catalog.open(catalog.activeCollection);
  }
  if (event.ctrlKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    showPanel(null);
    $("search").focus();
    $("search").select();
  }
});

$("reload").onclick = () => {
  showPanel(null);
  void catalog.refreshLibrary();
};
const privacy = $("privacyDialog");
$("menuPrivacy").onclick = $("welcomePrivacy").onclick = () => {
  if (openPanel) {
    showPanel(null);
    $("menuButton").focus({ preventScroll: true });
  }
  privacy.showModal();
  $("privacyText").scrollTop = 0;
};
$("closePrivacy").onclick = () => privacy.close();
privacy.onclick = event => { if (event.target === privacy) privacy.close(); };
$("openReleases").onclick = async () => {
  const button = $("openReleases"), hint = $("releaseHint");
  if (button.disabled) return;
  button.disabled = hint.hidden = true;
  try {
    await api("/api/open-releases", { body: {} });
    if (openPanel === "menu") {
      showPanel(null);
      $("menuButton").focus({ preventScroll: true });
    }
  } catch {
    // Keep the address selectable if Windows cannot launch the browser.
    hint.textContent = "Open https://github.com/EagleBearerYS/Spirit-City-Spotify-Integration/releases/latest in your browser.";
    hint.hidden = false;
    hint.scrollIntoView({ block: "nearest" });
  } finally {
    button.disabled = false;
  }
};
$("logOut").onclick = () => {
  showPanel(null);
  $("menuButton").focus({ preventScroll: true });
  openLogout();
};

// Remote playback never downloads the SDK. In experimental modes start it in
// the background, without delaying the library or taking over a playing device.
async function startSdk() {
  try {
    const { connectSdk } = await import("./spotify-sdk.js");
    const session = await connectSdk(config.spotifyDeviceName, id => {
      picker.sdkDevice = id;
      void picker.refresh(true);
    }, notify);
    player.activate = () => { void session.activateElement?.().catch(() => {}); };
  } catch {
    notify(config.spotifyPlaybackMode === "auto"
      ? "Using Spotify Connect on an available device."
      : "Web Playback couldn’t start. Choose a Spotify Connect device.");
  }
}

void api("/api/config").then(data => {
  config = data;
  if (data.version) $("appVersion").textContent = "Spirit Sync " + data.version;
  $("privacySdk").hidden = !["auto", "device"].includes(data.spotifyPlaybackMode);
  picker.config = data;
  picker.draw();
  if (!config.hasClientId) setAuthorized(false);
  else if (authorized !== undefined) setAuthorized(authorized);
}).catch(handleError);
catalog.refresh();
void picker.refresh();
void player.refresh();
