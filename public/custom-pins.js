import { api, button, el, icon, notify } from "./music-ui.js";
import { pinLabel, watchLibrary } from "./library-progress.js";
import { foldersForList, SONGS_PER_FOLDER } from "./export-budget.js";
import { folderLink } from "./custom-folder.js";

// Custom is optional. Neither reading a saved preference nor refreshing the
// native music folders should block browsing or a direct playback request.
export class CustomPins {
  constructor(onError, onSuccess = notify) {
    this.onError = onError;
    this.onSuccess = onSuccess;
    this.sources = new Set();
    this.pending = new Set();
    this.version = 0;
  }

  async refresh() {
    if (this.pending.size) return;
    this.stopFolderCheck?.();
    const version = ++this.version;
    try {
      const selection = await api("/api/native-export/selection");
      if (version !== this.version) return;
      // Automatic recommendations can include Liked Songs without an explicit pin.
      this.sources = new Set(selection.configured ? selection.sources : []);
      this.limit = selection.limit;
      this.needsFolder = selection.customFolderLinked === false;
      this.render();
      // The player can open before the startup writer has checked the game's
      // folder. Show pins immediately and observe only that outstanding update.
      if (selection.customFolderPending && this.sources.size) {
        const stop = this.stopFolderCheck = watchLibrary(status => {
          if (status.state === "updating") return;
          stop();
          if (version !== this.version || status.state !== "ready" || !status.tracks) return;
          this.needsFolder = status.customFolderLinked === false;
          if (this.needsFolder) this.render();
        }, () => stop());
      }
    } catch {
      // Pinning is idempotent. Keep the button available if the initial read fails.
    }
  }

  async pin(source) {
    if (this.pending.has(source) || this.sources.has(source)) return;
    this.stopFolderCheck?.();
    ++this.version;
    this.pending.add(source);
    this.stopWatching ??= watchLibrary(status => {
      const id = status.progress?.pinSource;
      if (status.state !== "updating" || !this.pending.has(id)) return;
      if (this.activity?.progress.pinSource === id && this.activity.message === status.message) return;
      this.activity = status;
      if (this.current?.source === id) this.render();
    });
    this.render();
    try {
      const { selection, library } = await api("/api/native-library/pin", { body: { source } });
      // Pin requests only add sources. Two different clicks may finish in a
      // different order, so never drop the first acknowledgement.
      for (const item of selection.sources) this.sources.add(item);
      this.limit = selection.limit;
      this.needsFolder = library.customFolderLinked === false && (!library.state || library.state === "ready");
      this.onSuccess(library.message || "Pinned to Music → Custom.");
    } catch (error) {
      this.onError(error);
    } finally {
      this.pending.delete(source);
      if (this.activity?.progress.pinSource === source) this.activity = null;
      if (!this.pending.size) {
        this.stopWatching();
        this.stopWatching = null;
      }
      this.render();
    }
  }

  control({ source, name, total }, onLimit) {
    this.current = { source, name, total, onLimit, host: el("span", "pin-control") };
    this.render();
    return this.current.host;
  }

  folderLinked() {
    if (!this.needsFolder) return;
    this.needsFolder = false;
    this.render();
  }

  render() {
    if (!this.current) return;
    const { source, name, total, onLimit, host } = this.current;
    const focused = document.activeElement && document.activeElement === host.firstElementChild;
    const linkFocused = document.activeElement?.id === "linkCustomFolder";
    const pinned = this.sources.has(source);
    const showLink = pinned && this.needsFolder;
    const limited = pinned && Number.isFinite(total) && this.limit > 0 && total > this.limit;
    const tiles = Number.isFinite(total) ? foldersForList(total, this.limit) : 0;
    const detail = limited ? "First " + this.limit.toLocaleString() + (tiles > 1 || showLink ? "" : " in Custom") : "";
    const folderHint = tiles > 1 ? "Up to " + tiles + " numbered folders · "
      + SONGS_PER_FOLDER + " songs per folder" : "";
    onLimit?.(detail, pinned && tiles > 1 ? "Up to " + tiles + " folders" : "");
    const saving = this.pending.has(source);
    const action = pinned ? el("a", "pin pinned") : button("", "pin", () => this.pin(source));
    if (pinned) {
      action.href = "/native-export";
      const hint = [detail, folderHint, "Manage Music → Custom"].filter(Boolean).join(" · ");
      // CEF keeps the hover tip over Link folder after the first pin.
      if (!showLink) action.title = hint;
      action.setAttribute("aria-label", "Pinned. " + hint);
      action.append(icon("check"), el("span", "", "Pinned"));
    } else {
      action.disabled = saving;
      if (saving && this.activity?.progress.pinSource === source) {
        action.title = this.activity.message;
        action.setAttribute("aria-label", "Pinning to Custom. " + action.title);
        action.textContent = pinLabel(this.activity.progress);
      } else {
        action.title = saving ? "Updating Music → Custom…"
          : ["Pin " + name + " to Music → Custom", folderHint].filter(Boolean).join(" · ");
        action.setAttribute("aria-label", saving ? "Pinning to Custom" : "Pin to Custom");
        const label = el("span", "", saving ? "Pinning…" : "Pin");
        if (!saving) label.append(el("span", "pin-detail", " to Custom"));
        action.append(icon("pin"), label);
      }
    }
    host.setAttribute("aria-busy", String(saving));
    host.replaceChildren(action);
    host.classList.toggle("needs-folder", !!showLink);
    if (showLink) host.append(folderLink());
    if (focused) action.focus();
    if (linkFocused) host.lastElementChild.focus();
  }
}
