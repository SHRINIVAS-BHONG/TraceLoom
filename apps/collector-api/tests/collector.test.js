import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedRingBuffer } from '../src/ingestion/ringBuffer.js';
import { buildCausalTree, computeCriticalPath } from '../src/analysis/criticalPath.js';
import { packFlamegraphRows } from '../src/analysis/flamegraphPack.js';
import { computeTraceDiff } from '../src/analysis/traceDiff.js';
import { createCollectorApp } from '../src/server.js';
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

  assert.equal(packed.rows.length, 3);
  assert.equal(packed.rows[1][0].spanId, 'chk1');
  assert.equal(packed.rows[1][1].spanId, 'auth1');
});

test('Trace Diff aligns normalized keys and flags N+1 query explosions', () => {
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
});

test('End-to-End Collector API: SDK ingestion, 429 backpressure, $percentile, heatmap, and trace diff', async () => {
  process.env.USE_INMEMORY_MONGO = 'true';
  const collector = await createCollectorApp({
    assemblyWindowMs: 250,
    healthySamplePct: 100,
    ringCapacity: 40,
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

    // Wait for tail sampler quiet window (250ms) to flush to MongoDB
    await sleep(600);

    const overviewRes = await fetch(`${baseUrl}/api/metrics/overview?windowMinutes=15`);
    const overview = await overviewRes.json();
    assert.equal(overview.kpis.totalTraces, 2);
    assert.ok(overview.services.length >= 1);

    const heatmapRes = await fetch(`${baseUrl}/api/metrics/heatmap?windowMinutes=15`);
    const heatmap = await heatmapRes.json();
    assert.ok(heatmap.cells.length >= 1);

    const detailRes = await fetch(`${baseUrl}/api/traces/${traceSlow}`);
    const detail = await detailRes.json();
    assert.equal(detail.flamegraph.spanCount, 2);
    assert.equal(detail.criticalPath.serviceBreakdown[0].serviceName, 'inventory-db');

    const diffRes = await fetch(`${baseUrl}/api/traces/diff?targetId=${traceSlow}`);
    const diff = await diffRes.json();
    assert.equal(diff.baselineSummary.traceId, traceFast);
    assert.ok(diff.topCulprits.length >= 1);
  } finally {
    await sdk.shutdown();
    await collector.cleanup();
    collector.httpServer.close();
  }
});
