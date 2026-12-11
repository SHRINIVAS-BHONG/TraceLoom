/**
 * MongoDB 7+ native $percentile (t-digest) SLO aggregation per service.
 */
export async function getServiceSLOStats(db, windowMinutes = 15) {
  const since = new Date(Date.now() - windowMinutes * 60_000);

  return db
    .collection('trace_summaries')
    .aggregate([
      { $match: { startTime: { $gte: since } } },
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
export async function getOverviewKPIs(db, windowMinutes = 15, service = null) {
  const nowMs = Date.now();
  const since = new Date(nowMs - windowMinutes * 60_000);
  const match = { startTime: { $gte: since } };
  if (service && service !== 'ALL') {
    match.services = service;
  }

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
 * Canvas Latency Heatmap with auto-framed Y-axis capped at max(SLO * 1.25, maxObserved * 1.2).
 */
export async function getLatencyHeatmap(
  db,
  { windowMinutes = 15, service = null, timeBuckets = 48, latencyBuckets = 24 } = {}
) {
  const nowMs = Date.now();
  const startMs = nowMs - windowMinutes * 60_000;
  const since = new Date(startMs);
  const bucketWidthMs = Math.max(500, (nowMs - startMs) / timeBuckets);

  const match = { startTime: { $gte: since } };
  if (service && service !== 'ALL') {
    match.services = service;
  }

  const [bounds] = await db
    .collection('trace_summaries')
    .aggregate([
      { $match: match },
      { $group: { _id: null, maxDurationUs: { $max: '$durationUs' } } },
    ])
    .toArray();

  const maxObservedMs = (bounds?.maxDurationUs || 0) / 1000;
  const sloMs = 400;
  const rawCap = Math.max(sloMs * 1.25, maxObservedMs * 1.2); // >= 500ms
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

/**
 * Searches trace summaries with optional brush box bounds + computes Common Attribute
 * Outlier Breakdown for selected traces.
 */
export async function searchTraces(
  db,
  {
    service = null,
    status = 'ALL',
    minDurationUs = null,
    maxDurationUs = null,
    startMs = null,
    endMs = null,
    windowMinutes = 15,
    cursor = null,
    limit = 120,
  } = {}
) {
  const query = {};
  const since = startMs ? new Date(Number(startMs)) : new Date(Date.now() - windowMinutes * 60_000);
  query.startTime = { $gte: since };
  if (endMs) {
    query.startTime.$lte = new Date(Number(endMs));
  }
  if (service && service !== 'ALL') {
    query.services = service;
  }
  if (status === 'ERROR') {
    query.hasError = true;
  } else if (status === 'OK') {
    query.hasError = false;
  }
  if (minDurationUs !== null || maxDurationUs !== null) {
    query.durationUs = {};
    if (minDurationUs !== null) query.durationUs.$gte = Number(minDurationUs);
    if (maxDurationUs !== null) query.durationUs.$lte = Number(maxDurationUs);
  }
  if (cursor) {
    query.startUs = { $lt: Number(cursor) };
  }

  const traces = await db
    .collection('trace_summaries')
    .find(query)
    .sort({ startTime: -1 })
    .limit(Math.min(500, Number(limit)))
    .toArray();

  // Compute common attribute breakdown across matched traces (for drag-to-isolate insight)
  const attrCounts = new Map();
  for (const t of traces) {
    const attrs = t.attributes || {};
    for (const [k, v] of Object.entries(attrs)) {
      const pair = `${k} = ${v}`;
      attrCounts.set(pair, (attrCounts.get(pair) || 0) + 1);
    }
    if (t.rootService) {
      const sPair = `rootService = ${t.rootService}`;
      attrCounts.set(sPair, (attrCounts.get(sPair) || 0) + 1);
    }
  }

  const total = traces.length || 1;
  const attributeBreakdown = Array.from(attrCounts.entries())
    .map(([label, count]) => ({
      label,
      count,
      pct: Math.round((count / total) * 100),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const nextCursor = traces.length > 0 ? traces[traces.length - 1].startUs : null;

  return {
    traces,
    nextCursor,
    attributeBreakdown,
  };
}
