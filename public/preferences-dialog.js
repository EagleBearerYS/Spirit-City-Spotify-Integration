import { $, dismissNotice } from "./music-ui.js";

// Keep the player mounted. A round trip through the standalone page would
// discard a virtualized playlist, its search, and an optional SDK connection.
export function setupCustomDialog(beforeOpen, onUpdate) {
  const dialog = $("customDialog");
  const frame = $("customManager");
  if (typeof dialog.showModal !== "function") return;
  let focus;
  const unload = () => {
    // A pending write can finish after Back. Its acknowledgement will update
    // the pin in the player even if the manager is no longer visible.
    if (frame.dataset.saving || dialog.open) return;
    frame.hidden = true;
    frame.removeAttribute("src");
    $("customLoading").hidden = false;
  };
  document.addEventListener("click", event => {
    const link = event.target.closest('a[href="/native-export"]');
    if (!link || event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    if (dialog.open) return;
    focus = link.closest("#menuPanel") ? $("menuButton") : link;
    beforeOpen();
    dismissNotice();
    dialog.showModal();
    if (!frame.hasAttribute("src")) {
      $("customMessage").textContent = "Opening Music → Custom…";
      frame.src = link.href;
    } else frame.focus();
  });
  frame.addEventListener("load", () => {
    if (!dialog.open || !frame.hasAttribute("src")) return;
    if (!frame.contentDocument?.getElementById("backToPlayer")) {
      $("customMessage").textContent = "Couldn’t open Music → Custom. Try again.";
      return;
    }
    $("customLoading").hidden = true;
    frame.hidden = false;
    frame.focus();
  });
  $("closeCustom").onclick = () => dialog.close();
  frame.addEventListener("custom-back", () => dialog.close());
  frame.addEventListener("custom-updated", () => {
    void onUpdate();
    unload();
  });
  dialog.addEventListener("close", () => {
    unload();
    const origin = focus?.isConnected ? focus : document.querySelector(".pin") || $("menuButton");
    origin.focus({ preventScroll: true });
  });
}
