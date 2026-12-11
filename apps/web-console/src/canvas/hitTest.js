/**
 * O(log N) binary-search hit-testing on sorted depth-row span arrays.
 * Each `rows[depth]` array is sorted ascending by `startUs`.
 */
export function findSpanAtPoint(rows, depth, targetUs) {
  if (!rows || depth < 0 || depth >= rows.length) return null;
  const row = rows[depth];
  if (!row || row.length === 0) return null;

  // Upper-bound binary search for last span whose startUs <= targetUs
  let lo = 0;
  let hi = row.length - 1;
  let candidate = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (row[mid].startUs <= targetUs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate === -1) return null;
  const span = row[candidate];
  if (targetUs <= span.endUs) return span;

  // Check immediate neighbor in case of slight sibling overlap
  if (candidate > 0) {
    const prev = row[candidate - 1];
    if (targetUs >= prev.startUs && targetUs <= prev.endUs) return prev;
  }
  return null;
}

/**
 * Binary-searches the visible index range [startIdx, endIdx] inside a sorted row
 * so off-screen spans are skipped in O(log N) before rendering.
 */
export function getVisibleSliceRange(row, viewStartUs, viewEndUs) {
  if (!row || row.length === 0) return [0, -1];

  let lo = 0;
  let hi = row.length - 1;
  let first = row.length;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (row[mid].endUs >= viewStartUs) {
      first = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  lo = first;
  hi = row.length - 1;
  let last = first - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (row[mid].startUs <= viewEndUs) {
      last = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return [first, last];
}
