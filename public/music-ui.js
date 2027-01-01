export const $ = id => document.getElementById(id);

// Mirror the bridge's automatic target in the device picker. An unavailable
// preference must never look like a switch to another device.
export function deviceChoice(devices, selected, config, sdkDevice) {
  const usable = devices.filter(device => device.id && !device.is_restricted);
  const preferred = usable.find(device => device.id === selected);
  if (selected) return { target: preferred, offline: !preferred };
  const matchingName = device => config && device.name?.trim().toLowerCase() === config.spotifyDeviceName?.toLowerCase();
  const remote = usable.filter(device => !matchingName(device));
  const active = list => list.find(item => item.is_active) || list[0];
  const connect = remote.find(d => d.is_active) || remote.find(d => d.is_local) ||
    remote.find(d => d.type === "Computer") || remote.find(d => d.type === "Smartphone");
  const sdk = usable.find(item => item.id === sdkDevice) || active(usable.filter(matchingName));
  const mode = config?.spotifyPlaybackMode;
  return { target: mode === "device" ? sdk : mode === "auto" ? sdk || connect : connect, offline: false };
}

export function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

export function button(label, className, action, symbol) {
  const node = el("button", className, symbol ? "" : label);
  node.type = "button";
  if (symbol) {
    node.title = label;
    node.setAttribute("aria-label", label);
    node.append(icon(symbol));
  }
  node.addEventListener("click", action);
  return node;
}

export function artwork(url, { kind = "note", key = "", fallback, eager = false } = {}) {
  const art = el("span", "art " + kind);
  art.append(icon(kind === "liked" ? "heart" : kind));
  if (key && kind !== "liked") {
    let tone = 0;
    for (const letter of key) tone = (tone * 31 + letter.charCodeAt(0)) % 360;
    art.style.setProperty("--tone", tone);
  }
  const covers = [...new Set([url, fallback].filter(item => typeof item === "string" && item.startsWith("https://")))];
  if (covers.length) {
    const image = new Image();
    image.alt = "";
    image.loading = eager ? "eager" : "lazy";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    image.onerror = () => {
      if (covers.length) image.src = covers.shift();
      else image.remove();
    };
    image.src = covers.shift();
    art.append(image);
  }
  return art;
}

export function collectionArtwork(item, eager = false) {
  const kind = item.source === "spotify:liked" ? "liked"
    : item.source.startsWith("spotify:album:") ? "album" : "playlist";
  return artwork(item.image, { kind, key: item.source, fallback: item.preview, eager });
}

export function caption(name, detail) {
  const text = el("span", "caption");
  text.append(el("strong", "", name));
  if (detail) text.append(el("span", "", detail));
  text.title = [name, detail].filter(Boolean).join(" · ");
  return text;
}

export function clock(ms) {
  const seconds = Math.floor(Math.max(0, ms || 0) / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

let noticeTimer;
export function dismissNotice() {
  clearTimeout(noticeTimer);
  $("notice").hidden = true;
}

export function notify(message) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message;
  $("notice").hidden = false;
  noticeTimer = setTimeout(dismissNotice, 5000);
}

export async function api(path, { body, signal } = {}) {
  const response = await fetch(path, {
    // Keep local commands on the bridge origin, including the origin check on
    // first-run setup. The document itself sends no referrer to other sites.
    mode: "same-origin",
    referrerPolicy: "same-origin",
    cache: "no-store",
    signal,
    ...(body !== undefined ? {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Spirit-Sync-Source": "ingame",
      },
      body: JSON.stringify(body),
    } : {}),
  }).catch(error => {
    if (error.name === "AbortError" || signal?.aborted) throw error;
    throw new Error("Can’t reach the local Spirit Sync bridge. Check that it’s running and try again.");
  });
  const result = await response.json().catch(() => ({}));
  if (response.ok) return result;
  const retryAfter = Number(response.headers.get("retry-after")) || 0;
  const wait = retryAfter > 90 ? "in " + Math.ceil(retryAfter / 60) + " minutes"
    : retryAfter > 1 ? "in " + Math.ceil(retryAfter) + " seconds" : "shortly";
  const message = response.status === 401 || result.error === "reauthorization_required"
    ? "Sign in to Spotify to continue."
    : response.status === 429 ? "Spotify’s request limit was reached. Try again " + wait + "."
    : result.error || "Spotify is unavailable. Try again.";
  const error = new Error(message);
  error.status = response.status;
  error.inviteRequired = response.status === 412 && result.code === "spotify_invite_required";
  error.loginRequired = error.inviteRequired || response.status === 401 || result.error === "reauthorization_required";
  error.retryAfter = retryAfter;
  throw error;
}
