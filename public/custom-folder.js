import { api, button, dismissNotice, el } from "./music-ui.js";

export function folderLink() {
  const link = button("Link folder", "", showFolder);
  link.id = "linkCustomFolder";
  link.title = "One-time setup for Music → Custom";
  link.setAttribute("aria-haspopup", "dialog");
  return link;
}

// The folder can include a Windows account name. Only request it on demand
// and leave the clipboard alone until the listener explicitly chooses Copy.
function showFolder() {
  if (document.getElementById("folderDialog")) return;
  dismissNotice();
  const dialog = el("dialog");
  dialog.id = "folderDialog";
  dialog.setAttribute("aria-labelledby", "folderTitle");
  const heading = el("div", "panel-head");
  const title = el("h2", "", "Link Music → Custom");
  title.id = "folderTitle";
  const close = button("×", "tool", () => dialog.close());
  close.id = "closeFolder";
  close.setAttribute("aria-label", "Close folder setup");
  heading.append(title, close);

  const row = el("div", "folder-path");
  const field = el("input");
  field.id = "customFolderPath";
  field.readOnly = true;
  field.setAttribute("aria-label", "Spirit Sync folder");
  field.onclick = () => field.select();
  const copy = button("Copy folder", "primary", () => field.value ? copyPath() : loadPath());
  copy.id = "copyFolder";
  row.append(field, copy);
  const feedback = el("p");
  feedback.id = "folderStatus";
  feedback.setAttribute("role", "status");
  const steps = el("ol");
  const first = el("li");
  first.append("Choose ", el("strong", "", "Music → Custom → Select Custom Folder"),
    " (the first button, with a down arrow).");
  const second = el("li");
  second.append("Paste the path in the ", el("strong", "", "Folder"), " box, then choose ",
    el("strong", "", "Select Folder"), ".");
  steps.append(first, second);
  const note = el("p", "", "Optional, one-time setup. This replaces the game’s folder selection. Your music files stay untouched.");
  dialog.append(heading, row, feedback, steps, note);
  const controller = new AbortController();
  dialog.onclose = () => {
    controller.abort();
    dialog.remove();
  };
  // While Retry is disabled the browser can move focus to the document.
  // Escape must still close only this dialog, not the enclosing manager.
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !dialog.open) return;
    event.preventDefault();
    event.stopPropagation();
    dialog.close();
  }, { capture: true, signal: controller.signal });
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  document.body.append(dialog);
  dialog.showModal();
  void loadPath();

  async function loadPath() {
    copy.disabled = true;
    field.placeholder = "Getting folder…";
    feedback.textContent = "";
    try {
      const { folder } = await api("/api/native-library/folder", { body: {}, signal: controller.signal });
      if (typeof folder !== "string" || !folder.trim()) throw new Error();
      field.value = field.title = folder;
      copy.textContent = "Copy folder";
    } catch {
      field.placeholder = "Folder unavailable";
      feedback.textContent = "Couldn’t read the folder. Try again.";
      copy.textContent = "Retry";
    } finally {
      copy.disabled = false;
    }
  }

  async function copyPath() {
    let copied = false;
    try {
      await navigator.clipboard.writeText(field.value);
      copied = true;
    } catch {
      if (!dialog.open) return;
      field.focus();
      field.select();
      try { copied = document.execCommand?.("copy"); } catch { /* Keep the path selected. */ }
    }
    feedback.textContent = copied ? "Copied. Paste with Ctrl+V." : "Press Ctrl+C to copy the selected path.";
  }
}
