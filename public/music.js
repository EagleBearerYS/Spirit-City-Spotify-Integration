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
let signInOutcome = "idle", savedLogin = false, opening;
const signInViews = {
  idle: ["Connect Spotify", embedded
    ? "Sign in through your browser.\nYour library will open here automatically."
    : "Sign in to open your Spotify library in Spirit Sync.", "Log in to Spotify"],
  pending: ["Finish signing in", "Continue in your browser.\nYour library will open here automatically.", "Reopen browser"],
  cancelled: ["Sign-in cancelled", "You can connect Spotify whenever you’re ready.", "Log in to Spotify"],
  expired: ["Sign-in expired", "Open a new sign-in page and finish in the latest browser tab.", "Sign in again"],
  permissions: ["Allow Spotify access", "Sign in again and allow Spirit Sync to read your library and control playback.", "Review permissions"],
  failed: ["Couldn’t connect", "Check your internet connection, then try signing in to Spotify again.", "Try again"],
  invite: ["Invite needed", "This Spotify account hasn’t been invited.\nAsk the app owner for access.", "Use another account"],
  manual: ["Open your browser", "Open " + location.origin + "/login?from=game in your browser on this PC.", "Try again"],
};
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
    // The browser may take a moment to reach /login. Don't replace a new
    // attempt with the previous attempt's result during that handoff.
    if ($("connect").disabled || (player.polling === false && !status.signInOutcome)) return;
    if (!status.connected || status.authorizationReady === false) {
      const next = status.signInOutcome || (status.connected ? "permissions" : "idle");
      if (opening && Date.now() < opening.until &&
          (next === "idle" || next === opening.previous && !!status.connected === savedLogin)) return;
      opening = null;
      // A denied saved login stays on disk while the browser tries another
      // account. Keep logout available until the replacement succeeds.
      setAuthorized(false, next, !!status.connected || (savedLogin && !!status.signInOutcome));
      return;
    }
    setAuthorized(true);
    if (!authorized) return;
    if (status.customFolderLinked === true) {
      catalog.pins.folderLinked();
      if ($("customDialog").open) $("customManager").contentDocument?.dispatchEvent(new Event("custom-linked"));
    }
    picker.observe(status.playback);
  },
  handleError,
);

const picker = new DevicePicker(player, showPanel, handleError);
setupCustomDialog(() => showPanel(null), () => catalog.pins.refresh());
setupSongJump(catalog, () => showPanel(null));

function handleError(error) {
  // Parallel catalog and device reads may finish after /api/status.
  if (error.loginRequired) {
    if (error.inviteRequired && !player.loginPending && !opening) setAuthorized(false, "invite", true);
    else if (authorized !== false) setAuthorized(false, "idle", false);
  } else if (error.status === 409 && $("welcome").hidden) {
    notify(error.message);
    showPanel("devices");
  } else if ($("welcome").hidden) notify(error.message || "Couldn’t reach Spirit Sync.");
}

function setAuthorized(ready, outcome = signInOutcome, stored = savedLogin) {
  if (config?.hasClientId === false) ready = false;
  if (ready && authorized === false) {
    location.reload();
    return;
  }
  authorized = ready;
  if (!ready) {
    signInOutcome = outcome;
    savedLogin = stored;
    if ($("customDialog").open) $("customDialog").close();
    if ($("jumpDialog").open) $("jumpDialog").close();
    $("folderDialog")?.close();
    if (openPanel) showPanel(null);
    const missing = config?.hasClientId === false;
    const canSetup = setup.show(config);
    $("welcome").hidden = false;
    $("notice").hidden = true;
    for (const section of document.querySelectorAll(".topbar, .workspace, .now-playing")) section.inert = true;
    $("welcomeText").hidden = canSetup;
    $("connect").hidden = missing;
    $("disconnect").hidden = missing || !stored;
    player.loginPending = outcome === "pending";
    // An existing grant rejected by Spotify will stay rejected until the
    // listener explicitly chooses to reconnect or log out.
    player.polling = !missing && !(stored && outcome === "invite");
    if (missing) {
      $("welcomeTitle").textContent = "Set up Spirit Sync";
      if (!canSetup) {
        $("welcomeText").textContent = "Enter your Spotify client ID in spirit-sync.env and restart the bridge.";
        $("authHint").textContent = "Redirect address " + config.redirectUri;
      }
    } else {
      const [title, detail, action] = signInViews[outcome] || signInViews.idle;
      $("welcomeTitle").textContent = title;
      if ($("welcomeText").textContent !== detail) $("welcomeText").textContent = detail;
      $("connectLabel").textContent = action;
    }
    return;
  }
  if (config && !sdkStarted && ["auto", "device"].includes(config.spotifyPlaybackMode)) {
    sdkStarted = true;
    void startSdk();
  }
}

$("connect").onclick = connect;
$("disconnect").onclick = openLogout;
async function connect() {
  if ($("connect").disabled) return;
  if (!embedded) {
    location.href = "/login";
    return;
  }
  const previous = signInOutcome;
  setAuthorized(false, "pending");
  $("connect").disabled = true;
  $("connectLabel").textContent = "Opening browser…";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    await api("/api/open-login", { body: {}, signal: controller.signal });
    opening = { previous, until: Date.now() + 5000 };
    $("connectLabel").textContent = signInViews.pending[2];
  } catch {
    opening = { previous, until: Date.now() + 60000 };
    setAuthorized(false, "manual");
  } finally {
    clearTimeout(timeout);
    $("connect").disabled = false;
    player.schedule(1500);
  }
}

function showPanel(name, refresh = true) {
  if (name && !$("welcome").hidden) return;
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
    hint.textContent = "Open https://github.com/EagleBearerYS/Spirit-Sync/releases/latest in your browser.";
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
