/**
 * Unified filter builder shared identically across KPI overview, SLO stats,
 * Latency Heatmap, and Trace Table search so active filters never diverge.
 */
export function buildSummaryMatch({
  windowMinutes = 15,
  service = 'ALL',
  status = 'ALL',
  minDurationUs = null,
  maxDurationUs = null,
  startMs = null,
  endMs = null,
} = {}) {
  const since = startMs
    ? new Date(Number(startMs))
    : new Date(Date.now() - Math.max(1, Number(windowMinutes)) * 60_000);

  const match = {
    startTime: { $gte: since },
  };
  if (endMs) {
    match.startTime.$lte = new Date(Number(endMs));
  }
  if (service && service !== 'ALL') {
    match.services = service;
  }
  if (status === 'ERROR') {
    match.hasError = true;
  } else if (status === 'OK') {
    match.hasError = false;
  }
  if (minDurationUs !== null && minDurationUs !== '' || maxDurationUs !== null && maxDurationUs !== '') {
    match.durationUs = {};
    if (minDurationUs !== null && minDurationUs !== '') match.durationUs.$gte = Number(minDurationUs);
    if (maxDurationUs !== null && maxDurationUs !== '') match.durationUs.$lte = Number(maxDurationUs);
  }
  return { match, since };
}

/**
 * MongoDB 7+ native $percentile (t-digest) SLO aggregation per service.
 */
export async function getServiceSLOStats(db, filters = {}) {
  const { match } = buildSummaryMatch(filters);

  return db
    .collection('trace_summaries')
    .aggregate([
      { $match: match },
      {
        $group: {
          _id: '$rootService',
          totalRequests: { $sum: 1 },
          errorCount: { $sum: { $cond: ['$hasError', 1, 0] } },
          percentiles: {
            $percentile: {
              input: '$durationUs',
              p: [0.5, 0.95, 0.99],
              method: 'approximate',
            },
          },
        },
      },
      {
        $project: {
          service: '$_id',
          _id: 0,
          totalRequests: 1,
          errorRate: {
            $round: [{ $multiply: [{ $divide: ['$errorCount', '$totalRequests'] }, 100] }, 2],
          },
          p50Ms: { $round: [{ $divide: [{ $arrayElemAt: ['$percentiles', 0] }, 1000] }, 2] },
          p95Ms: { $round: [{ $divide: [{ $arrayElemAt: ['$percentiles', 1] }, 1000] }, 2] },
          p99Ms: { $round: [{ $divide: [{ $arrayElemAt: ['$percentiles', 2] }, 1000] }, 2] },
        },
      },
      { $sort: { p99Ms: -1 } },
    ])
    .toArray();
}

/**
 * Global overview KPIs + 15-bucket time-series sparkline using $percentile.
 */
export async function getOverviewKPIs(db, filters = {}) {
  const windowMinutes = Math.max(1, Number(filters.windowMinutes || 15));
  const { match, since } = buildSummaryMatch(filters);

  const [summary] = await db
    .collection('trace_summaries')
    .aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          totalTraces: { $sum: 1 },
          errorCount: { $sum: { $cond: ['$hasError', 1, 0] } },
          percentiles: {
            $percentile: {
              input: '$durationUs',
              p: [0.5, 0.95, 0.99],
              method: 'approximate',
            },
          },
        },
      },
    ])
    .toArray();

  const bucketCount = 15;
  const bucketSizeMs = Math.max(1000, Math.floor((windowMinutes * 60_000) / bucketCount));

  const sparklineRaw = await db
    .collection('trace_summaries')
    .aggregate([
      { $match: match },
      {
        $project: {
          hasError: 1,
          durationUs: 1,
          bucketIdx: {
            $min: [
              bucketCount - 1,
              {
                $max: [
                  0,
                  {
                    $floor: {
                      $divide: [{ $subtract: [{ $toLong: '$startTime' }, since.getTime()] }, bucketSizeMs],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      {
        $group: {
          _id: '$bucketIdx',
          count: { $sum: 1 },
          errors: { $sum: { $cond: ['$hasError', 1, 0] } },
          percentiles: {
            $percentile: {
              input: '$durationUs',
              p: [0.95, 0.99],
              method: 'approximate',
            },
          },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray();

  const sparkMap = new Map(sparklineRaw.map((b) => [b._id, b]));
  const sparkline = [];
  for (let i = 0; i < bucketCount; i++) {
    const b = sparkMap.get(i);
    const count = b?.count || 0;
    const errors = b?.errors || 0;
    sparkline.push({
      bucket: i,
      rps: Number((count / (bucketSizeMs / 1000)).toFixed(2)),
      errorRate: count > 0 ? Number(((errors / count) * 100).toFixed(1)) : 0,
      p95Ms: b ? Number(((b.percentiles[0] || 0) / 1000).toFixed(1)) : 0,
      p99Ms: b ? Number(((b.percentiles[1] || 0) / 1000).toFixed(1)) : 0,
    });
  }

  const totalTraces = summary?.totalTraces || 0;
  const errorCount = summary?.errorCount || 0;
  const p50Ms = summary ? Number(((summary.percentiles[0] || 0) / 1000).toFixed(2)) : 0;
  const p95Ms = summary ? Number(((summary.percentiles[1] || 0) / 1000).toFixed(2)) : 0;
  const p99Ms = summary ? Number(((summary.percentiles[2] || 0) / 1000).toFixed(2)) : 0;
  const rps = Number((totalTraces / (windowMinutes * 60)).toFixed(2));
  const errorRate = totalTraces > 0 ? Number(((errorCount / totalTraces) * 100).toFixed(2)) : 0;

  return {
    totalTraces,
    errorCount,
    rps,
    errorRate,
    p50Ms,
    p95Ms,
    p99Ms,
    sparkline,
  };
}

/**
 * Aggregates (timeBucket, latencyBucket) density counts for the brush-selectable
 * Canvas Latency Heatmap using the exact same filter predicate as KPIs & Trace Table.
 */
export async function getLatencyHeatmap(
  db,
  {
    windowMinutes = 15,
    service = 'ALL',
    status = 'ALL',
    minDurationUs = null,
    maxDurationUs = null,
    timeBuckets = 48,
    latencyBuckets = 24,
  } = {}
) {
  const nowMs = Date.now();
  const startMs = nowMs - Math.max(1, Number(windowMinutes)) * 60_000;
  const bucketWidthMs = Math.max(500, (nowMs - startMs) / timeBuckets);

  const { match } = buildSummaryMatch({
    windowMinutes,
    service,
    status,
    minDurationUs,
    maxDurationUs,
  });

  const [bounds] = await db
    .collection('trace_summaries')
    .aggregate([
      { $match: match },
      { $group: { _id: null, maxDurationUs: { $max: '$durationUs' } } },
    ])
    .toArray();

  const maxObservedMs = (bounds?.maxDurationUs || 0) / 1000;
  const sloMs = 400;
  const rawCap = Math.max(sloMs * 1.25, maxObservedMs * 1.2);
  const maxMs = Math.min(5000, Math.ceil(rawCap / 100) * 100);
  const minMs = 0;

  const cells = await db
    .collection('trace_summaries')
    .aggregate([
      { $match: match },
      {
        $project: {
          hasError: 1,
          durationMs: { $divide: ['$durationUs', 1000] },
          timeBucket: {
            $min: [
              timeBuckets - 1,
              {
                $max: [
                  0,
                  {
                    $floor: {
                      $divide: [{ $subtract: [{ $toLong: '$startTime' }, startMs] }, bucketWidthMs],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      {
        $project: {
          hasError: 1,
          timeBucket: 1,
          latencyBucket: {
            $min: [
              latencyBuckets - 1,
              {
                $max: [
                  0,
                  {
                    $floor: {
                      $multiply: [
                        { $divide: ['$durationMs', maxMs] },
                        latencyBuckets,
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      {
        $group: {
          _id: { t: '$timeBucket', y: '$latencyBucket' },
          count: { $sum: 1 },
          errorCount: { $sum: { $cond: ['$hasError', 1, 0] } },
        },
      },
      {
        $project: {
          _id: 0,
          t: '$_id.t',
          y: '$_id.y',
          count: 1,
          errorCount: 1,
        },
      },
    ])
    .toArray();

  const maxCount = cells.reduce((m, c) => Math.max(m, c.count), 1);

  return {
    startMs,
    endMs: nowMs,
    minMs,
    maxMs,
    sloMs,
    timeBuckets,
    latencyBuckets,
    maxCount,
    cells,
  };
}

function extractCandidateDimensions(t) {
  const dims = [];
  const attrs = t.attributes || {};
  for (const [k, v] of Object.entries(attrs)) {
    dims.push(`${k} = ${v}`);
  }
  if (t.rootService) dims.push(`rootService = ${t.rootService}`);
  if (t.rootOperation) dims.push(`rootOperation = ${t.rootOperation}`);
  if (t.httpStatus && t.httpStatus >= 400) dims.push(`http.status = ${t.httpStatus}`);
  return dims;
}

/**
 * Searches trace summaries with shared match filter + cursor pagination +
 * statistical BubbleUp attribute lift breakdown (selectedPct - baselinePct >= 15).
 */
export async function searchTraces(
  db,
  {
    service = 'ALL',
    status = 'ALL',
    minDurationUs = null,
    maxDurationUs = null,
    startMs = null,
    endMs = null,
    windowMinutes = 15,
    cursor = null,
    limit = 150,
  } = {}
) {
  const { match } = buildSummaryMatch({
    windowMinutes,
    service,
    status,
    minDurationUs,
    maxDurationUs,
    startMs,
    endMs,
  });

  if (cursor) {
    match.startUs = { $lt: Number(cursor) };
  }

  const traces = await db
    .collection('trace_summaries')
    .find(match)
    .sort({ startTime: -1 })
    .limit(Math.min(500, Number(limit)))
    .toArray();

  // Compute statistical BubbleUp lift only when a brush/duration subset is isolated
  let attributeBreakdown = [];
  const isBrushed = Boolean(startMs || endMs || minDurationUs !== null || maxDurationUs !== null);

  if (isBrushed && traces.length > 0) {
    const { match: windowMatch } = buildSummaryMatch({ windowMinutes, service, status });
    const baselineSample = await db
      .collection('trace_summaries')
      .find(windowMatch, { projection: { attributes: 1, rootService: 1, rootOperation: 1, httpStatus: 1 } })
      .sort({ startTime: -1 })
      .limit(600)
      .toArray();

    const selCounts = new Map();
    for (const t of traces) {
      for (const dim of extractCandidateDimensions(t)) {
        selCounts.set(dim, (selCounts.get(dim) || 0) + 1);
      }
    }

    const baseCounts = new Map();
    for (const b of baselineSample) {
      for (const dim of extractCandidateDimensions(b)) {
        baseCounts.set(dim, (baseCounts.get(dim) || 0) + 1);
      }
    }

    const selTotal = Math.max(1, traces.length);
    const baseTotal = Math.max(1, baselineSample.length);

    attributeBreakdown = Array.from(selCounts.entries())
      .map(([label, count]) => {
        const selectedPct = Number(((count / selTotal) * 100).toFixed(1));
        const baselinePct = Number((((baseCounts.get(label) || 0) / baseTotal) * 100).toFixed(1));
        const lift = Number((selectedPct - baselinePct).toFixed(1));
        return { label, count, selectedPct, baselinePct, lift };
      })
      .filter((item) => item.lift >= 15)
      .sort((a, b) => b.lift - a.lift)
      .slice(0, 5);
  }

  const nextCursor = traces.length > 0 ? traces[traces.length - 1].startUs : null;

  return {
    traces,
    nextCursor,
    attributeBreakdown,
  };
}

/**
 * Queries correlated structured logs (`span_logs`) for the Error Logs view.
 */
export async function searchSpanLogs(
  db,
  { level = 'ERROR', service = 'ALL', windowMinutes = 60, limit = 150 } = {}
) {
  const since = new Date(Date.now() - Math.max(1, Number(windowMinutes)) * 60_000);
  const query = { timestamp: { $gte: since } };
  if (level && level !== 'ALL') {
    query.level = level.toUpperCase();
  }
  if (service && service !== 'ALL') {
    query.serviceName = service;
  }

  return db
    .collection('span_logs')
    .find(query)
    .sort({ timestamp: -1 })
    .limit(Math.min(300, Number(limit)))
    .toArray();
}
