import { $, notify } from "./music-ui.js";

// Spotify can report playback from a phone while the chosen target is a PC.
// Only the chosen target may supply a volume reading or mute state.
export class VolumeControl {
  constructor(send, message = notify) {
    this.send = send;
    this.message = message;
    this.sequence = 0;
    this.slider = $("volume");
    this.slider.oninput = () => {
      this.adjusting = true;
      this.display(Number(this.slider.value));
      clearTimeout(this.timer);
      // Some CEF builds deliver input without a final change on mouse release.
      this.timer = setTimeout(() => this.commit(), 180);
    };
    this.slider.onchange = () => this.commit();
    this.slider.onblur = this.slider.onpointerup = () => {
      if (this.adjusting) void this.commit();
    };
    this.slider.onpointercancel = () => {
      clearTimeout(this.timer);
      this.adjusting = false;
      this.display(this.waiting?.value ?? this.confirmed);
    };
    $("mute").onclick = () => {
      const value = Number(this.slider.value);
      if (value) this.unmuted = value;
      return this.commit(value ? 0 : this.unmuted);
    };
    $("volumeAlternative").onclick = () => {
      if (this.reason) this.message(this.reason);
      $("devicesButton").click();
    };
    this.display();
  }

  select(target, offline = false, refreshed = false) {
    if (this.target?.id !== target?.id || this.offline !== offline) {
      ++this.sequence;
      clearTimeout(this.timer);
      this.sending?.abort();
      this.sending = this.waiting = null;
      this.adjusting = this.rejected = false;
      this.unmuted = 50;
      this.confirmed = undefined;
    }
    this.target = target;
    this.offline = offline;
    // A temporary rejection should never lock the slider for the entire session.
    // Only clear it on a fresh discovery or a deliberate choice, not a repaint.
    if (refreshed && target?.supports_volume !== false) this.rejected = false;
    if ((this.confirmed === undefined || (refreshed && !this.adjusting && !this.waiting))
        && Number.isFinite(target?.volume_percent)) {
      this.confirmed = target.volume_percent;
      if (this.confirmed) this.unmuted = this.confirmed;
    }
    if (!this.adjusting) this.display(this.waiting?.value ?? this.confirmed);
  }

  observe(device) {
    if (this.offline || this.adjusting || !this.target) return false;
    if (!device || this.target.id !== device.id) {
      if (!this.waiting) return false;
      if (performance.now() < this.waiting.until) return true;
      this.waiting = null;
      this.display(this.confirmed);
      this.message("Spotify isn’t playing on " + this.name() + ". Check the playback device.");
      return false;
    }
    if (device.supports_volume !== undefined) {
      this.target = { ...this.target, supports_volume: device.supports_volume };
    }
    const reported = device.volume_percent;
    if (this.waiting && this.target?.supports_volume !== false) {
      // Rounding by one step is common on active speakers. Zero is special:
      // a stale 1% must never confirm mute or overwrite the last audible level.
      const tolerance = reported === 0 || this.waiting.value === 0 ? 0 : 1;
      if (Math.abs(reported - this.waiting.value) > tolerance || !Number.isFinite(reported)) {
        if (performance.now() < this.waiting.until) return true;
        this.message("Spotify didn’t confirm the volume on " + this.name() + ". Check the device controls.");
      }
    }
    this.waiting = null;
    if (Number.isFinite(reported)) this.confirmed = reported;
    if (this.confirmed) this.unmuted = this.confirmed;
    this.display(this.confirmed);
    return false;
  }

  name() { return this.target?.name || "the selected device"; }

  async commit(value = Number(this.slider.value)) {
    clearTimeout(this.timer);
    this.adjusting = false;
    if (this.slider.disabled || value === (this.waiting?.value ?? this.confirmed)) return;
    if (value === 0) this.unmuted = this.waiting?.value || this.confirmed || this.unmuted;
    this.sending?.abort();
    this.sending = new AbortController();
    const sequence = ++this.sequence;
    this.waiting = { value, until: Infinity };
    this.display(value);
    const result = await this.send(value, this.sending.signal);
    if (this.sequence !== sequence || !this.waiting) return;
    if (result?.ok === false) {
      this.rejected = [422, 403].includes(result.error?.status);
      this.waiting = null;
    } else {
      this.waiting.until = performance.now() + 1800;
    }
    if (!this.adjusting) this.display(this.waiting?.value ?? this.confirmed);
  }

  display(value) {
    const disabled = this.offline || !this.target || this.target.supports_volume === false || this.rejected;
    const alternate = $("volumeAlternative");
    const name = this.name();
    this.reason = this.offline ? "The selected device is offline. Choose another device."
      : !this.target ? "Open Spotify Desktop or choose an available device."
      : disabled ? "Adjust volume on " + name + " or choose another device." : "";
    alternate.textContent = this.offline ? "Offline" : this.target ? "Use device" : "Devices";
    alternate.title = this.reason;
    alternate.setAttribute("aria-label", this.reason);
    alternate.hidden = !disabled;
    const mute = $("mute");
    const output = $("volumeValue");
    this.slider.hidden = mute.hidden = output.hidden = disabled;
    this.slider.disabled = disabled;
    mute.disabled = disabled || !Number.isFinite(value);
    const text = Number.isFinite(value) ? value + "%" : "—";
    output.textContent = text;
    output.classList.toggle("pending", !!this.waiting);
    this.slider.value = value ?? 0;
    this.slider.style.setProperty("--fill", (value ?? 0) + "%");
    this.slider.title = "Volume on " + name + " · " + text;
    output.title = this.slider.title;
    this.slider.setAttribute("aria-label", "Volume on " + name);
    this.slider.setAttribute("aria-valuetext", Number.isFinite(value) ? text : "Unknown");
    mute.title = (value === 0 ? "Unmute " : "Mute ") + name;
    mute.setAttribute("aria-label", mute.title);
    mute.querySelector("use").setAttribute("href", value === 0 ? "#i-muted" : "#i-volume");
  }
}
