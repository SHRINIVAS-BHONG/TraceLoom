# TraceLoom

Distributed APM, microsecond Latency Profiler, and OpenTelemetry-compatible Observability Console built on the MERN stack.

## Architecture

| Layer | Technology | Core Mechanism |
| --- | --- | --- |
| **Instrumentation SDK** (`@traceloom/sdk`) | Node.js `AsyncLocalStorage`, W3C `traceparent` | Zero-dependency Express middleware + `withSpan()` helper + non-blocking batch flusher |
| **Ingestion Gateway** (`collector-api`) | Express (`POST /v1/traces`) + `BoundedRingBuffer` | Preallocated O(1) circular buffer; sheds excess load with HTTP `429` + `Retry-After` |
| **Tail-Sampling Engine** (`collector-api`) | Background drainer + 2.5s trace assembly window | Retains 100% of error traces & slow outliers (`>400ms`), samples 10% of healthy traffic deterministically |
| **Analytical Storage** | MongoDB 7+ Time-Series (`spans`) + `trace_summaries` | Low-cardinality `{ serviceName, environment, kind }` bucketing, 7-day TTL, native `$percentile` (t-digest) |
| **Observability Console** (`web-console`) | React, Zustand, `@tanstack/react-virtual`, HTML5 Canvas, Socket.io | Drag-to-isolate Latency Heatmap, 60fps Flamegraph with `O(log N)` hit-testing, Critical Path solver, P50-vs-P99 Trace Diff |

## Monorepo Structure

```text
traceloom/
├── packages/
│   └── sdk/                          # @traceloom/sdk
├── apps/
│   ├── collector-api/                # Express + MongoDB 7 Time-Series + RingBuffer + Socket.io
│   ├── chaos-cluster/                # 5 instrumented Express microservices + traffic generator
│   └── web-console/                  # React + Vite + Tailwind + Zustand + Dual Canvas
└── benchmarks/
    └── loadTestIngest.js             # Throughput & HTTP 429 backpressure benchmark
```

## Quick Start

```bash
# Install all workspace dependencies
npm install

# Boot Collector API (:4100), 5-Service Chaos Lab (:5001-5005), and Web Console (:5173)
npm run dev
```

By default, `collector-api` connects to `MONGODB_URI` if available or launches an embedded MongoDB 7 replica set (`MongoMemoryReplSet`) so Time-Series `spans` and native `$percentile` t-digest queries work out of the box. To use Docker Compose MongoDB 7 instead:

```bash
docker compose up -d
MONGODB_URI="mongodb://localhost:27017/traceloom" npm run dev
```

## Tests & Ingestion Benchmark

```bash
# Run unit + integration tests (RingBuffer, Critical Path, Trace Diff, MongoDB 7 E2E)
npm test

# Build production console bundle
npm run build

# Benchmark POST /v1/traces throughput & 429 shedding (requires collector running)
npm run bench
```
