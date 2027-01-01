/**
 * A long Spotify collection starts with one known page. Reserve the rest of
 * the scrollbar at once, so a jump to the end only needs the final page.
 * Page offsets always refer to Spotify's source, including any skipped rows.
 */
export class TrackWindow {
  constructor(first) {
    this.step = first.next;
    this.tracks = [];
    this.pending = new Map();
    const total = Math.min(first.total, 100000);
    this.total = total;
    this.pages = Array.from({ length: Math.ceil(total / this.step) }, (_, i) => ({
      offset: i * this.step, count: Math.min(this.step, total - i * this.step),
    }));
    this.rows = total;
    this.store(this.pages[0], first.tracks);
  }

  // Spotify positions include unavailable songs. Data indices are compacted
  // within a page and display rows are compacted across every known page.
  locate(position) {
    if (!Number.isInteger(position) || position < 0 || position >= this.total) return null;
    const i = Math.floor(position / this.step);
    const page = this.pages[i];
    const item = page.items?.findIndex((track, j) => (track.contextPosition ?? page.offset + j) === position);
    if (item == null || item < 0) return null;
    let row = item;
    for (let p = 0; p < i; p++) row += this.pages[p].count;
    return { index: page.offset + item, row };
  }

  store(page, tracks) {
    const previous = page.count;
    page.items = tracks;
    page.count = Math.max(1, tracks.length);
    this.rows += page.count - previous;
    for (const [index, track] of tracks.entries()) {
      this.tracks[page.offset + index] = track;
    }
    return page.count - previous;
  }

  // Reserve fewer display rows once a page arrives with local or unavailable
  // items filtered out. This avoids both large gaps and incorrect API offsets.
  range(first, visible) {
    const overscan = Math.max(10, Math.min(24, visible));
    const start = Math.max(0, first - overscan);
    const end = first + visible + overscan;
    const pages = [];
    let before = 0, position = 0, anchor;
    for (const page of this.pages) {
      if (position >= end) break;
      position += page.count;
      if (position <= start) {
        before = position;
        continue;
      }
      if (!anchor && position > first) anchor = page;
      pages.push(page);
    }
    return { before, after: this.rows - position, pages, anchor };
  }

  // An ordered queue must not jump over a page the listener never loaded.
  nextUnloaded(index) {
    for (let i = Math.floor(index / this.step); i < this.pages.length; ++i) {
      if (!this.pages[i].items) return this.pages[i];
    }
  }

  following(index, limit) {
    const result = [];
    for (let i = Math.floor(index / this.step); i < this.pages.length && result.length < limit; ++i) {
      const page = this.pages[i];
      if (!page.items) break;
      const from = Math.max(0, index - page.offset);
      result.push(...page.items.slice(from, from + limit - result.length));
    }
    return result;
  }
}
