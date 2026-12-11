import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { Server as SocketIOServer } from 'socket.io';
import {
  connectAndInitCollections,
  disconnectDatabase,
  getMongoMode,
} from './db/initCollections.js';
import {
  getServiceSLOStats,
  getOverviewKPIs,
  getLatencyHeatmap,
  searchTraces,
} from './db/aggregations.js';
import { BoundedRingBuffer } from './ingestion/ringBuffer.js';
import { TailSampler } from './ingestion/tailSampler.js';
import { buildCausalTree, computeCriticalPath } from './analysis/criticalPath.js';
import { packFlamegraphRows } from './analysis/flamegraphPack.js';
import { computeTraceDiff } from './analysis/traceDiff.js';

const PORT = Number(process.env.PORT || 4100);
const CHAOS_CONTROL_URL = process.env.CHAOS_CONTROL_URL || 'http://localhost:5010';
const RING_BUFFER_CAPACITY = Number(process.env.RING_BUFFER_CAPACITY || 16384);

export async function createCollectorApp({
  assemblyWindowMs = Number(process.env.ASSEMBLY_WINDOW_MS || 2500),
  healthySamplePct = Number(process.env.HEALTHY_SAMPLE_PCT || 15),
  ringCapacity = RING_BUFFER_CAPACITY,
} = {}) {
  const { db } = await connectAndInitCollections();
  const ringBuffer = new BoundedRingBuffer(ringCapacity);

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '6mb' }));

  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
  });

  const telemetryNs = io.of('/telemetry');

  const tailSampler = new TailSampler({
    ringBuffer,
    db,
    assemblyWindowMs,
    healthySamplePct,
    onPersistedBatch: (traceCount, spanCount) => {
      const payload = { traceCount, spanCount, ts: Date.now() };
      io.emit('traces:persisted', payload);
      telemetryNs.emit('traces:persisted', payload);
    },
  });
  tailSampler.start();

  // Track active chaos flags locally as well
  let activeChaosState = {
    normalLoad: true,
    dbRowLock: false,
    nPlusOne: false,
    payment503: false,
    cpuStall: false,
    burstStress: false,
    rps: 24,
  };

  // Emit 1-second Collector Health + SLO Burn-Rate frames via Socket.io
  const healthInterval = setInterval(async () => {
    try {
      const rb = ringBuffer.getStats();
      const tsStats = tailSampler.getStats();
      const slo = await getServiceSLOStats(db, 5);
      const alerts = [];
      for (const s of slo) {
        if (s.p99Ms > 400) {
          alerts.push({
            service: s.service,
            type: 'P99_SLO_BREACH',
            message: `${s.service} P99=${s.p99Ms}ms (>400ms SLO)`,
            severity: 'critical',
          });
        }
        if (s.errorRate > 5) {
          alerts.push({
            service: s.service,
            type: 'ERROR_BURN_RATE',
            message: `${s.service} error rate ${s.errorRate}% (>5% threshold)`,
            severity: 'critical',
          });
        }
      }

      const frame = {
        ts: Date.now(),
        mongoMode: getMongoMode(),
        ringBuffer: rb,
        tailSampler: tsStats,
        sloAlerts: alerts,
        chaos: activeChaosState,
      };
      io.emit('collector:health', frame);
      telemetryNs.emit('collector:health', frame);
    } catch {
      // Ignore transient shutdown ticks
    }
  }, 1000);
  healthInterval.unref();

  // 1. High-throughput OTLP-like batch ingestion
  app.post('/v1/traces', (req, res) => {
    const spans = req.body?.spans;
    if (!Array.isArray(spans)) {
      return res.status(400).json({ error: 'Expected { spans: [...] } array' });
    }

    const result = ringBuffer.pushBatch(spans);
    if (!result.accepted) {
      res.setHeader('Retry-After', '1');
      return res.status(429).json({
        error: 'Collector RingBuffer saturated — shedding load',
        dropped: result.dropped,
        ringBuffer: ringBuffer.getStats(),
      });
    }

    return res.status(202).json({
      accepted: result.count,
    });
  });

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      mongoMode: getMongoMode(),
      ringBuffer: ringBuffer.getStats(),
      tailSampler: tailSampler.getStats(),
      chaos: activeChaosState,
    });
  });

  // 2. MongoDB 7 $percentile Overview & Service SLO Stats
  app.get('/api/metrics/overview', async (req, res, next) => {
    try {
      const windowMinutes = Math.max(1, Number(req.query.windowMinutes || 15));
      const service = req.query.service || 'ALL';
      const [kpis, services] = await Promise.all([
        getOverviewKPIs(db, windowMinutes, service),
        getServiceSLOStats(db, windowMinutes),
      ]);
      res.json({ kpis, services, windowMinutes });
    } catch (err) {
      next(err);
    }
  });

  // 3. 2D Log-Latency Heatmap
  app.get('/api/metrics/heatmap', async (req, res, next) => {
    try {
      const windowMinutes = Math.max(1, Number(req.query.windowMinutes || 15));
      const service = req.query.service || 'ALL';
      const heatmap = await getLatencyHeatmap(db, {
        windowMinutes,
        service,
        timeBuckets: Number(req.query.timeBuckets || 48),
        latencyBuckets: Number(req.query.latencyBuckets || 24),
      });
      res.json(heatmap);
    } catch (err) {
      next(err);
    }
  });

  // 4. Cursor-paginated Trace Search + Brush Breakdown
  app.get('/api/traces', async (req, res, next) => {
    try {
      const result = await searchTraces(db, {
        service: req.query.service || 'ALL',
        status: req.query.status || 'ALL',
        minDurationUs: req.query.minDurationUs ?? null,
        maxDurationUs: req.query.maxDurationUs ?? null,
        startMs: req.query.startMs ?? null,
        endMs: req.query.endMs ?? null,
        windowMinutes: Number(req.query.windowMinutes || 15),
        cursor: req.query.cursor || null,
        limit: Number(req.query.limit || 150),
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // 5. P50 vs P99 Trace Diff Comparator (registered BEFORE :traceId)
  app.get('/api/traces/diff', async (req, res, next) => {
    try {
      const { baselineId, targetId } = req.query;
      if (!targetId) {
        return res.status(400).json({ error: 'targetId query param is required' });
      }

      const targetSummary = await db.collection('trace_summaries').findOne({ traceId: targetId });
      if (!targetSummary) {
        return res.status(404).json({ error: `Target trace "${targetId}" not found` });
      }

      let baselineSummary = null;
      if (baselineId) {
        baselineSummary = await db.collection('trace_summaries').findOne({ traceId: baselineId });
      } else {
        // Auto-select healthy P50-band trace for same rootService + rootOperation in last hour
        const oneHourAgo = new Date(Date.now() - 60 * 60_000);
        const candidates = await db
          .collection('trace_summaries')
          .find({
            traceId: { $ne: targetId },
            rootService: targetSummary.rootService,
            rootOperation: targetSummary.rootOperation,
            hasError: false,
            startTime: { $gte: oneHourAgo },
          })
          .sort({ durationUs: 1 })
          .limit(50)
          .toArray();

        if (candidates.length > 0) {
          baselineSummary = candidates[Math.floor(candidates.length / 2)];
        }
      }

      if (!baselineSummary) {
        return res.status(404).json({
          error: 'No healthy baseline trace found yet for this operation. Let normal traffic run briefly.',
        });
      }

      const [baselineSpans, targetSpans] = await Promise.all([
        db.collection('spans').find({ traceId: baselineSummary.traceId }).sort({ startUs: 1 }).toArray(),
        db.collection('spans').find({ traceId: targetSummary.traceId }).sort({ startUs: 1 }).toArray(),
      ]);

      const diff = computeTraceDiff(baselineSpans, targetSpans);
      const targetTree = buildCausalTree(targetSpans);
      const targetCrit = computeCriticalPath(targetTree);
      const targetPacked = packFlamegraphRows(targetTree, targetCrit);

      res.json({
        baselineSummary,
        targetSummary,
        targetFlamegraph: targetPacked,
        ...diff,
      });
    } catch (err) {
      next(err);
    }
  });

  // 6. Deep Trace Flamegraph & Critical-Path Solver
  app.get('/api/traces/:traceId', async (req, res, next) => {
    try {
      const { traceId } = req.params;
      const [summary, spans] = await Promise.all([
        db.collection('trace_summaries').findOne({ traceId }),
        db.collection('spans').find({ traceId }).sort({ startUs: 1 }).toArray(),
      ]);

      if (!summary && spans.length === 0) {
        return res.status(404).json({ error: `Trace "${traceId}" not found` });
      }

      const tree = buildCausalTree(spans);
      const criticalPath = computeCriticalPath(tree);
      const flamegraph = packFlamegraphRows(tree, criticalPath);

      res.json({
        summary,
        criticalPath,
        flamegraph,
      });
    } catch (err) {
      next(err);
    }
  });

  // 7. Chaos Lab Control + Built-in Burst Stress Test
  app.get('/api/chaos/scenarios', async (req, res) => {
    try {
      const resp = await fetch(`${CHAOS_CONTROL_URL}/scenarios`, { signal: AbortSignal.timeout(1200) });
      if (resp.ok) {
        activeChaosState = await resp.json();
      }
    } catch {
      // Chaos cluster may be offline in standalone tests
    }
    res.json(activeChaosState);
  });

  app.post('/api/chaos/scenarios', async (req, res, next) => {
    try {
      const patch = req.body || {};

      // Trigger high-throughput 15,000+ spans/sec RingBuffer burst stress directly if requested
      if (patch.burstStress === true) {
        activeChaosState = { ...activeChaosState, burstStress: true };
        runInternalBurstStress(PORT, () => {
          activeChaosState = { ...activeChaosState, burstStress: false };
        });
      }

      try {
        const resp = await fetch(`${CHAOS_CONTROL_URL}/scenarios`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
          signal: AbortSignal.timeout(1500),
        });
        if (resp.ok) {
          const remote = await resp.json();
          activeChaosState = { ...remote, burstStress: activeChaosState.burstStress };
        } else {
          activeChaosState = { ...activeChaosState, ...patch };
        }
      } catch {
        activeChaosState = { ...activeChaosState, ...patch };
      }

      res.json(activeChaosState);
    } catch (err) {
      next(err);
    }
  });

  app.use((err, req, res, _next) => {
    console.error('[CollectorAPI Error]', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Internal Server Error' });
  });

  const cleanup = async () => {
    clearInterval(healthInterval);
    await tailSampler.stop();
    ringBuffer.close();
    await disconnectDatabase();
  };

  return { app, httpServer, io, ringBuffer, tailSampler, db, cleanup };
}

/**
 * Generates an intense synthetic burst (~18,000 spans/sec) for 3.5 seconds so the
 * RingBuffer visibly hits 100% and triggers HTTP 429 load-shedding in the live gauge.
 */
function runInternalBurstStress(port, onDone) {
  const startedAt = Date.now();
  const hex = (n) => Math.random().toString(16).slice(2).padEnd(n, '0').slice(0, n);
  const timer = setInterval(async () => {
    if (Date.now() - startedAt > 3500) {
      clearInterval(timer);
      onDone();
      return;
    }

    const batch = [];
    const nowUs = Math.round(performance.timeOrigin * 1000 + performance.now() * 1000);
    for (let i = 0; i < 600; i++) {
      const traceId = hex(32);
      batch.push({
        traceId,
        spanId: hex(16),
        parentSpanId: null,
        kind: 'SERVER',
        operationName: 'POST /burst-stress',
        startUs: nowUs,
        durationUs: 2500,
        statusCode: 'OK',
        meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'SERVER' },
        attributes: { 'chaos.fault': 'BURST_STRESS' },
      });
    }

    await fetch(`http://localhost:${port}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spans: batch }),
    }).catch(() => {});
  }, 30);
}

// Start server when executed directly
if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  createCollectorApp()
    .then(({ httpServer, cleanup }) => {
      httpServer.listen(PORT, () => {
        console.log(`[CollectorAPI] Listening on http://localhost:${PORT} (POST /v1/traces, Socket.io /telemetry)`);
      });

      const shutdown = async () => {
        console.log('\n[CollectorAPI] Shutting down...');
        await cleanup();
        httpServer.close(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[CollectorAPI] Fatal startup error:', err);
      process.exit(1);
    });
}
