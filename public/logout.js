import { api, button, el } from "./music-ui.js";

// Both players use the same confirmation. Closing it never sends a request.
export function openLogout() {
  if (document.getElementById("logoutDialog")) return;
  const dialog = el("dialog");
  dialog.id = "logoutDialog";
  const title = el("h2", "", "Log out of Spotify?");
  title.id = "logoutTitle";
  const detail = el("p", "", "Spirit Sync will clear your saved login, Custom pins, generated song titles and artwork on this PC. Your other files stay in place.");
  detail.id = "logoutInfo";
  const refresh = "In Music → Custom, click Refresh Folders to update the game.";
  const tip = el("p", "", refresh);
  tip.id = "logoutTip";
  tip.setAttribute("role", "status");
  dialog.setAttribute("aria-labelledby", title.id);
  dialog.setAttribute("aria-describedby", detail.id + " " + tip.id);
  const error = el("p");
  error.setAttribute("role", "alert");
  const actions = el("div");
  let signedOut = false;
  const cancel = button("Cancel", "", () => dialog.close());
  cancel.id = "cancelLogout";
  cancel.autofocus = true;
  const confirm = button("Log out", "", async () => {
    if (signedOut) return dialog.close();
    if (confirm.disabled) return;
    confirm.disabled = cancel.disabled = true;
    confirm.textContent = "Logging out…";
    tip.textContent = "Clearing generated files… Large libraries can take a few minutes.";
    error.textContent = "";
    try {
      const result = await api("/logout", { body: {} });
      if (!result.ok) throw new Error("Couldn’t confirm logout. Try again.");
      signedOut = true;
      if (!result.warning) return dialog.close();
      title.textContent = "Logged out";
      detail.textContent = result.warning;
      tip.textContent = refresh;
      cancel.hidden = true;
      confirm.textContent = "Continue";
      confirm.disabled = false;
      confirm.focus();
    } catch (failure) {
      error.textContent = failure.message;
      tip.textContent = refresh;
      confirm.textContent = "Try again";
      confirm.disabled = cancel.disabled = false;
      cancel.focus();
    }
  });
  confirm.id = "confirmLogout";
  actions.append(cancel, confirm);
  dialog.append(title, detail, tip, error, actions);
  dialog.oncancel = event => { if (confirm.disabled) event.preventDefault(); };
  dialog.onclose = () => {
    dialog.remove();
    if (signedOut) location.reload();
  };
  document.body.append(dialog);
  dialog.showModal();
}
