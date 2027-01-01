export const MAX_TRACKS = 5000;
export const MAX_SOURCES = 32;
export const SONGS_PER_FOLDER = 100;

const planned = (count, limit) => Number.isSafeInteger(count) && count >= 0 ? Math.min(count, limit) : limit;

// Never combine the last few songs of one playlist with the next one.
// Unknown Spotify counts use the same upper bound as the song estimate.
export function foldersForList(count, limit) {
  if (!Number.isSafeInteger(limit) || limit < 2 || limit > MAX_TRACKS) return 0;
  return Math.ceil(planned(count, limit) / SONGS_PER_FOLDER);
}

// Spotify counts include unavailable items. The writer makes the final
// decision from playable rows. Never block a save based on estimates alone.
export function estimateSelection(counts, limit) {
  const missing = counts.some(n => !Number.isSafeInteger(n) || n < 0);
  const total = cap => counts.reduce((sum, n) => sum + planned(n, cap), 0);
  const estimated = total(limit);
  let low = 2, high = MAX_TRACKS;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (total(mid) <= MAX_TRACKS) low = mid;
    else high = mid - 1;
  }
  const allFit = !missing && counts.reduce((a, b) => a + b, 0) <= MAX_TRACKS;
  const largest = Math.max(2, ...counts.filter(Number.isSafeInteger));
  const canExpand = !missing && counts.length > 0 && largest > limit;
  const suggest = estimated > MAX_TRACKS || canExpand && low > limit;
  const suggestion = suggest ? allFit ? largest : low : null;
  return { estimated, missing, suggestion, allFit };
}
