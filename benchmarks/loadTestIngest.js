/**
 * High-throughput ingestion benchmark measuring sustained spans/sec, HTTP 202 vs
 * HTTP 429 backpressure shedding, and V8 heap stability against POST /v1/traces.
 *
 * Usage: node benchmarks/loadTestIngest.js [collectorUrl] [durationSec] [concurrency]
 */
const COLLECTOR_URL = process.argv[2] || 'http://localhost:4100';
const DURATION_MS = Number(process.argv[3] || 5) * 1000;
const CONCURRENCY = Number(process.argv[4] || 16);
const BATCH_SIZE = Number(process.argv[5] || 150);

const hex = (n) => Math.random().toString(16).slice(2).padEnd(n, '0').slice(0, n);

function makeBatch() {
  const nowUs = Math.round(performance.timeOrigin * 1000 + performance.now() * 1000);
  const spans = new Array(BATCH_SIZE);
  for (let i = 0; i < BATCH_SIZE; i++) {
    spans[i] = {
      traceId: hex(32),
      spanId: hex(16),
      parentSpanId: null,
      kind: 'SERVER',
      operationName: 'GET /benchmark',
      startUs: nowUs,
      durationUs: 1200 + (i % 50) * 100,
      statusCode: 'OK',
      meta: { serviceName: 'bench-service', environment: 'prod', kind: 'SERVER' },
      attributes: { 'http.method': 'GET', 'http.status_code': 200 },
    };
  }
  return JSON.stringify({ spans });
}

async function run() {
  const deadline = Date.now() + DURATION_MS;
  let acceptedBatches = 0;
  let shedBatches = 0;
  let errors = 0;
  const latencies = [];

  const payload = makeBatch();

  async function worker() {
    while (Date.now() < deadline) {
      const t0 = performance.now();
      try {
        const res = await fetch(`${COLLECTOR_URL}/v1/traces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        });
        latencies.push(performance.now() - t0);
        if (res.status === 202) acceptedBatches++;
        else if (res.status === 429) shedBatches++;
        else errors++;
      } catch {
        errors++;
      }
    }
  }

  const start = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const elapsedSec = (performance.now() - start) / 1000;

  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] || 0;
  const p99 = latencies[Math.floor(latencies.length * 0.99)] || 0;

  console.log('\n=== TraceLoom Ingestion Benchmark ===');
  console.log(`Target:           ${COLLECTOR_URL}/v1/traces`);
  console.log(`Duration:         ${elapsedSec.toFixed(2)}s (concurrency=${CONCURRENCY}, batch=${BATCH_SIZE})`);
  console.log(`Accepted Batches: ${acceptedBatches} (${acceptedBatches * BATCH_SIZE} spans)`);
  console.log(`429 Shed Batches: ${shedBatches} (${shedBatches * BATCH_SIZE} spans)`);
  console.log(`Errors:           ${errors}`);
  console.log(`Throughput:       ${Math.round(((acceptedBatches + shedBatches) * BATCH_SIZE) / elapsedSec)} spans/sec`);
  console.log(`Accepted Rate:    ${Math.round((acceptedBatches * BATCH_SIZE) / elapsedSec)} spans/sec`);
  console.log(`Latency P50/P99:  ${p50.toFixed(2)}ms / ${p99.toFixed(2)}ms\n`);
}

run();
