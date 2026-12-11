/**
 * Computes merged interval length of child spans inside [parentStart, parentEnd]
 * so Self Time vs Child Wait Time is accurate even for overlapping async calls.
 */
export function computeChildrenUnionUs(children, parentStart, parentEnd) {
  if (!children || children.length === 0) return 0;
  const intervals = [];
  for (const c of children) {
    const s = Math.max(parentStart, c.startUs);
    const e = Math.min(parentEnd, c.endUs);
    if (e > s) intervals.push([s, e]);
  }
  if (intervals.length === 0) return 0;

  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curS, curE] = intervals[0];
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i];
    if (s <= curE) {
      curE = Math.max(curE, e);
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return total;
}

/**
 * Collision-free Subtree Lane Packer:
 * Resolves horizontal time collisions between concurrent sibling subtrees
 * (e.g., Promise.all fan-outs) by pushing overlapping subtrees into subsequent
 * visual lanes while keeping `rows[r]` sorted ascending by `startUs` for
 * O(log N) binary-search hit-testing.
 */
export function packFlamegraphRows(tree, criticalPathResult) {
  const { roots, byId, minStartUs, maxEndUs } = tree;
  if (!byId || byId.size === 0) {
    return {
      rows: [],
      maxDepth: 0,
      minStartUs: 0,
      maxEndUs: 0,
      totalDurationUs: 0,
      spanCount: 0,
    };
  }

  const criticalSet = new Set(criticalPathResult?.criticalSpanIds || []);
  const rows = [];

  function rowIsFree(rowIdx, startUs) {
    const row = rows[rowIdx];
    if (!row || row.length === 0) return true;
    const last = row[row.length - 1];
    return last.endUs <= startUs;
  }

  function toPackedSpan(node, visualRow) {
    const childWaitUs = computeChildrenUnionUs(node.children, node.startUs, node.endUs);
    const selfTimeUs = Math.max(0, node.durationUs - childWaitUs);

    return {
      spanId: node.spanId,
      parentSpanId: node.parentSpanId,
      serviceName: node.serviceName,
      operationName: node.operationName,
      kind: node.kind,
      depth: node.depth, // Preserved tree depth for Trace Diff alignment
      visualRow,
      startUs: node.startUs,
      endUs: node.endUs,
      offsetUs: node.startUs - minStartUs,
      durationUs: node.durationUs,
      selfTimeUs,
      childWaitUs,
      statusCode: node.statusCode,
      isCritical: criticalSet.has(node.spanId),
      attributes: node.attributes || {},
    };
  }

  function placeSubtree(node, minRow) {
    let r = minRow;
    while (!rowIsFree(r, node.startUs)) {
      r++;
    }
    if (!rows[r]) rows[r] = [];
    rows[r].push(toPackedSpan(node, r));

    const sortedChildren = [...(node.children || [])].sort((a, b) => a.startUs - b.startUs);
    if (sortedChildren.length === 0) return r;

    let maxBottomRow = r;
    let nextChildMinRow = r + 1;
    let activeGroupMaxEnd = -Infinity;

    for (let i = 0; i < sortedChildren.length; i++) {
      const child = sortedChildren[i];
      // If this child starts after all previous siblings finished, it can reuse r + 1
      if (child.startUs >= activeGroupMaxEnd) {
        nextChildMinRow = r + 1;
        activeGroupMaxEnd = child.endUs;
      } else {
        activeGroupMaxEnd = Math.max(activeGroupMaxEnd, child.endUs);
      }

      const subtreeBottom = placeSubtree(child, nextChildMinRow);
      maxBottomRow = Math.max(maxBottomRow, subtreeBottom);

      const nextSibling = sortedChildren[i + 1];
      if (nextSibling && nextSibling.startUs < activeGroupMaxEnd) {
        nextChildMinRow = subtreeBottom + 1;
      }
    }

    return maxBottomRow;
  }

  const sortedRoots = [...(roots || [])].sort((a, b) => a.startUs - b.startUs);
  let nextRootRow = 0;
  let rootMaxEnd = -Infinity;
  for (const root of sortedRoots) {
    if (root.startUs >= rootMaxEnd) {
      nextRootRow = 0;
      rootMaxEnd = root.endUs;
    } else {
      rootMaxEnd = Math.max(rootMaxEnd, root.endUs);
    }
    const bottom = placeSubtree(root, nextRootRow);
    nextRootRow = bottom + 1;
  }

  // Ensure every non-empty row is strictly sorted by startUs for binary search
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i]) rows[i] = [];
    else rows[i].sort((a, b) => a.startUs - b.startUs);
  }

  return {
    rows,
    maxDepth: Math.max(0, rows.length - 1),
    minStartUs,
    maxEndUs,
    totalDurationUs: Math.max(1, maxEndUs - minStartUs),
    spanCount: byId.size,
  };
}
