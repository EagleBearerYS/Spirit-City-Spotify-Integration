import assert from "node:assert/strict";
import test from "node:test";
import { estimateSelection } from "../public/export-budget.js";

test("Include all sets the smallest limit that includes every selected playlist", () => {
  const selections = [2718, 21, 13, 34, 16];
  assert.deepEqual(estimateSelection(selections, 100), {
    estimated: 184, missing: false, suggestion: 2718, allFit: true,
  });
  assert.equal(estimateSelection(selections, 2718).suggestion, null);
  assert.equal(estimateSelection([1], 100).estimated, 1);
});

test("Fit 5,000 accounts for short, very large and unknown playlists", () => {
  for (const counts of [[3500, 2600], [100, 1400, 100000], [null, 4950], Array(32).fill(2800)]) {
    const { suggestion } = estimateSelection(counts, 5000);
    assert.ok(suggestion > 1 && suggestion < 5000);
    assert.ok(estimateSelection(counts, suggestion).estimated <= 5000);
    assert.ok(estimateSelection(counts, suggestion + 1).estimated > 5000);
    assert.equal(estimateSelection(counts, suggestion).suggestion, null);
  }
  assert.equal(estimateSelection([13, 4999],100).suggestion, 4987);
  assert.equal(estimateSelection([null, 85],100).suggestion, null);
});
