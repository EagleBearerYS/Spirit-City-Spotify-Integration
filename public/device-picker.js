import { $, api, button, deviceChoice, dismissNotice, el, icon, notify } from "./music-ui.js";

const types = {
  computer: ["monitor", "Computer"],
  smartphone: ["phone", "Phone"],
  tablet: ["phone", "Tablet"],
  speaker: ["speaker", "Speaker"],
  castaudio: ["speaker", "Speaker"],
  tv: ["tv", "TV"],
  castvideo: ["tv", "TV"],
  avr: ["speaker", "Receiver"],
  gameconsole: ["tv", "Console"],
};

function deviceKind(device) {
  if (device.is_local) return ["monitor", "This computer"];
  return types[device.type?.toLowerCase()] || ["devices", "Spotify Connect"];
}

// Keep the desktop and phone within reach even on an account with many speakers.
// Don't reorder rows when a playing/paused event arrives under the pointer.
function rank(device) {
  if (device.is_restricted) return 5;
  if (device.is_local) return 0;
  if (device.type === "Computer") return 1;
  if (device.type === "Smartphone" || device.type === "Tablet") return 2;
  return 3;
}

export class DevicePicker {
  devices = [];
  selected = "";
  request = 0;
  lastCheck = 0;
  retryAt = 0;

  constructor(player, showPanel, onError) {
    this.player = player;
    this.showPanel = showPanel;
    this.onError = onError;
    $("refreshDevices").onclick = () => this.refresh(true);
    $("closeDevices").onclick = () => this.close();
    $("openDesktop").onclick = () => this.openDesktop();
    $("deviceOptions").addEventListener("keydown", event => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const rows = [...$("deviceOptions").querySelectorAll("button:enabled")];
      if (!rows.length) return;
      event.preventDefault();
      const index = rows.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      rows[next].focus();
    });
  }

  close() {
    this.showPanel(null);
    $("devicesButton").focus({ preventScroll: true });
  }

  panelChanged(open, refresh) {
    clearInterval(this.timer);
    if (!open) {
      this.visibleRows = null;
      this.stopDiscovery();
      return;
    }
    this.visibleRows ??= new Map();
    dismissNotice();
    this.draw();
    if (refresh) {
      $("deviceOptions").scrollTop = 0;
      void this.refresh(true);
    }
    this.timer = setInterval(() => {
      if (!this.discovering && !document.hidden && !this.loading && Date.now() >= this.retryAt) void this.refresh(true);
    }, 9000);
  }

  stopDiscovery() {
    clearTimeout(this.discoveryTimer);
    this.discovering = null;
  }

  async openDesktop() {
    if (this.discovering || this.switching || $("openDesktop").hidden) return;
    const attempt = this.discovering = {};
    this.error = "";
    this.draw();
    try {
      // A library link opens Desktop without asking Spotify to start a track.
      // Even a newly discovered PC must be selected before moving phone playback.
      await api("/api/open-spotify", { body: { uri: "spotify:liked" } });
    } catch (error) {
      if (this.discovering !== attempt) return;
      this.stopDiscovery();
      this.error = error.message || "Open Spotify Desktop on this computer, then refresh.";
      this.draw();
      return;
    }
    const check = step => {
      if (this.discovering !== attempt) return;
      const delay = [1500, 2500, 5000][step];
      if (!delay || Date.now() < this.retryAt) {
        this.stopDiscovery();
        if (!this.error) this.error = "Choose your computer above or sign in to Spotify Desktop and refresh.";
        this.draw();
        return;
      }
      this.discoveryTimer = setTimeout(async () => {
        if (this.discovering !== attempt) return;
        if (!document.hidden && !this.loading && Date.now() >= this.retryAt) await this.refresh(true);
        check(step + 1);
      }, delay);
    };
    check(0);
  }

  observe(state) {
    const active = state?.device;
    const restricted = !!this.player.disallows.transferring_playback;
    const changed = restricted !== this.restricted || this.playing !== this.player.playing;
    this.restricted = restricted;
    this.playing = this.player.playing;
    if (active?.id && !active.is_restricted && active.is_active !== false) {
      const known = this.devices.find(d => d.id === active.id);
      this.devices = this.devices.map(d => ({ ...d, is_active: d.id === active.id }));
      const index = this.devices.findIndex(d => d.id === active.id);
      this.devices[index < 0 ? this.devices.length : index] = { ...known, ...active, is_active: true };
      if (!known?.is_active || known.supports_volume !== active.supports_volume || changed) this.draw();
    } else if (this.devices.some(d => d.is_active)) {
      this.devices = this.devices.map(d => ({ ...d, is_active: false }));
      this.draw();
    } else if (changed) this.draw();
    if (!this.loading && Date.now() >= this.retryAt && Date.now() - this.lastCheck > 45000)
      void this.refresh();
  }

  async refresh(force = false) {
    if (this.switching) return;
    const request = ++this.request;
    this.lastCheck = Date.now();
    this.loading = $("refreshDevices").disabled = true;
    try {
      const data = await api("/api/player/devices" + (force ? "?refresh=1" : ""));
      if (request !== this.request) return;
      const wasOffline = this.choice().offline;
      this.devices = data.devices.filter(d => d.id);
      this.selected = data.selectedId || "";
      this.retryAt = 0;
      this.error = "";
      this.draw(true);
      if (!wasOffline && this.choice().offline) this.showPanel("devices", false);
    } catch (error) {
      if (request !== this.request) return;
      this.retryAt = Date.now() + (error.retryAfter || 9) * 1000;
      if (error.loginRequired) this.onError(error);
      else if (force) {
        this.error = error.message;
        this.draw();
      }
    } finally {
      if (request === this.request) this.loading = $("refreshDevices").disabled = false;
    }
  }

  choice(selected = this.selected) {
    return deviceChoice(this.devices, selected, this.config, this.sdkDevice);
  }

  // Connect can drop a sleeping phone and return the speakers in a new order
  // on every refresh. While the menu is open keep each target in its own slot.
  // Offline rows are for display only and never participate in device choice.
  deviceRows() {
    const ranked = [...this.devices].sort((a, b) => rank(a) - rank(b));
    if (!this.visibleRows) return ranked;
    const live = new Set();
    for (const device of ranked) {
      live.add(device.id);
      this.visibleRows.set(device.id, device);
    }
    return [...this.visibleRows.values()].map(d => live.has(d.id) ? d :
      { ...d, is_active: false, offline: true });
  }

  draw(refreshed = false) {
    const { target, offline } = this.choice();
    this.player.volume.select(target, offline, refreshed);
    const active = this.devices.find(device => device.is_active);
    const heading = $("devicesButton");
    const name = offline ? "Offline" : target?.name || "Devices";
    $("deviceName").textContent = name;
    heading.querySelector("use").setAttribute("href", "#i-" + (target ? deviceKind(target)[0] : "devices"));
    heading.title = offline ? "Selected device offline. Choose another device."
      : active && active.id !== target?.id && target ? "Active on " + active.name + " · Selected " + name
      : target ? "Playback device · " + name : "Choose playback device";
    heading.setAttribute("aria-label", heading.title);
    const auto = this.choice("").target;
    const items = [{ id: "", name: "Automatic" }, ...this.deviceRows()];
    const options = $("deviceOptions");
    const focus = options.contains(document.activeElement) ? document.activeElement.dataset.deviceId : undefined;
    const rows = items.map(device => {
      const automatic = !device.id;
      const current = !offline && device.id === this.selected;
      const pending = this.switching?.id === device.id;
      const [symbol, type] = automatic ? ["devices", ""] : deviceKind(device);
      const label = device.name || "Unnamed device";
      const row = button("", "device-row", () => this.choose(device));
      row.dataset.deviceId = device.id;
      const locked = !automatic && !this.player.canTransferTo(device.id);
      row.disabled = !!this.switching || !!device.offline || !!device.is_restricted || locked;
      row.setAttribute("aria-pressed", String(current));
      row.classList.toggle("device-active", !!device.is_active);
      const status = device.offline ? "Offline" : device.is_restricted ? "Unavailable" :
        device.is_active ? (this.player.playing ? "Playing" : "Connected") :
        device.supports_volume === false ? "Use device volume" : "";
      const detail = pending ? "Switching…" :
        automatic ? auto ? "Follow Spotify · " + (auto.name || "Current device") : "Follow Spotify Connect"
        : [type, status].filter(Boolean).join(" · ");
      const text = el("span", "device-text");
      text.append(el("strong", "clip", label), el("small", "clip", detail));
      row.title = locked && !device.offline ? "Spotify restricts device switching during this playback." : label + " · " + detail;
      row.append(icon(symbol), text);
      if (current) row.append(icon("check"));
      return row;
    });
    options.replaceChildren(...rows);
    if (focus !== undefined && !this.switching) {
      const focused = rows.find(row => row.dataset.deviceId === focus && !row.disabled);
      (focused || $("closeDevices")).focus({ preventScroll: true });
    }
    const help = $("deviceHelp");
    const noDevice = !this.devices.some(d => !d.is_restricted);
    const noPhone = !this.devices.some(d => d.type === "Smartphone");
    const local = this.devices.find(d => d.is_local && !d.is_restricted);
    const desktop = $("openDesktop");
    const arrived = local && this.discovering;
    if (arrived) this.stopDiscovery();
    desktop.hidden = Boolean(local);
    desktop.disabled = Boolean(this.discovering || this.switching);
    $("desktopAction").textContent = this.discovering ? "Looking for this computer…" : "Open Spotify Desktop";
    if (arrived) {
      const pc = rows.find(row => row.dataset.deviceId === local.id);
      pc?.scrollIntoView?.({ block: "nearest" });
      if (document.activeElement === desktop) pc?.focus({ preventScroll: true });
    }
    help.textContent = this.error ||
      (this.discovering ? "Select this computer when it appears to move playback."
      : offline ? "Selected device offline. Choose another device or Automatic."
      : this.restricted ? "Spotify restricts switching during this playback."
      : noDevice ? "Sign in to Spotify on a device, then refresh."
      : !local ? "To listen here, open Spotify Desktop and choose your computer."
      : noPhone ? "Open Spotify on your phone to see it here."
      : "Open Spotify on another device to add it here.");
    help.classList.toggle("device-warning", Boolean(this.error || offline));
    $("deviceHeading").textContent = this.switching ? "Switching…" : "Play on";
    options.setAttribute("aria-busy", String(Boolean(this.switching)));
  }

  async choose(device) {
    if (this.switching || device.offline ||
        (device.id && !this.devices.some(d => d.id === device.id && !d.is_restricted))) return;
    this.stopDiscovery();
    ++this.request;
    this.loading = false;
    this.switching = device;
    this.error = "";
    $("refreshDevices").disabled = true;
    this.draw();
    const result = await this.player.command("device", { deviceId: device.id, transfer: true });
    this.switching = null;
    $("refreshDevices").disabled = false;
    if (result.ok && !result.ignored) {
      this.selected = result.selectedId ?? device.id;
      if (result.transferred) {
        this.restricted = false;
        this.devices = this.devices.map(d => ({ ...d, is_active: d.id === device.id }));
      }
      this.draw(true);
      if (!$("devicesPanel").hidden) this.close();
      notify(!device.id ? "Following Spotify Connect" :
        (result.transferred ? "Switched to " : "Selected ") + (device.name || "device"));
    } else {
      this.error = result.error?.message || "Couldn’t switch devices. Refresh the list and try again.";
      this.retryAt = Date.now() + (result.error?.retryAfter || 9) * 1000;
      if (!$("devicesPanel").hidden) dismissNotice();
      this.draw();
      if (!$("devicesPanel").hidden) $("refreshDevices").focus({ preventScroll: true });
    }
  }
}
