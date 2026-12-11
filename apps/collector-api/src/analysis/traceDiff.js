import { buildCausalTree } from './criticalPath.js';

function groupByNormalizedKey(rawSpans) {
  const tree = buildCausalTree(rawSpans);
  const groups = new Map();

  for (const node of tree.byId.values()) {
    const key = `${node.serviceName}::${node.operationName}::${node.depth}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        serviceName: node.serviceName,
        operationName: node.operationName,
        depth: node.depth,
        count: 0,
        totalDurationUs: 0,
        avgDurationUs: 0,
        errorCount: 0,
      };
      groups.set(key, g);
    }
    g.count += 1;
    g.totalDurationUs += node.durationUs;
    if (node.statusCode === 'ERROR') g.errorCount += 1;
  }

  for (const g of groups.values()) {
    g.avgDurationUs = Math.round(g.totalDurationUs / Math.max(1, g.count));
  }
  return groups;
}

/**
 * Aligns matching (serviceName, operationName, depth) span groups between a
 * baseline P50 trace and a slow P99 target trace, classifying duration regressions
 * and N+1 call-count explosions.
 */
export function computeTraceDiff(baselineSpans = [], targetSpans = []) {
  const baseGroups = groupByNormalizedKey(baselineSpans);
  const targetGroups = groupByNormalizedKey(targetSpans);
  const allKeys = new Set([...baseGroups.keys(), ...targetGroups.keys()]);

  const diffs = [];
  for (const key of allKeys) {
    const base = baseGroups.get(key) || {
      key,
      serviceName: targetGroups.get(key).serviceName,
      operationName: targetGroups.get(key).operationName,
      depth: targetGroups.get(key).depth,
      count: 0,
      totalDurationUs: 0,
      avgDurationUs: 0,
      errorCount: 0,
    };
    const target = targetGroups.get(key) || {
      key,
      serviceName: base.serviceName,
      operationName: base.operationName,
      depth: base.depth,
      count: 0,
      totalDurationUs: 0,
      avgDurationUs: 0,
      errorCount: 0,
    };

    const deltaTotalUs = target.totalDurationUs - base.totalDurationUs;
    const deltaAvgUs = target.avgDurationUs - base.avgDurationUs;
    const countDelta = target.count - base.count;
    const callMultiplier = base.count > 0 ? Number((target.count / base.count).toFixed(1)) : target.count;
    const deltaPct =
      base.totalDurationUs > 0
        ? Number(((deltaTotalUs / base.totalDurationUs) * 100).toFixed(1))
        : target.totalDurationUs > 0
        ? 100
        : 0;

    let classification = 'UNCHANGED';
    if (target.count >= 5 && (base.count === 0 || target.count >= base.count * 3)) {
      classification = 'NEW_N_PLUS_1';
    } else if (deltaTotalUs > 5000 && deltaPct >= 20) {
      classification = 'REGRESSED';
    } else if (deltaTotalUs < -5000 && deltaPct <= -20) {
      classification = 'IMPROVED';
    }

    diffs.push({
      key,
      serviceName: target.serviceName,
      operationName: target.operationName,
      depth: target.depth,
      baselineCount: base.count,
      targetCount: target.count,
      countDelta,
      callMultiplier,
      baselineTotalUs: base.totalDurationUs,
      targetTotalUs: target.totalDurationUs,
      baselineAvgUs: base.avgDurationUs,
      targetAvgUs: target.avgDurationUs,
      deltaTotalUs,
      deltaAvgUs,
      deltaPct,
      classification,
      errorDelta: target.errorCount - base.errorCount,
    });
  }

  diffs.sort((a, b) => Math.abs(b.deltaTotalUs) - Math.abs(a.deltaTotalUs));

  const durationRegressions = diffs
    .filter((d) => d.deltaTotalUs > 0 && d.classification !== 'NEW_N_PLUS_1')
    .sort((a, b) => b.deltaTotalUs - a.deltaTotalUs)
    .slice(0, 3);

  const callCountRegressions = diffs
    .filter((d) => d.countDelta > 0)
    .sort((a, b) => b.countDelta - a.countDelta)
    .slice(0, 3);

  const topCulprits = [...diffs]
    .filter((d) => d.deltaTotalUs > 0)
    .sort((a, b) => b.deltaTotalUs - a.deltaTotalUs)
    .slice(0, 3);

  // Per-key lookup map for coloring the diverging heatmap Flamegraph
  const diffByKey = {};
  for (const d of diffs) {
    diffByKey[d.key] = d;
  }

  return {
    diffs,
    diffByKey,
    topCulprits,
    durationRegressions,
    callCountRegressions,
  };
}
