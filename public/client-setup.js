import { $, api } from "./music-ui.js";

export class ClientSetup {
  constructor(onConfigured) {
    this.onConfigured = onConfigured;
    this.action = 0;
    this.form = $("clientSetup");
    this.form.onsubmit = event => {
      event.preventDefault();
      return this.save();
    };
    $("openDashboard").onclick = () => this.openDashboard();
    $("copyRedirect").onclick = () => this.copyRedirect();
    $("redirectUri").onclick = () => $("redirectUri").select();
    $("clientId").oninput = () => {
      ++this.action;
      $("clientId").removeAttribute("aria-invalid");
      $("authHint").textContent = "";
    };
  }

  show(config) {
    this.enabled = config?.hasClientId === false && config.canConfigureClient === true;
    this.form.hidden = !this.enabled;
    $("welcome").classList.toggle("setup", this.enabled);
    if (this.enabled) $("redirectUri").value = config.redirectUri;
    return this.enabled;
  }

  hint(message) {
    const hint = $("authHint");
    hint.textContent = message;
    hint.scrollIntoView?.({ block: "nearest" });
  }

  async openDashboard() {
    const button = $("openDashboard");
    if (!this.enabled || this.saving || button.disabled) return;
    const action = ++this.action;
    button.disabled = true;
    try {
      await api("/api/open-dashboard", { body: {} });
      if (this.enabled && this.action === action) this.hint("Continue in your browser, then return here with your Client ID.");
    } catch {
      if (this.enabled && this.action === action) this.hint("Open https://developer.spotify.com/dashboard in your browser.");
    } finally {
      button.disabled = false;
    }
  }

  async copyRedirect() {
    if (!this.enabled || this.saving) return;
    const action = ++this.action;
    const field = $("redirectUri");
    let copied = false;
    try {
      await navigator.clipboard.writeText(field.value);
      copied = true;
    } catch {
      if (!this.enabled || this.action !== action) return;
      // Some versions of the embedded browser only support a manual copy.
      field.focus();
      field.select();
      try { copied = document.execCommand?.("copy"); } catch { /* Keep the text selected. */ }
    }
    if (this.enabled && this.action === action) this.hint(copied
      ? "Redirect URI copied." : "Redirect URI selected. Press Ctrl+C to copy it.");
  }

  async save() {
    if (!this.enabled || this.saving) return;
    ++this.action;
    const field = $("clientId");
    const clientId = field.value.trim();
    if (!/^[a-zA-Z0-9]{16,64}$/.test(clientId)) {
      field.setAttribute("aria-invalid", "true");
      field.focus();
      this.hint("Enter just the Client ID, 16–64 letters or numbers.");
      return;
    }

    this.saving = true;
    field.readOnly = true;
    $("saveClient").disabled = true;
    this.hint("Saving your Client ID…");
    try {
      await api("/api/setup/client", { body: { clientId } });
    } catch (error) {
      this.hint(error.message || "Couldn’t save the Client ID. Try again.");
      return;
    } finally {
      this.saving = false;
      field.readOnly = false;
      $("saveClient").disabled = false;
    }
    field.value = "";
    $("authHint").textContent = "";
    this.show(null);
    await this.onConfigured();
  }
}
