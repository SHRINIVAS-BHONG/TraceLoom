/**
 * Builds an out-of-order causal span tree and computes depth + wall-clock bounds.
 */
export function buildCausalTree(rawSpans = []) {
  if (!rawSpans || rawSpans.length === 0) {
    return { roots: [], byId: new Map(), minStartUs: 0, maxEndUs: 0 };
  }

  const byId = new Map();
  let minStartUs = Infinity;
  let maxEndUs = -Infinity;

  for (const s of rawSpans) {
    const startUs = Number(s.startUs);
    const durationUs = Math.max(1, Number(s.durationUs || 1));
    const endUs = startUs + durationUs;
    minStartUs = Math.min(minStartUs, startUs);
    maxEndUs = Math.max(maxEndUs, endUs);

    byId.set(s.spanId, {
      ...s,
      serviceName: s.meta?.serviceName || s.serviceName || 'unknown',
      startUs,
      durationUs,
      endUs,
      depth: 0,
      children: [],
    });
  }

  const roots = [];
  for (const node of byId.values()) {
    const parent = node.parentSpanId ? byId.get(node.parentSpanId) : null;
    if (parent && parent !== node) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort roots and children by startUs and assign depth iteratively
  roots.sort((a, b) => a.startUs - b.startUs);
  const stack = roots.map((r) => ({ node: r, depth: 0 }));
  const visited = new Set();

  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (visited.has(node.spanId)) continue;
    visited.add(node.spanId);
    node.depth = depth;
    node.children.sort((a, b) => a.startUs - b.startUs);
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i], depth: depth + 1 });
    }
  }

  return { roots, byId, minStartUs, maxEndUs };
}

/**
 * O(N log N) Critical-Path solver via backward sweep from root completion.
 * Isolates the exact non-overlapping blocking segments responsible for wall-clock latency.
 */
export function computeCriticalPath(tree) {
  const { roots, minStartUs, maxEndUs } = tree;
  if (!roots || roots.length === 0) {
    return {
      criticalSpanIds: [],
      criticalSegments: [],
      serviceBreakdown: [],
      totalDurationUs: 0,
    };
  }

  // Pick root that finishes latest (primary request lifecycle)
  const primaryRoot = roots.reduce((best, r) => (r.endUs > best.endUs ? r : best), roots[0]);
  const criticalSpanSet = new Set();
  const segments = [];

  function walkBackward(node, windowStart, windowEnd) {
    if (windowEnd <= windowStart) return;
    criticalSpanSet.add(node.spanId);

    const children = node.children;
    if (!children || children.length === 0) {
      segments.push({
        spanId: node.spanId,
        serviceName: node.serviceName,
        operationName: node.operationName,
        depth: node.depth,
        startUs: windowStart,
        endUs: windowEnd,
        durationUs: windowEnd - windowStart,
      });
      return;
    }

    // Sort children by endUs ascending for backward sweep
    const sortedByEnd = [...children].sort((a, b) => a.endUs - b.endUs);
    let cursor = windowEnd;
    let idx = sortedByEnd.length - 1;

    while (cursor > windowStart && idx >= 0) {
      const child = sortedByEnd[idx];
      idx--;

      // Skip children completely outside [windowStart, cursor]
      if (child.endUs <= windowStart || child.startUs >= cursor) continue;

      const childEffEnd = Math.min(cursor, child.endUs);
      const childEffStart = Math.max(windowStart, child.startUs);

      // Any gap between childEffEnd and cursor is blocking self-time of `node`
      if (cursor > childEffEnd) {
        segments.push({
          spanId: node.spanId,
          serviceName: node.serviceName,
          operationName: node.operationName,
          depth: node.depth,
          startUs: childEffEnd,
          endUs: cursor,
          durationUs: cursor - childEffEnd,
        });
      }

      walkBackward(child, childEffStart, childEffEnd);
      cursor = childEffStart;
    }

    if (cursor > windowStart) {
      segments.push({
        spanId: node.spanId,
        serviceName: node.serviceName,
        operationName: node.operationName,
        depth: node.depth,
        startUs: windowStart,
        endUs: cursor,
        durationUs: cursor - windowStart,
      });
    }
  }

  walkBackward(primaryRoot, primaryRoot.startUs, primaryRoot.endUs);
  segments.sort((a, b) => a.startUs - b.startUs);

  const serviceTotals = new Map();
  let criticalTotalUs = 0;
  for (const seg of segments) {
    criticalTotalUs += seg.durationUs;
    serviceTotals.set(seg.serviceName, (serviceTotals.get(seg.serviceName) || 0) + seg.durationUs);
  }

  const denom = Math.max(1, criticalTotalUs);
  const serviceBreakdown = Array.from(serviceTotals.entries())
    .map(([serviceName, us]) => ({
      serviceName,
      durationUs: us,
      pct: Number(((us / denom) * 100).toFixed(1)),
    }))
    .sort((a, b) => b.durationUs - a.durationUs);

  return {
    criticalSpanIds: Array.from(criticalSpanSet),
    criticalSegments: segments,
    serviceBreakdown,
    totalDurationUs: Math.max(1, maxEndUs - minStartUs),
  };
}
