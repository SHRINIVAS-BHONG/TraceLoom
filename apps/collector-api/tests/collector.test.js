import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedRingBuffer } from '../src/ingestion/ringBuffer.js';
import { buildCausalTree, computeCriticalPath } from '../src/analysis/criticalPath.js';
import { packFlamegraphRows } from '../src/analysis/flamegraphPack.js';
import { computeTraceDiff } from '../src/analysis/traceDiff.js';
import { createCollectorApp } from '../src/server.js';
import { seedRecentHistory } from '../src/db/seedRecentHistory.js';
import { TraceLoomSDK } from '../../../packages/sdk/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('BoundedRingBuffer enforces O(1) capacity and sheds excess batches', () => {
  const rb = new BoundedRingBuffer(10);
  try {
    const r1 = rb.pushBatch([1, 2, 3, 4, 5, 6]);
    assert.equal(r1.accepted, true);
    assert.equal(rb.size, 6);

    const r2 = rb.pushBatch([7, 8, 9, 10, 11, 12]);
    assert.equal(r2.accepted, false);
    assert.equal(rb.droppedTotal, 6);
    assert.equal(rb.size, 6);

    const drained = rb.drain(4);
    assert.deepEqual(drained, [1, 2, 3, 4]);
    assert.equal(rb.size, 2);

    const r3 = rb.pushBatch([7, 8, 9, 10, 11, 12]);
    assert.equal(r3.accepted, true);
    assert.equal(rb.size, 8);
  } finally {
    rb.close();
  }
});

test('Critical-Path solver isolates blocking chain and excludes fast concurrent siblings', () => {
  const base = 1_700_000_000_000_000;
  const spans = [
    // Out-of-order spans!
    {
      traceId: 't1',
      spanId: 'db1',
      parentSpanId: 'chk1',
      meta: { serviceName: 'inventory-db', kind: 'CLIENT' },
      operationName: 'POSTGRES LOCK_INVENTORY',
      startUs: base + 30_000,
      durationUs: 380_000,
      statusCode: 'OK',
    },
    {
      traceId: 't1',
      spanId: 'auth1',
      parentSpanId: 'gw1',
      meta: { serviceName: 'auth-service', kind: 'CLIENT' },
      operationName: 'POST /verify',
      // Runs concurrently inside chk1's [5_000..414_000] window
      startUs: base + 6_000,
      durationUs: 15_000,
      statusCode: 'OK',
    },
    {
      traceId: 't1',
      spanId: 'gw1',
      parentSpanId: null,
      meta: { serviceName: 'api-gateway', kind: 'SERVER' },
      operationName: 'GET /checkout',
      startUs: base,
      durationUs: 420_000,
      statusCode: 'OK',
    },
    {
      traceId: 't1',
      spanId: 'chk1',
      parentSpanId: 'gw1',
      meta: { serviceName: 'checkout-service', kind: 'CLIENT' },
      operationName: 'POST /process',
      startUs: base + 5_000,
      durationUs: 409_000,
      statusCode: 'OK',
    },
  ];

  const tree = buildCausalTree(spans);
  const cp = computeCriticalPath(tree);
  const packed = packFlamegraphRows(tree, cp);

  assert.ok(cp.criticalSpanIds.includes('gw1'));
  assert.ok(cp.criticalSpanIds.includes('chk1'));
  assert.ok(cp.criticalSpanIds.includes('db1'));
  assert.equal(cp.criticalSpanIds.includes('auth1'), false);

  assert.equal(cp.serviceBreakdown[0].serviceName, 'inventory-db');
  assert.ok(cp.serviceBreakdown[0].pct > 85);

  // Concurrent sibling auth1 must NOT collide with chk1's subtree in the same lane
  assert.equal(packed.rows.length, 4);
  assert.equal(packed.rows[0][0].spanId, 'gw1');
  assert.equal(packed.rows[1][0].spanId, 'chk1');
  assert.equal(packed.rows[2][0].spanId, 'db1');
  assert.equal(packed.rows[3][0].spanId, 'auth1');
  for (const row of packed.rows) {
    for (let i = 1; i < row.length; i++) {
      assert.ok(row[i].startUs >= row[i - 1].endUs, 'Spans in the same visual lane must never overlap');
    }
  }
});

test('Trace Diff aligns normalized keys, ranks leaf self-time bottlenecks, and flags N+1 explosions', () => {
  const base = 1_700_000_000_000_000;
  const baseline = [
    {
      spanId: 'b0',
      parentSpanId: null,
      meta: { serviceName: 'api-gateway' },
      operationName: 'GET /catalog',
      startUs: base,
      durationUs: 20_000,
    },
    {
      spanId: 'b1',
      parentSpanId: 'b0',
      meta: { serviceName: 'catalog-service' },
      operationName: 'SELECT product_prices WHERE id = ?',
      startUs: base + 2000,
      durationUs: 8_000,
    },
  ];

  const target = [
    {
      spanId: 't0',
      parentSpanId: null,
      meta: { serviceName: 'api-gateway' },
      operationName: 'GET /catalog',
      startUs: base,
      durationUs: 260_000,
    },
  ];
  for (let i = 0; i < 35; i++) {
    target.push({
      spanId: `tq-${i}`,
      parentSpanId: 't0',
      meta: { serviceName: 'catalog-service' },
      operationName: 'SELECT product_prices WHERE id = ?',
      startUs: base + 5000 + i * 7000,
      durationUs: 6_500,
    });
  }

  const diff = computeTraceDiff(baseline, target);
  const nPlusOneRow = diff.diffs.find(
    (d) => d.operationName === 'SELECT product_prices WHERE id = ?'
  );
  assert.equal(nPlusOneRow.classification, 'NEW_N_PLUS_1');
  assert.equal(nPlusOneRow.callMultiplier, 35);
  assert.equal(diff.callCountRegressions[0].targetCount, 35);

  // Self-Time Diff ranking: leaf DB slowdown must rank #1 over parent wrapper
  const baseLock = [
    { spanId: 'p0', parentSpanId: null, meta: { serviceName: 'api-gateway' }, operationName: 'GET /checkout', startUs: base, durationUs: 30_000 },
    { spanId: 'p1', parentSpanId: 'p0', meta: { serviceName: 'inventory-db' }, operationName: 'POSTGRES UPDATE', startUs: base + 5_000, durationUs: 10_000 },
  ];
  const targetLock = [
    { spanId: 'q0', parentSpanId: null, meta: { serviceName: 'api-gateway' }, operationName: 'GET /checkout', startUs: base, durationUs: 430_000 },
    { spanId: 'q1', parentSpanId: 'q0', meta: { serviceName: 'inventory-db' }, operationName: 'POSTGRES UPDATE', startUs: base + 5_000, durationUs: 410_000 },
  ];
  const lockDiff = computeTraceDiff(baseLock, targetLock);
  assert.equal(lockDiff.durationRegressions[0].operationName, 'POSTGRES UPDATE');
  assert.equal(lockDiff.durationRegressions[0].deltaSelfUs, 400_000);
});

test('End-to-End Collector API: SDK ingestion, logs, 429 backpressure, filter parity, and 5m backfill', async () => {
  process.env.USE_INMEMORY_MONGO = 'true';
  const collector = await createCollectorApp({
    assemblyWindowMs: 250,
    healthySamplePct: 100,
    ringCapacity: 40,
    skipSeed: true,
  });

  await new Promise((resolve) => collector.httpServer.listen(0, resolve));
  const { port } = collector.httpServer.address();
  const baseUrl = `http://localhost:${port}`;

  const sdk = new TraceLoomSDK({
    serviceName: 'api-gateway',
    collectorUrl: baseUrl,
    flushIntervalMs: 100,
  });

  try {
    // 1. Ingest a healthy trace and a slow error trace via SDK shape
    const nowUs = Math.round(performance.timeOrigin * 1000 + performance.now() * 1000);
    const traceFast = 'a'.repeat(32);
    const traceSlow = 'b'.repeat(32);

    const resFast = await fetch(`${baseUrl}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spans: [
          {
            traceId: traceFast,
            spanId: '1'.repeat(16),
            parentSpanId: null,
            kind: 'SERVER',
            operationName: 'GET /checkout',
            startUs: nowUs,
            durationUs: 25_000,
            statusCode: 'OK',
            meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'SERVER' },
          },
        ],
      }),
    });
    assert.equal(resFast.status, 202);

    const resSlow = await fetch(`${baseUrl}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spans: [
          {
            traceId: traceSlow,
            spanId: '2'.repeat(16),
            parentSpanId: null,
            kind: 'SERVER',
            operationName: 'GET /checkout',
            startUs: nowUs + 1000,
            durationUs: 480_000,
            statusCode: 'ERROR',
            meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'SERVER' },
          },
          {
            traceId: traceSlow,
            spanId: '3'.repeat(16),
            parentSpanId: '2'.repeat(16),
            kind: 'CLIENT',
            operationName: 'POSTGRES LOCK_INVENTORY',
            startUs: nowUs + 20_000,
            durationUs: 450_000,
            statusCode: 'ERROR',
            meta: { serviceName: 'inventory-db', environment: 'prod', kind: 'CLIENT' },
            attributes: { 'db.operation': 'LOCK_INVENTORY' },
          },
        ],
      }),
    });
    assert.equal(resSlow.status, 202);

    // 2. Verify HTTP 429 shedding when batch exceeds ringCapacity (40)
    const oversized = Array.from({ length: 50 }, (_, idx) => ({
      traceId: 'c'.repeat(30) + String(idx).padStart(2, '0'),
      spanId: '4'.repeat(14) + String(idx).padStart(2, '0'),
      operationName: 'GET /overload',
      startUs: nowUs,
      durationUs: 1000,
      meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'SERVER' },
    }));
    const res429 = await fetch(`${baseUrl}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spans: oversized }),
    });
    assert.equal(res429.status, 429);
    assert.equal(res429.headers.get('retry-after'), '1');

    // 3. Ingest correlated structured error log via /v1/logs
    const logRes = await fetch(`${baseUrl}/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        logs: [
          {
            traceId: traceSlow,
            spanId: '3'.repeat(16),
            serviceName: 'inventory-db',
            level: 'ERROR',
            message: 'pq: deadlock detected while updating inventory_reservations',
            errorCode: '40P01',
            stack: 'DatabaseError: deadlock detected\n    at reserveStock (stockRepo.js:49)',
          },
        ],
      }),
    });
    assert.equal(logRes.status, 202);

    // Wait for tail sampler quiet window (250ms) to flush to MongoDB
    await sleep(600);

    const overviewRes = await fetch(`${baseUrl}/api/metrics/overview?windowMinutes=15`);
    const overview = await overviewRes.json();
    assert.equal(overview.kpis.totalTraces, 2);
    assert.ok(overview.services.length >= 1);

    // Filter parity: status=ERROR must filter overview, heatmap, and trace table identically
    const errOverview = await (await fetch(`${baseUrl}/api/metrics/overview?windowMinutes=15&status=ERROR`)).json();
    assert.equal(errOverview.kpis.totalTraces, 1);
    const errHeatmap = await (await fetch(`${baseUrl}/api/metrics/heatmap?windowMinutes=15&status=ERROR`)).json();
    assert.equal(errHeatmap.cells.length, 1);
    assert.equal(errHeatmap.cells[0].errorCount, 1);

    const logsRes = await (await fetch(`${baseUrl}/api/logs?level=ERROR`)).json();
    assert.equal(logsRes.logs.length, 1);
    assert.equal(logsRes.logs[0].errorCode, '40P01');

    const detailRes = await fetch(`${baseUrl}/api/traces/${traceSlow}`);
    const detail = await detailRes.json();
    assert.equal(detail.flamegraph.spanCount, 2);
    assert.equal(detail.criticalPath.serviceBreakdown[0].serviceName, 'inventory-db');
    assert.equal(detail.logsBySpanId['3'.repeat(16)].length, 1);
    const dbPacked = detail.flamegraph.rows.flat().find((s) => s.spanId === '3'.repeat(16));
    assert.equal(dbPacked.hasErrorLog, true);

    // Verify BubbleUp lift filters out 0-lift dimensions like rootService=api-gateway
    const isolatedRes = await (
      await fetch(`${baseUrl}/api/traces?windowMinutes=15&minDurationUs=400000`)
    ).json();
    assert.equal(isolatedRes.traces.length, 1);
    assert.ok(
      isolatedRes.attributeBreakdown.some((a) => a.label === 'db.operation = LOCK_INVENTORY' && a.lift === 50),
      'Expected high-lift attribute db.operation = LOCK_INVENTORY'
    );
    assert.equal(
      isolatedRes.attributeBreakdown.some((a) => a.label === 'rootService = api-gateway'),
      false,
      'Zero-lift rootService = api-gateway must be filtered out'
    );

    const diffRes = await fetch(`${baseUrl}/api/traces/diff?targetId=${traceSlow}`);
    const diff = await diffRes.json();
    assert.equal(diff.baselineSummary.traceId, traceFast);
    assert.ok(diff.topCulprits.length >= 1);

    // 4. Verify 15-minute startup backfill populates realistic history across the full default window
    await collector.db.collection('trace_summaries').deleteMany({});
    await collector.db.collection('spans').deleteMany({});
    await collector.db.collection('span_logs').deleteMany({});
    const seeded = await seedRecentHistory(collector.db, 15);
    assert.equal(seeded.seeded, 450);
    const backfillOverview = await (await fetch(`${baseUrl}/api/metrics/overview?windowMinutes=15`)).json();
    assert.equal(backfillOverview.kpis.totalTraces, 450);
    assert.ok(backfillOverview.kpis.errorCount > 0);
  } finally {
    await sdk.shutdown();
    await collector.cleanup();
    collector.httpServer.close();
  }
});
