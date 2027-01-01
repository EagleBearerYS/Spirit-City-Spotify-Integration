import { api, notify } from "./music-ui.js";

// Never use an external URL supplied in a playlist name, description or API
// response. Only these Spotify identifiers may reach the desktop opener.
export function spotifyHref(uri) {
  if (uri === "spotify:liked") return "https://open.spotify.com/collection/tracks";
  if (typeof uri !== "string") return "";
  const match = /^spotify:(album|playlist|track):([A-Za-z0-9]{1,64})$/.exec(uri);
  return match ? "https://open.spotify.com/" + match[1] + "/" + match[2] : "";
}

export function linkToSpotify(anchor, uri, detail = "", onError = notify) {
  const href = spotifyHref(uri);
  anchor.onclick = null;
  if (!href) {
    anchor.removeAttribute("href");
    anchor.removeAttribute("aria-label");
    anchor.title = detail;
    return;
  }
  anchor.href = href;
  anchor.rel = "noopener noreferrer";
  anchor.target = "_blank";
  anchor.title = detail ? "Open Spotify · " + detail : "Open Spotify";
  anchor.setAttribute("aria-label", anchor.title);
  if (!["/spirit-sync", "/ingame", "/native-export", "/player"].includes(globalThis.location?.pathname)) return;
  anchor.onclick = async event => {
    event.preventDefault();
    if (anchor.dataset.opening) return;
    anchor.dataset.opening = "true";
    try {
      await api("/api/open-spotify", { body: { uri } });
    } catch (error) {
      onError(error.message || "Couldn’t open Spotify on this PC.");
    } finally {
      delete anchor.dataset.opening;
    }
  };
}
