import { $, api, artwork, button, caption, clock, collectionArtwork, el, icon, notify } from "./music-ui.js";
import { CustomPins } from "./custom-pins.js";
import { TrackWindow } from "./track-window.js";
import { linkToSpotify } from "./spotify-links.js";

const liked = { source: "spotify:liked", name: "Liked Songs" };
const isLiked = item => item.source === liked.source;
const nextPage = (view, index) => view.window ? view.window.nextUnloaded(index) : view.next;
const trackCount = n => Number.isFinite(n) ? n.toLocaleString() + (n === 1 ? " song" : " songs") : "";

function collectionRow(item, select) {
  const row = button("", "collection", () => select(item));
  row.dataset.source = item.source;
  row.dataset.match = collectionText(item);
  row.append(collectionArtwork(item), caption(item.name, item.owner || trackCount(item.trackCount)));
  return row;
}

function collectionText(item) {
  return (item.name + " " + (item.owner || "")).toLocaleLowerCase();
}

// Keep an album or playlist's entire context. For ordered lists put the selected
// result first and include upcoming songs so that Next continues the queue.
export function playBody(view, index) {
  const track = view.tracks[index];
  if (view.source && !isLiked(view)) {
    // A duplicate may exist in a skipped page before a scrollbar jump. Use
    // Spotify's source position there even if only one occurrence is loaded.
    const exactPosition = Number.isInteger(track.contextPosition) &&
      ((view.window && index >= view.window.step) ||
        view.tracks.some((other, i) => i !== index && other.uri === track.uri));
    const offset = exactPosition ? { offsetPosition: track.contextPosition } : { offsetUri: track.uri };
    return { contextUri: view.source, ...offset, positionMs: 0 };
  }
  const tail = view.window ? view.window.following(index, 100) : view.tracks.slice(index, index + 100);
  // Reaching the last loaded song is not necessarily the end of Liked Songs.
  if (tail.length === 1 && (!isLiked(view) || nextPage(view, index) == null)) {
    const first = view.window ? view.window.following(0, 99) : view.tracks.slice(0, 99);
    tail.push(...first.slice(0, index));
  }
  return { uris: tail.map(row => row.uri), positionMs: 0 };
}

export class Catalog {
  constructor(play, toggle, onError) {
    this.play = play;
    this.toggle = () => {
      this.pendingStart = null;
      toggle();
    };
    this.onError = onError;
    this.pins = new CustomPins(error => error.loginRequired ? onError(error) : notify(error.message));
    this.cache = new Map();
    this.home = { collections: [], next: 0 };
    this.activeCollection = liked;
    this.current = "";
    this.playing = false;
    this.results = $("results");
    this.trackRows = new Map();
    this.playlistFilter = "";
    $("findPlaylist").onclick = () => this.filterLibrary(true);
    $("clearPlaylistFilter").onclick = () => this.filterLibrary(false);
    $("playlistFilter").oninput = () => {
      this.playlistFilter = $("playlistFilter").value.trim().toLocaleLowerCase();
      $("collections").scrollTop = 0;
      this.applyFilter();
      this.indexPlaylists();
    };
    $("playlistFilter").onkeydown = event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.filterLibrary(false);
      } else if (event.key === "Enter") {
        const first = Array.from($("collections").querySelectorAll(".collection")).find(row => !row.hidden);
        first?.click();
      }
    };
    $("refreshLibrary").onclick = () => this.refreshLibrary();
    $("showLibrary").onclick = () => {
      if (matchMedia("(max-width: 490px)").matches) this.menu(!document.body.classList.contains("library-open"));
      else this.open(liked);
    };
    $("hideLibrary").onclick = $("libraryShade").onclick = () => this.menu(false);
    $("search").onfocus = () => this.menu(false);
    $("search").oninput = () => this.search();
    $("clearSearch").onclick = () => {
      this.open(this.activeCollection);
      $("search").focus();
    };
    $("searchForm").onsubmit = event => { event.preventDefault(); this.search(true); };
    $("collections").onscroll = () => {
      const list = $("collections");
      if (list.scrollTop + list.clientHeight + 160 > list.scrollHeight && !this.home.error) this.moreHome();
    };
    this.results.onscroll = () => {
      const list = this.results;
      if (this.view.window) return this.drawWindow(this.view);
      if (list.scrollTop + list.clientHeight + 160 > list.scrollHeight && !this.view.error && !this.view.query) {
        this.more(this.view);
      }
    };
    if (globalThis.ResizeObserver) {
      const observer = new ResizeObserver(() => {
        if (this.view?.window) this.drawWindow(this.view, true);
      });
      observer.observe(this.results);
    }
  }

  menu(show) {
    document.body.classList.toggle("library-open", show);
    $("showLibrary").setAttribute("aria-expanded", String(show));
  }

  filterLibrary(show) {
    $("libraryHeading").hidden = show;
    $("libraryFilter").hidden = !show;
    if (show) $("playlistFilter").focus();
    else {
      $("playlistFilter").value = "";
      $("playlistFilter").oninput();
      $("findPlaylist").focus();
    }
  }

  applyFilter() {
    let found = false;
    for (const row of $("collections").querySelectorAll(".collection")) {
      row.hidden = !row.dataset.match.includes(this.playlistFilter);
      if (!row.hidden) found = true;
    }
    if (this.noMatch) this.noMatch.hidden = found || this.home.next !== null || !!this.home.error;
  }

  indexPlaylists() {
    clearTimeout(this.indexTimer);
    // Search private and followed playlists too. Discover remaining library
    // pages on demand, one at a time, without delaying catalog search.
    const home = this.home;
    const refreshingSelection = home.next <= home.restoreThrough;
    if ((!this.view?.query && !this.playlistFilter && !refreshingSelection) || home.loading || home.error ||
        home.next === null || home.next >= 500) return;
    this.indexTimer = setTimeout(() => this.moreHome(), 100);
  }

  refresh() {
    this.cache.clear();
    const restoreThrough = this.home.collections.findIndex(item => item.source === this.activeCollection.source);
    this.home = { collections: [], next: 0, restoreThrough };
    this.moreHome();
    this.open(this.activeCollection);
    void this.pins.refresh();
  }

  async refreshLibrary() {
    const action = $("refreshLibrary");
    if (action.disabled) return;
    action.disabled = true;
    action.setAttribute("aria-busy", "true");
    try {
      // Only an explicit refresh evicts the bridge's warm metadata cache.
      await api("/api/music/refresh", { body: {} });
      this.refresh();
    } catch (error) {
      this.onError(error);
    } finally {
      action.disabled = false;
      action.removeAttribute("aria-busy");
    }
  }

  async moreHome() {
    const home = this.home;
    if (home.loading || home.next === null) return;
    home.loading = true;
    home.error = null;
    this.drawHome();
    try {
      const data = await api("/api/music/home?offset=" + home.next);
      home.collections.push(...data.collections);
      home.next = data.next;
      if (this.home === home) {
        const selected = data.collections.find(item => item.source === this.activeCollection.source);
        if (selected) {
          this.activeCollection = selected;
          const view = this.cache.get(selected.source);
          if (view) Object.assign(view, selected);
          if (this.view === view) {
            this.drawHeading();
            this.markPlaying(this.current, this.playing, this.context);
          }
        }
      }
    } catch (error) {
      home.error = error;
      this.onError(error);
    } finally {
      home.loading = false;
      if (this.home === home) {
        this.drawHome();
        this.indexPlaylists();
        if (this.view?.query && ["All", "Playlists"].includes(this.view.filter)) this.drawResults();
      }
    }
  }

  drawHome() {
    const list = $("collections");
    const { collections, next, error, loading } = this.home;
    const top = list.scrollTop;
    if (this.drawnHome !== this.home) {
      this.drawnHome = this.home;
      list.replaceChildren(collectionRow(liked, choice => this.open(choice)));
      this.homeCount = 0;
    }
    this.homeFooter?.remove();
    const rows = collections.slice(this.homeCount).map(item => collectionRow(item, choice => this.open(choice)));
    this.homeCount = collections.length;
    list.append(...rows);
    this.homeFooter = el("div");
    this.noMatch = el("p", "empty", "No matching playlists.");
    this.homeFooter.append(this.noMatch);
    if (loading) this.homeFooter.append(el("div", "loading", "Loading"));
    else if (next !== null) this.homeFooter.append(button(error ? "Retry playlists" : "More playlists", "more", () => this.moreHome()));
    list.append(this.homeFooter);
    this.applyFilter();
    list.scrollTop = top;
    this.markCollection();
  }

  markCollection() {
    for (const node of $("collections").querySelectorAll(".collection")) {
      node.setAttribute("aria-current", String(node.dataset.source === this.view?.source));
    }
  }

  open(item, fromSearch = false) {
    this.pendingStart = null;
    this.menu(false);
    clearTimeout(this.searchTimer);
    if (!fromSearch) this.searchRequest?.abort();
    this.previousSearch = fromSearch ? this.view : null;
    $("search").value = "";
    $("clearSearch").hidden = true;
    this.activeCollection = item;
    const cached = this.cache.get(item.source);
    const view = cached || { ...item, tracks: [], next: 0, total: item.trackCount };
    if (this.view) this.view.scroll = this.view === view ? 0 : this.results.scrollTop;
    if (cached) this.cache.delete(item.source);
    if (this.cache.size >= 16) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(item.source, view);
    this.view = view;
    this.indexPlaylists();
    this.markCollection();
    this.drawHeading();
    this.results.scrollTop = 0;
    this.drawResults(view.scroll);
    if (view.next === 0) this.more(view);
  }

  search(immediate = false) {
    const query = $("search").value.trim();
    if (!query) return this.open(this.activeCollection);
    $("clearSearch").hidden = false;
    if (query === this.view.query && (!immediate || this.view.started)) return;
    clearTimeout(this.searchTimer);
    this.searchRequest?.abort();
    const view = { query, tracks: [], albums: [], playlists: [], filter: "All", next: 0 };
    this.showSearch(view);
    if (immediate) this.more(view);
    else this.searchTimer = setTimeout(() => this.more(view), 250);
  }

  showSearch(view) {
    this.pendingStart = null;
    if (this.view) this.view.scroll = this.results.scrollTop;
    this.view = view;
    this.indexPlaylists();
    this.markCollection();
    this.drawHeading();
    this.results.scrollTop = 0;
    this.drawResults(view.scroll);
  }

  more(view) {
    if (view.loading || view.next === null) return view.reading;
    return view.reading = this.readMore(view);
  }

  async readMore(view) {
    view.error = null;
    view.loading = view.started = true;
    const params = new URLSearchParams({ offset: String(view.next) });
    const endpoint = view.query ? "/api/music/search?" : "/api/music/tracks?";
    params.set(view.query ? "q" : "source", view.query || view.source);
    const controller = new AbortController();
    if (view.query) this.searchRequest = controller;
    this.drawResults();
    try {
      const page = await api(endpoint + params, { signal: controller.signal });
      if (!view.query && view.next === 0 && page.total > 200 && page.next > 0) {
        view.window = new TrackWindow(page);
        view.tracks = view.window.tracks;
      } else {
        view.tracks.push(...page.tracks);
      }
      if (view.query) {
        view.albums.push(...page.albums);
        view.playlists.push(...page.playlists);
      } else {
        view.total = page.total;
        if (!isLiked(view) && !view.preview) {
          view.preview = page.tracks.find(track => track.image)?.image;
          const item = this.home.collections.find(item => item.source === view.source);
          if (item && view.preview) {
            item.preview = view.preview;
            const row = Array.from($("collections").querySelectorAll(".collection"))
              .find(node => node.dataset.source === view.source);
            if (!row?.querySelector("img")) row?.querySelector(".art")?.replaceWith(collectionArtwork(item));
          }
        }
      }
      view.next = view.window ? null : page.next;
    } catch (error) {
      if (error.name !== "AbortError") {
        view.error = error;
        if (error.loginRequired || this.view === view && ![403, 404].includes(error.status)) this.onError(error);
      }
    } finally {
      view.loading = false;
      if (this.view === view) {
        this.drawHeading();
        this.drawResults();
      }
    }
  }

  drawHeading() {
    const view = this.view;
    const heading = $("heading");
    linkToSpotify($("spotifyAttribution"), this.activeCollection.source, this.activeCollection.name);
    this.collectionButton = null;
    if (view.query) {
      const filters = el("div", "filters");
      for (const name of ["All", "Songs", "Playlists", "Albums"]) {
        const item = button(name, "filter", () => {
          view.filter = name;
          this.results.scrollTop = 0;
          this.drawHeading();
          this.drawResults();
        });
        item.setAttribute("aria-pressed", String(view.filter === name));
        filters.append(item);
      }
      heading.replaceChildren(filters);
      return;
    }
    const hero = el("div", isLiked(view) ? "hero liked-hero" : "hero");
    if (this.previousSearch) hero.append(button("Back to results", "tool", () => {
      $("search").value = this.previousSearch.query;
      $("clearSearch").hidden = false;
      this.showSearch(this.previousSearch);
      if (!this.previousSearch.started) this.more(this.previousSearch);
    }, "back"));
    hero.append(collectionArtwork(view, true));
    const info = el("div", "hero-info");
    const kind = view.source.startsWith("spotify:album:") ? "Album" : "Playlist";
    const title = el("h1");
    const titleLink = el("a", "title-link");
    titleLink.append(el("span", "clip", view.name), icon("open"));
    linkToSpotify(titleLink, view.source, view.name);
    title.append(titleLink);
    const details = [trackCount(view.total), view.owner].filter(Boolean);
    const description = details.join(" · ") || "Spotify";
    const subtitle = el("p");
    let summary = subtitle;
    const jump = view.window && this.openJump ? button("", "jump-trigger", this.openJump) : null;
    if (jump) {
      summary = el("span", "jump-description");
      jump.setAttribute("aria-haspopup", "dialog");
      jump.setAttribute("aria-keyshortcuts", "Control+g");
      jump.append(summary, icon("down"));
      subtitle.append(jump);
    }
    const pin = this.pins.control(view, (limit, folders) => {
      const parts = [limit, folders, ...details].filter(Boolean);
      subtitle.classList.toggle("limited", !!(limit || folders));
      if (limit || folders) {
        // Hide whole trailing details when a compact header runs out of room.
        // Keep the complete description available on hover.
        summary.replaceChildren(...parts.map((text, i) => el("span", "", (i ? " · " : "") + text)));
      } else summary.textContent = description;
      subtitle.title = parts.join(" · ") || description;
      if (jump) {
        jump.title = "Go to song number (Ctrl+G) · " + subtitle.title;
        jump.setAttribute("aria-label", "Go to song number. " + subtitle.title);
      }
    });
    info.append(el("span", "hero-kind", kind), title, subtitle);
    const play = button("Play " + view.name, "play", () => {
      if (this.playingCollection) this.toggle();
      else if (view.tracks.length) this.start(view, view.tracks.findIndex(Boolean));
      else this.play({ title: view.name, artist: view.owner || "Spotify", image: view.image },
        { contextUri: view.source, positionMs: 0 });
    }, "play");
    this.collectionButton = play;
    this.noSongs = !view.tracks.length && (isLiked(view) || view.total === 0);
    hero.append(info, pin, play);
    heading.replaceChildren(hero);
  }

  async start(view, index) {
    this.pendingStart = null;
    const track = view.tracks[index];
    let body = playBody(view, index);
    // Ordinary clicks start synchronously. At a cold page boundary, join the
    // same read as the scroller before handing Spotify its immutable URI list.
    if (isLiked(view) && body.uris.length <= 10) {
      const page = nextPage(view, index);
      if (page != null) {
        const ticket = this.pendingStart = {};
        if (view.window) await this.ensurePage(view, page, ticket);
        else await this.more(view);
        if (this.pendingStart !== ticket || this.view !== view) return;
        this.pendingStart = null;
        if (this.blocked?.select || (view.window ? page.error : view.error)?.loginRequired) return;
        body = playBody(view, index);
      }
    }
    this.requested = { view, index, uri: track.uri, uris: body.uris };
    const art = track.image || view.image;
    this.play({ ...track, image: art, collectionImage: view.image }, body);
  }

  trackRow(track, index, view) {
    const row = button("", "track", () => {
      if (row === this.currentRow) this.toggle();
      else this.start(view, index);
    });
    if (!this.trackRows.has(track.uri)) this.trackRows.set(track.uri, []);
    this.trackRows.get(track.uri).push({ row, index });
    row.dataset.uri = track.uri;
    row.dataset.index = String(index);
    row.disabled = !!this.blocked?.select;
    const art = artwork(track.image, { fallback: view.image });
    const action = icon("play");
    action.classList.add("action");
    row.append(el("span", "track-num", String((track.contextPosition ?? index) + 1)), art, caption(track.title, track.artist),
      el("span", "track-duration", clock(track.durationMs)), action);
    return row;
  }

  drawResults(scroll) {
    const view = this.view;
    clearTimeout(this.pageTimer);
    if (view.window) return this.drawWindow(view, true, scroll);
    const list = this.results;
    const top = scroll ?? list.scrollTop;
    // Keep existing album art and keyboard focus when scrolling a long collection.
    const append = !view.query && this.drawnView === view;
    const start = append ? this.drawnCount : 0;
    if (!append) this.trackRows.clear();
    const rows = [];
    const show = name => !view.query || view.filter === "All" || view.filter === name;
    const section = (name, items) => {
      if (items.length === 0) return;
      if (view.query && view.filter === "All") rows.push(el("h2", "section-heading", name));
      rows.push(...items);
    };
    const row = item => collectionRow(item, choice => this.open(choice, true));
    let matches = [];
    if (view.query && show("Playlists")) {
      const term = view.query.toLocaleLowerCase();
      matches = [liked, ...this.home.collections].filter(item => collectionText(item).includes(term));
      if (view.filter === "All") section("Your library", matches.slice(0, 3).map(row));
    }
    if (show("Songs")) section("Songs", view.tracks.slice(start).map((track, i) => this.trackRow(track, start + i, view)));
    if (view.query) {
      if (show("Playlists")) {
        const unique = new Map([...matches, ...view.playlists].map(item => [item.source, item]));
        if (view.filter === "All") for (const item of matches) unique.delete(item.source);
        section("Playlists", Array.from(unique.values(), row));
      }
      if (show("Albums")) section("Albums", view.albums.map(row));
    }
    const footer = el("div");
    if (view.loading || !view.started) footer.append(el("div", "loading", view.query ? "Searching Spotify" : "Loading songs"));
    else if (view.error) {
      const blocked = !isLiked(view) && view.source && [403, 404].includes(view.error.status);
      footer.append(el("p", "empty", blocked ? "Spotify can’t show these tracks here. Try the playlist’s Play button above." : view.error.message));
      footer.append(button("Try again", "more", () => this.more(view)));
    } else {
      if (!rows.length && !start) {
        const message = view.query ? "No matches found. Try another song, artist or playlist."
          : isLiked(view) ? "No Liked Songs yet. Search Spotify or choose a playlist."
          : "No playable songs in this collection.";
        footer.append(el("p", "empty", message));
        if (isLiked(view)) footer.append(button("Search Spotify", "more", () => $("search").focus()));
      }
      if (view.next !== null) footer.append(button(view.query ? "More results" : "More songs", "more", () => this.more(view)));
    }
    if (append) this.resultsFooter.remove();
    else list.replaceChildren();
    this.drawnView = view;
    this.drawnCount = view.tracks.length;
    this.resultsFooter = footer;
    list.append(...rows, footer);
    list.scrollTop = top;
    this.markPlaying(this.current, this.playing, this.context);
  }

  drawWindow(view, force = false, scroll = this.results.scrollTop) {
    const list = this.results;
    const win = view.window;
    const old = win.viewport;
    const resized = old && (old.width !== list.clientWidth || old.height !== list.clientHeight);
    // A resize can be reported by either the scroll or the resize observer.
    if (resized) force = true;
    let stickToEnd = false;
    if (force || !win.songHeight) {
      const style = globalThis.getComputedStyle?.(list);
      win.songHeight = parseFloat(style?.getPropertyValue("--song-height")) || 42;
      win.padding = parseFloat(style?.paddingTop) || 0;
      if (old && (resized || old.songHeight !== win.songHeight)) {
        stickToEnd = old.atEnd;
        // Use the latest scroll, even if the browser hasn't dispatched its event
        // yet. Near the bottom a taller viewport can clamp it before we resize
        // our spacers. In that case, and for cached lists, retain the saved top.
        const visibleList = this.drawnView === view;
        const clamped = list.scrollTop < old.top && list.scrollHeight - list.clientHeight - list.scrollTop <= 2;
        const oldTop = visibleList && !clamped ? scroll : old.top;
        const active = visibleList ? Number(this.currentRow?.dataset.row) : NaN;
        scroll = oldTop / old.songHeight * win.songHeight;
        if (stickToEnd) {
          scroll = Math.max(0, win.rows * win.songHeight - list.clientHeight);
        } else if (Number.isFinite(active)) {
          const center = old.padding + (active + .5) * old.songHeight - oldTop;
          if (center >= 0 && center <= old.height) {
            // Keep playback in view without pulling a listener away from a
            // different part of the list they were deliberately browsing.
            const start = win.padding + active * win.songHeight;
            scroll = Math.min(start, Math.max(scroll, start + win.songHeight - list.clientHeight));
          }
        }
      }
    }
    const height = win.songHeight;
    const visible = Math.max(1, Math.ceil(list.clientHeight / height));
    const first = Math.min(win.rows - 1, Math.max(0, Math.floor(scroll / height)));
    const range = win.range(first, visible);
    const previous = this.range;
    this.range = range;
    if (!force && this.drawnView === view && previous?.before === range.before && previous?.after === range.after) {
      this.rememberViewport(win);
      return;
    }
    const focused = this.drawnView === view ? document.activeElement : null;
    const focusIndex = focused?.dataset?.index;
    const spacer = count => {
      const node = el("div", "song-space");
      node.style.height = count * height + "px";
      return node;
    };
    const rows = [spacer(range.before)];
    this.trackRows.clear();
    let displayRow = range.before;
    for (const page of range.pages) {
      const firstRow = displayRow;
      displayRow += page.count;
      if (page.items?.length) {
        page.items.forEach((track, i) => {
          const row = this.trackRow(track, page.offset + i, view);
          // Unavailable tracks can make display rows differ from API offsets.
          row.dataset.row = String(firstRow + i);
          rows.push(row);
        });
        continue;
      }
      const space = spacer(page.count);
      const state = el("div", "page-state");
      if (page.error) {
        state.append(el("p", "", page.error.message), button("Retry", "filter", () => {
          page.error = null;
          this.drawWindow(view, true);
        }));
      } else if (page.items) {
        state.append(el("p", "", "No playable songs on this page."));
      } else {
        state.append(el("p", "loading", "Loading songs " + (page.offset + 1) + "–" + (page.offset + page.count)));
      }
      space.append(state);
      rows.push(space);
    }
    rows.push(spacer(range.after));
    list.replaceChildren(...rows);
    list.scrollTop = stickToEnd ? Math.max(0, list.scrollHeight - list.clientHeight) : scroll;
    this.rememberViewport(win);
    this.drawnView = view;
    this.markPlaying(this.current, this.playing, this.context);
    if (focusIndex) {
      const target = list.querySelector('[data-index="' + focusIndex + '"]');
      if (focused.classList.contains("jump-arrival")) target?.classList.add("jump-arrival");
      target?.focus({ preventScroll: true });
    }
    this.scheduleWindow(view);
  }

  scheduleWindow(view) {
    // During a scrollbar drag, render a placeholder immediately but wait for the
    // thumb to settle before fetching. Keep at most two page requests in flight.
    clearTimeout(this.pageTimer);
    if (this.range.pages.some(page => !page.items && !page.error && !view.window.pending.has(page))) {
      this.pageTimer = setTimeout(() => this.loadWindow(view), 65);
    }
  }

  rememberViewport(win) {
    const list = this.results;
    const bottom = list.scrollHeight - list.clientHeight;
    win.viewport = {
      width: list.clientWidth, height: list.clientHeight, top: list.scrollTop,
      songHeight: win.songHeight, padding: win.padding,
      atEnd: bottom > 0 && bottom - list.scrollTop <= 2,
    };
  }

  loadWindow(view) {
    if (view !== this.view) return;
    const { anchor, pages } = this.range;
    for (const page of [anchor, ...pages]) {
      if (view.window.pending.size >= 2) break;
      if (!page || page.items || page.error || view.window.pending.has(page)) continue;
      void this.fetchPage(view, page);
    }
  }

  fetchPage(view, page) {
    const { pending } = view.window;
    if (!pending.has(page)) pending.set(page, this.readPage(view, page));
    return pending.get(page);
  }

  async readPage(view, page) {
    const win = view.window;
    page.error = null;
    let delta = 0, firstPlayablePage = false;
    try {
      const params = new URLSearchParams({ source: view.source, offset: String(page.offset) });
      const data = await api("/api/music/tracks?" + params);
      firstPlayablePage = !view.tracks.length && data.tracks.length > 0;
      delta = win.store(page, data.tracks);
      if (firstPlayablePage && this.view === view) this.drawHeading();
    } catch (error) {
      page.error = error;
      if (error.loginRequired) this.onError(error);
    } finally {
      win.pending.delete(page);
      if (this.view === view) {
        // An offscreen lookahead must not detach the button between pointer
        // down and click. Rebuild only for visible pages or a layout change.
        if (delta || firstPlayablePage || this.range.pages.includes(page)) {
          const above = page.offset < this.range.anchor?.offset;
          this.drawWindow(view, true, this.results.scrollTop + (above ? delta * win.songHeight : 0));
        } else this.scheduleWindow(view);
      }
    }
  }

  async ensurePage(view, page, ticket) {
    const win = view.window;
    while (this.view === view && (!ticket || ticket === this.pendingStart) && !page.items) {
      if (win.pending.has(page) || win.pending.size < 2) return this.fetchPage(view, page);
      await Promise.race(win.pending.values());
    }
  }

  async locateSong(view, position) {
    const win = view.window;
    if (!Number.isInteger(position) || position < 0 || position >= win.total) return null;
    const page = win.pages[Math.floor(position / win.step)];
    await this.ensurePage(view, page);
    if (this.view !== view) return null;
    if (page.error) throw page.error;
    return win.locate(position);
  }

  revealSong(view, { index, row }) {
    if (this.view !== view) return;
    const win = view.window;
    const top = win.padding + (row + .5) * win.songHeight - this.results.clientHeight / 2;
    this.drawWindow(view, true, Math.max(0, top));
    const target = this.results.querySelector('[data-index="' + index + '"]');
    if (!target) return;
    target.classList.add("jump-arrival");
    target.focus({ preventScroll: true });
    // Warm only the adjacent page. Jumping by itself never starts playback.
    const next = win.pages[Math.floor(index / win.step) + 1];
    if (isLiked(view) && next && !next.items && !next.error && win.pending.size < 2)
      void this.fetchPage(view, next);
  }

  markPlaying(uri, playing, context, blocked = this.blocked || {}) {
    if (blocked.select || this.current !== uri || this.playing !== playing) this.pendingStart = null;
    if (this.blocked?.select !== blocked.select) {
      for (const matches of this.trackRows.values()) {
        for (const { row } of matches) row.disabled = !!blocked.select;
      }
    }
    this.blocked = blocked;
    this.context = context;
    const source = this.view?.source;
    const knownContext = /^spotify:(playlist|album):/.test(context);
    const request = this.requested;
    if (knownContext && request?.view.source !== context) this.requested = null;
    else if (request && request.uri !== uri) {
      // Connect supplies no playlist context for URI queues. Keep the local
      // source only while playback stays inside the exact list we submitted.
      if (request.uris?.includes(uri)) {
        request.uri = uri;
        request.index = request.view.tracks.findIndex(track => track?.uri === uri);
      } else this.requested = null;
    }
    const selectedHere = this.requested && (this.requested.view === this.view ||
      (source && this.requested.view.source === source));
    if (this.collectionButton) {
      this.playingCollection = !!selectedHere || source === context;
      const pause = this.playingCollection && playing;
      this.collectionButton.disabled = this.noSongs || !!(this.playingCollection ? blocked.toggle : blocked.select);
      const label = (pause ? "Pause " : "Play ") + this.view.name;
      this.collectionButton.title = label;
      this.collectionButton.setAttribute("aria-label", label);
      this.collectionButton.querySelector("use").setAttribute("href", pause ? "#i-pause" : "#i-play");
    }
    const matches = this.trackRows.get(uri) || [];
    // A URI can occur on several pages and in more than one collection.
    // A hidden selected occurrence must not turn a different one into Pause.
    const matchingList = !this.requested && (source === context || (!knownContext &&
      (!source || source === liked.source)));
    const current = (selectedHere ? matches.find(item => item.index === this.requested.index)
      : matchingList ? matches[0] : null)?.row;
    if (this.currentRow && this.currentRow !== current) {
      this.currentRow.disabled = !!blocked.select;
      this.currentRow.removeAttribute("aria-current");
      this.currentRow.querySelector(".action use").setAttribute("href", "#i-play");
    }
    if (current) {
      current.disabled = !!blocked.toggle;
      current.setAttribute("aria-current", "true");
      current.querySelector(".action use").setAttribute("href", playing ? "#i-pause" : "#i-play");
    }
    this.currentRow = current;
    this.current = uri;
    this.playing = playing;
  }
}
