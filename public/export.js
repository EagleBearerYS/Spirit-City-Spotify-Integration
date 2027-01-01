import { $, api, caption, collectionArtwork, el } from "./music-ui.js";
import { linkToSpotify } from "./spotify-links.js";
import { estimateSelection, foldersForList, MAX_TRACKS, MAX_SOURCES, SONGS_PER_FOLDER } from "./export-budget.js";
import { watchLibrary } from "./library-progress.js";
import { folderLink } from "./custom-folder.js";

const chosen = new Set();
const options = new Map();
let automatic, saved, library, busy, selectedOnly = false;
let nextPage, fetching, loadFailed, suggestedLimit, inputTimer;
let stopWatching;
const linkFolder = folderLink();
linkFolder.hidden = true;
linkFolder.setAttribute("aria-describedby", "exportStatus");
$("exportStatus").before(linkFolder);
linkToSpotify($("spotifyAttribution"), "spotify:liked", "Liked Songs");

function showGuide(open) {
  $("folderGuide").hidden = !open;
  $("exportOptions").hidden = open;
  $("folderHelp").setAttribute("aria-expanded", String(open));
  $("folderHelp").title = open ? "Show playlists and albums" : "How Custom folders work";
  $("folderHelp").setAttribute("aria-label", $("folderHelp").title);
}
$("folderHelp").onclick = () => showGuide($("folderGuide").hidden);
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !$("folderGuide").hidden) {
    event.preventDefault();
    showGuide(false);
    $("folderHelp").focus();
  }
});

// The same page opens standalone for setup or inside the live playlist.
const manager = window.frameElement?.id === "customManager" ? window.frameElement : null;
// In the player, reuse its normal status updates. The standalone manager
// checks locally when the listener switches back from the game's picker.
(manager ? document : window).addEventListener(manager ? "custom-linked" : "focus", async () => {
  if (linkFolder.hidden || busy) return;
  try {
    const state = await api("/api/native-library");
    if (!linkFolder.hidden && !busy && state.state === "ready" && state.customFolderLinked === true) {
      library = state;
      showLibrary();
    }
  } catch { /* Keep the manual setup instructions available. */ }
});
if (manager) {
  document.body.classList.add("in-player");
  const close = event => {
    event.preventDefault();
    manager.dispatchEvent(new Event("custom-back"));
  };
  $("backToPlayer").onclick = $("exportLogin").onclick = close;
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (event.target === $("filter") && $("filter").value) return;
    close(event);
  });
}

$("automatic").onclick = () => setMode(true);
$("manual").onclick = () => setMode(false);
$("retry").onclick = load;
$("filter").oninput = () => {
  showGuide(false);
  filter();
  clearTimeout(inputTimer);
  inputTimer = setTimeout(fetchIfNeeded, 200);
};
$("moreOptions").onclick = nextOptions;
$("exportOptions").onscroll = fetchIfNeeded;
$("fitLimit").onclick = () => {
  if (suggestedLimit === null) return;
  showGuide(false);
  $("limit").value = suggestedLimit;
  update();
};
$("filter").onkeydown = event => {
  if (event.key === "Enter") event.preventDefault();
};
$("limit").oninput = () => { showGuide(false); update(); };
$("selected").onclick = () => {
  showGuide(false);
  selectedOnly = !selectedOnly;
  $("selected").setAttribute("aria-pressed", String(selectedOnly));
  filter();
};
$("exportForm").onsubmit = event => {
  event.preventDefault();
  if (busy) return;
  if (manager) manager.dataset.saving = "true";
  void save().finally(() => {
    if (!manager) return;
    delete manager.dataset.saving;
    manager.dispatchEvent(new Event("custom-updated"));
  });
};
void load();

async function load() {
  $("retry").hidden = true;
  $("exportLogin").hidden = true;
  $("loadingMessage").className = "loading";
  $("loadingMessage").textContent = "Loading your Spotify library";
  try {
    const data = await api("/api/native-export?first=1");
    saved = data.selection;
    library = data.library;
    nextPage = data.next;
    $("limit").value = String(saved.limit);
    chosen.clear();
    for (const source of saved.sources) chosen.add(source);
    // Keep a pin removable even if Spotify no longer exposes its metadata.
    const choices = data.options.slice();
    for (const source of chosen) {
      if (!choices.some(option => option.source === source)) {
        const kind = source.startsWith("spotify:album:") ? "album" : "playlist";
        choices.push({ source, kind, name: "Outside your library", owner: source });
      }
    }
    choices.sort((a, b) => Number(chosen.has(b.source)) - Number(chosen.has(a.source)));
    addOptions(choices);
    $("loading").hidden = true;
    $("exportForm").hidden = false;
    setMode(!saved.configured);
    showLibrary();
  } catch (error) {
    $("loadingMessage").className = "";
    $("loadingMessage").textContent = error.message;
    $("retry").hidden = error.loginRequired;
    $("exportLogin").hidden = !error.loginRequired;
  }
}

function addOptions(choices) {
  const rows = document.createDocumentFragment();
  for (const option of choices) {
    if (options.has(option.source)) continue;
    const row = optionRow(option);
    options.set(option.source, { option, row });
    rows.append(row);
  }
  $("moreOptions").before(rows);
}

function fetchIfNeeded() {
  if (automatic || selectedOnly || busy || fetching || loadFailed || nextPage == null || $("exportOptions").hidden) return;
  const list = $("exportOptions");
  if (list.scrollHeight - list.scrollTop < list.clientHeight + 160) void nextOptions();
}

async function nextOptions() {
  if (nextPage == null || fetching) return;
  const button = $("moreOptions");
  fetching = button.disabled = true;
  button.textContent = "Loading playlists…";
  try {
    const page = await api("/api/music/home?offset=" + nextPage);
    addOptions(page.collections.map(item => ({ ...item, kind: "playlist" })));
    nextPage = page.next > nextPage ? page.next : null;
    button.textContent = "Load more playlists";
    loadFailed = false;
  } catch {
    loadFailed = true;
    button.textContent = "Couldn't load more. Try again";
  } finally {
    fetching = button.disabled = false;
    filter();
    fetchIfNeeded();
  }
}

function setMode(isAutomatic) {
  showGuide(false);
  automatic = isAutomatic;
  $("automatic").setAttribute("aria-pressed", String(automatic));
  $("manual").setAttribute("aria-pressed", String(!automatic));
  $("recommendations").hidden = !automatic;
  $("selected").hidden = $("picker").hidden = $("limit").disabled = automatic;
  filter();
  update();
  fetchIfNeeded();
}

function optionRow(option) {
  const row = el("label", "option");
  const box = el("input");
  box.type = "checkbox";
  box.value = option.source;
  box.checked = chosen.has(option.source);
  box.disabled = option.exportable === false && !box.checked;
  row.classList.toggle("chosen", box.checked);
  box.onchange = () => {
    if (box.checked && chosen.size >= MAX_SOURCES) {
      box.checked = false;
      update("Choose up to 32 playlists or albums.", true);
      return;
    }
    if (box.checked) chosen.add(box.value);
    else chosen.delete(box.value);
    row.classList.toggle("chosen", box.checked);
    if (selectedOnly) filter();
    update();
  };
  const count = Number.isFinite(option.trackCount)
    ? option.trackCount.toLocaleString() + (option.trackCount === 1 ? " song" : " songs") : "";
  const current = option.kind === "automatic";
  const name = current ? "Current Spotify session" : option.name;
  const kind = { album: "Album", playlist: "Playlist" }[option.kind];
  const detail = current ? "Active album, playlist or queue" : [kind, option.owner, count].filter(Boolean).join(" · ");
  const subset = el("span", "subset");
  subset.hidden = true;
  row.append(box, collectionArtwork(option), caption(name, detail), subset);
  row.dataset.match = (name + " " + detail).toLocaleLowerCase();
  return row;
}

function filter() {
  const query = $("filter").value.trim().toLocaleLowerCase();
  let found = false;
  for (const { row } of options.values()) {
    row.hidden = (selectedOnly && !row.classList.contains("chosen")) || !row.dataset.match.includes(query);
    if (!row.hidden) found = true;
  }
  $("moreOptions").hidden = nextPage == null || selectedOnly;
  $("noOptions").hidden = found || !$("moreOptions").hidden;
}

function changed() {
  if (automatic) return saved.configured;
  return !saved.configured || Number($("limit").value) !== saved.limit ||
    chosen.size !== saved.sources.length || saved.sources.some(source => !chosen.has(source));
}

function update(message, error = false) {
  const dirty = changed();
  const empty = !automatic && chosen.size === 0;
  const limit = Number($("limit").value);
  const invalid = !automatic && (!Number.isSafeInteger(limit) || limit < 2 || limit > MAX_TRACKS);
  const counts = [...chosen].map(id => options.get(id)?.option.trackCount);
  const budget = estimateSelection(counts, limit);
  const confirmed = !dirty && !automatic && library.state === "ready" && library.folders > 0;
  linkFolder.hidden = busy || dirty || error || invalid || library.state !== "ready" ||
    !(library.tracks > 0) || library.customFolderLinked !== false;
  let folders = 0, numbered = false, allNumbered = true;
  for (const [id, { option, row }] of options) {
    const subset = row.lastElementChild;
    subset.hidden = true;
    if (invalid || !chosen.has(id)) continue;
    // The bridge reports the total across all pins. Only a single selection
    // can use it as an exact per-row count when Spotify skipped unavailable songs.
    const exact = confirmed && chosen.size === 1 && library.playlists === 1;
    const tiles = exact ? library.folders : foldersForList(option.trackCount, limit);
    folders += tiles;
    if (tiles > 1) numbered = true;
    else allNumbered = false;
    const lines = [];
    if (exact && library.tracks < limit && option.trackCount > library.tracks) {
      lines.push(library.tracks.toLocaleString() + (library.tracks === 1 ? " song" : " songs"));
    } else if (option.trackCount > limit) lines.push("First " + limit.toLocaleString());
    if (tiles > 1) {
      const uncertain = !exact && (option.trackCount == null || confirmed);
      lines.push((uncertain ? "Up to " : "") + tiles + " folders");
    }
    if (lines.length) {
      subset.textContent = lines.join("\n");
      subset.title = tiles > 1 ? (exact ? "" : "Up to ") + tiles + " numbered folders · "
        + SONGS_PER_FOLDER + " songs per folder" : subset.textContent + " in Custom";
      subset.hidden = false;
    }
  }
  suggestedLimit = budget.suggestion;
  const fit = $("fitLimit");
  fit.hidden = !!busy || automatic || invalid || suggestedLimit == null;
  if (!fit.hidden) {
    fit.textContent = budget.allFit ? "Include all" : "Fit 5,000";
    fit.title = "Set the per-list limit to " + suggestedLimit.toLocaleString() + " songs";
  }
  $("controls").disabled = !!busy;
  $("saveExportButton").disabled = empty || invalid || !!busy;
  $("saveExportButton").textContent = busy ? "Updating…" : dirty ? "Save & refresh" : "Refresh now";
  $("selected").textContent = "Selected (" + chosen.size + ")";
  const large = !automatic && budget.estimated > MAX_TRACKS;
  $("exportStatus").classList.toggle("error", !!error || invalid || !message && large);
  const count = budget.estimated.toLocaleString();
  const preview = numbered ? " in " + folders + (allNumbered ? " numbered folders" : " folders") : " in Custom";
  const current = confirmed && library.folders > library.playlists
    ? library.tracks.toLocaleString() + " songs · " + library.folders + " folders in Custom" : "";
  $("exportStatus").textContent = message || (empty ? "Choose at least one playlist or album."
    : invalid ? "Enter 2 to 5,000 songs per list."
    : large ? "Up to " + count + " songs. Custom holds 5,000."
    : !automatic ? current || "Up to " + count + (budget.estimated === 1 ? " song" : " songs") + preview
    : dirty ? "Saving will replace your pinned music." : "Up to 100 songs per list.");
}

function stopProgress() {
  stopWatching?.();
  stopWatching = null;
  $("exportStatus").classList.toggle("progress", false);
}

function showProgress(status) {
  const text = $("exportStatus");
  // A status poll needn't recompute the budget or touch hundreds of options.
  if (status.message && text.textContent !== status.message) text.textContent = status.message;
  const { phase, loaded, total } = status.progress || {};
  const measured = phase === "loading" && total > 0 && Number.isFinite(loaded);
  text.classList.toggle("progress", measured);
  if (measured) text.style.setProperty("--progress", Math.min(100, 100 * loaded / total) + "%");
}

function showFailure(error) {
  stopProgress();
  busy = false;
  if (error.loginRequired) {
    $("exportForm").hidden = true;
    $("loading").hidden = false;
    $("loadingMessage").className = "";
    $("loadingMessage").textContent = error.message;
    $("retry").hidden = true;
    $("exportLogin").hidden = false;
  } else update(error.message, true);
}

function showLibrary() {
  stopProgress();
  const { state, tracks, playlists, folders, message } = library;
  $("summary").textContent = tracks ? playlists.toLocaleString() + (playlists === 1 ? " collection" : " collections")
    + " · " + tracks.toLocaleString() + " songs" + (folders > playlists ? " · " + folders + " folders" : "") : "";
  busy = state === "updating";
  const split = state === "ready" && folders > playlists && message && !/\d+ (numbered )?folders/i.test(message);
  update(split ? folders + " folders · " + message : message, state === "error");
  if (busy) {
    showProgress(library);
    stopWatching = watchLibrary(status => {
      if (status.state === "updating") showProgress(status);
      else {
        library = status;
        showLibrary();
      }
    }, showFailure);
  }
}

async function refreshStatus() {
  stopProgress();
  library = await api("/api/native-library");
  showLibrary();
}

async function save() {
  stopProgress();
  busy = true;
  update("Updating Music → Custom…");
  // The POST owns completion. A poll can still describe the previous library
  // or a queued one-click pin, so it must never unlock the form early.
  stopWatching = watchLibrary(status => {
    if (status.state === "updating" && !status.progress?.pinSource) showProgress(status);
  });
  try {
    if (changed()) {
      const body = automatic ? { automatic: true } : { sources: [...chosen], limit: Number($("limit").value) };
      saved = await api("/api/native-export", { body });
      if (!saved.configured) {
        $("limit").value = saved.limit;
        chosen.clear();
        for (const source of saved.sources) chosen.add(source);
        for (const [id, { row }] of options) {
          row.querySelector("input").checked = chosen.has(id);
          row.classList.toggle("chosen", chosen.has(id));
        }
        filter();
      }
      await refreshStatus();
    } else {
      library = await api("/api/native-library/refresh", { body: {} });
      showLibrary();
    }
  } catch (error) {
    showFailure(error);
  }
}
