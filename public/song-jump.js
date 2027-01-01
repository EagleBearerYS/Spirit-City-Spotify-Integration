import { $, dismissNotice } from "./music-ui.js";

// A jump just focuses a row. Starting it is a separate click or Enter.
export function setupSongJump(catalog, closePanels) {
  const dialog = $("jumpDialog");
  if (typeof dialog.showModal !== "function") return;
  const input = $("songNumber"), go = $("confirmJump"), hint = $("jumpHint");
  let session;

  catalog.openJump = () => {
    const view = catalog.view;
    if (!view?.window || dialog.open) return;
    closePanels();
    catalog.menu(false);
    dismissNotice();
    const total = view.window.total;
    const help = "Enter a number from 1 to " + total.toLocaleString() + ".";
    session = { view, total, help };
    hint.textContent = help;
    input.value = "";
    input.removeAttribute("aria-invalid");
    input.readOnly = go.disabled = false;
    dialog.showModal();
    input.focus();
  };
  $("cancelJump").onclick = () => dialog.close();
  dialog.onclick = event => {
    if (event.target === dialog) dialog.close();
  };
  input.oninput = () => {
    input.removeAttribute("aria-invalid");
    hint.textContent = session.help;
  };
  $("jumpForm").onsubmit = async event => {
    event.preventDefault();
    if (go.disabled || !dialog.open) return;
    const ticket = session;
    const { view, total, help } = ticket;
    const raw = input.value.trim();
    const value = /^\d{1,3}[,.\s]\d{3}$/.test(raw) ? raw.replace(/[,.\s]/, "") : raw;
    const number = Number(value);
    const retry = message => {
      hint.textContent = message;
      input.readOnly = go.disabled = false;
      input.setAttribute("aria-invalid", "true");
      input.focus();
      input.select();
    };
    if (!/^\d+$/.test(value) || number < 1 || number > total) return retry(help);
    input.readOnly = go.disabled = true;
    hint.textContent = "Finding song " + number.toLocaleString() + "…";
    try {
      const match = await catalog.locateSong(view, number - 1);
      if (!dialog.open || session !== ticket) return;
      if (view !== catalog.view) return dialog.close();
      if (!match) return retry("That song is unavailable. Try another number.");
      dialog.close();
      catalog.revealSong(view, match);
    } catch (error) {
      if (dialog.open && session === ticket) retry(error.message || "Couldn’t load the song. Try again.");
    }
  };
}
