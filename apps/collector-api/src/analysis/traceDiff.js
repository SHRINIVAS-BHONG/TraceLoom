import { buildCausalTree } from './criticalPath.js';
import { computeChildrenUnionUs } from './flamegraphPack.js';

function groupByNormalizedKey(rawSpans) {
  const tree = buildCausalTree(rawSpans);
  const groups = new Map();

  for (const node of tree.byId.values()) {
    const key = `${node.serviceName}::${node.operationName}::${node.depth}`;
    const childWaitUs = computeChildrenUnionUs(node.children, node.startUs, node.endUs);
    const selfTimeUs = Math.max(0, node.durationUs - childWaitUs);

    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        serviceName: node.serviceName,
        operationName: node.operationName,
        depth: node.depth,
        count: 0,
        totalDurationUs: 0,
        totalSelfTimeUs: 0,
        avgDurationUs: 0,
        avgSelfTimeUs: 0,
        errorCount: 0,
      };
      groups.set(key, g);
    }
    g.count += 1;
    g.totalDurationUs += node.durationUs;
    g.totalSelfTimeUs += selfTimeUs;
    if (node.statusCode === 'ERROR') g.errorCount += 1;
  }

  for (const g of groups.values()) {
    g.avgDurationUs = Math.round(g.totalDurationUs / Math.max(1, g.count));
    g.avgSelfTimeUs = Math.round(g.totalSelfTimeUs / Math.max(1, g.count));
  }
  return groups;
}

/**
 * Aligns matching (serviceName, operationName, depth) span groups between a
 * baseline P50 trace and a slow P99 target trace, computing both Total-Time and
 * Self-Time deltas so leaf DB/RPC bottlenecks rank #1 instead of parent wrappers.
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
      totalSelfTimeUs: 0,
      avgDurationUs: 0,
      avgSelfTimeUs: 0,
      errorCount: 0,
    };
    const target = targetGroups.get(key) || {
      key,
      serviceName: base.serviceName,
      operationName: base.operationName,
      depth: base.depth,
      count: 0,
      totalDurationUs: 0,
      totalSelfTimeUs: 0,
      avgDurationUs: 0,
      avgSelfTimeUs: 0,
      errorCount: 0,
    };

    const deltaTotalUs = target.totalDurationUs - base.totalDurationUs;
    const deltaSelfUs = target.totalSelfTimeUs - base.totalSelfTimeUs;
    const deltaAvgUs = target.avgDurationUs - base.avgDurationUs;
    const countDelta = target.count - base.count;
    const callMultiplier =
      base.count > 0 ? Number((target.count / base.count).toFixed(1)) : target.count;
    const deltaPct =
      base.totalDurationUs > 0
        ? Number(((deltaTotalUs / base.totalDurationUs) * 100).toFixed(1))
        : target.totalDurationUs > 0
        ? 100
        : 0;

    let classification = 'UNCHANGED';
    if (target.count >= 5 && (base.count === 0 || target.count >= base.count * 3)) {
      classification = 'NEW_N_PLUS_1';
    } else if (base.count === 0 && target.count > 0) {
      classification = 'NEW';
    } else if (deltaSelfUs > 3000 || (deltaTotalUs > 5000 && deltaPct >= 20)) {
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
      baselineSelfUs: base.totalSelfTimeUs,
      targetSelfUs: target.totalSelfTimeUs,
      baselineAvgUs: base.avgDurationUs,
      targetAvgUs: target.avgDurationUs,
      deltaTotalUs,
      deltaSelfUs,
      deltaAvgUs,
      deltaPct,
      classification,
      errorDelta: target.errorCount - base.errorCount,
    });
  }

  // Rank primarily by Self-Time regression magnitude so true leaf bottlenecks surface first
  diffs.sort((a, b) => Math.abs(b.deltaSelfUs) - Math.abs(a.deltaSelfUs));

  const durationRegressions = diffs
    .filter((d) => d.deltaSelfUs > 0 && d.classification !== 'NEW_N_PLUS_1')
    .sort((a, b) => b.deltaSelfUs - a.deltaSelfUs)
    .slice(0, 3);

  const callCountRegressions = diffs
    .filter((d) => d.countDelta > 0)
    .sort((a, b) => b.countDelta - a.countDelta)
    .slice(0, 3);

  const topCulprits = [...diffs]
    .filter((d) => d.deltaSelfUs > 0 || d.deltaTotalUs > 0)
    .sort((a, b) => b.deltaSelfUs - a.deltaSelfUs)
    .slice(0, 3);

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
