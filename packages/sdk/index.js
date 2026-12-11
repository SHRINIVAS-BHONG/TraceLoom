import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

const traceContext = new AsyncLocalStorage();
const randHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

function nowUs() {
  return Math.round(performance.timeOrigin * 1000 + performance.now() * 1000);
}

/**
 * Zero-dependency OpenTelemetry-compatible Node.js instrumentation SDK.
 * Propagates W3C `traceparent` headers across HTTP boundaries and tracks
 * async child spans via AsyncLocalStorage without blocking the event loop.
 */
export class TraceLoomSDK {
  constructor({
    serviceName,
    collectorUrl = 'http://localhost:4100',
    environment = 'prod',
    flushIntervalMs = 500,
    maxBatchSize = 200,
  }) {
    this.serviceName = serviceName;
    this.collectorUrl = collectorUrl.replace(/\/+$/, '');
    this.environment = environment;
    this.maxBatchSize = maxBatchSize;
    this.queue = [];
    this.flushing = false;
    this.droppedLocal = 0;

    this.timer = setInterval(() => {
      this.flush();
    }, flushIntervalMs);
    this.timer.unref();
  }

  /**
   * Express middleware: extracts W3C `traceparent` header or initiates a root trace.
   * Format: 00-<32-hex-traceId>-<16-hex-parentSpanId>-01
   */
  expressMiddleware() {
    return (req, res, next) => {
      const header = req.headers['traceparent'];
      const parts = typeof header === 'string' ? header.trim().split('-') : [];
      const validHeader =
        parts.length === 4 && parts[1].length === 32 && parts[2].length === 16;

      const traceId = validHeader ? parts[1] : randHex(16);
      const parentSpanId = validHeader ? parts[2] : null;
      const spanId = randHex(8);

      const startUs = nowUs();
      const ctx = { traceId, spanId };

      traceContext.run(ctx, () => {
        res.on('finish', () => {
          const endUs = nowUs();
          const routePath = req.route?.path
            ? `${req.baseUrl || ''}${req.route.path}`
            : req.path || req.url;

          this.recordSpan({
            traceId,
            spanId,
            parentSpanId,
            kind: 'SERVER',
            operationName: `${req.method} ${routePath}`,
            startUs,
            durationUs: Math.max(1, endUs - startUs),
            statusCode: res.statusCode >= 500 ? 'ERROR' : 'OK',
            attributes: {
              'http.status_code': res.statusCode,
              'http.method': req.method,
              'http.target': req.originalUrl || req.url,
            },
          });
        });
        next();
      });
    };
  }

  /**
   * Wraps any async DB query, cache lookup, or internal computation in a child span.
   */
  async withSpan(operationName, kind = 'INTERNAL', attributes = {}, fn) {
    if (typeof attributes === 'function') {
      fn = attributes;
      attributes = {};
    }
    const parent = traceContext.getStore();
    if (!parent) return fn();

    const spanId = randHex(8);
    const startUs = nowUs();
    const attrs = { ...attributes };

    return traceContext.run({ traceId: parent.traceId, spanId }, async () => {
      let statusCode = 'OK';
      try {
        return await fn();
      } catch (err) {
        statusCode = 'ERROR';
        attrs['error.message'] = err?.message || String(err);
        if (err?.stack) attrs['error.stack'] = String(err.stack).slice(0, 600);
        throw err;
      } finally {
        const endUs = nowUs();
        this.recordSpan({
          traceId: parent.traceId,
          spanId,
          parentSpanId: parent.spanId,
          kind,
          operationName,
          startUs,
          durationUs: Math.max(1, endUs - startUs),
          statusCode,
          attributes: attrs,
        });
      }
    });
  }

  /**
   * Injects W3C `traceparent` header into downstream microservice HTTP requests.
   */
  getPropagationHeaders() {
    const store = traceContext.getStore();
    if (!store) return {};
    return {
      traceparent: `00-${store.traceId}-${store.spanId}-01`,
    };
  }

  getCurrentContext() {
    return traceContext.getStore() || null;
  }

  recordSpan(span) {
    if (this.queue.length >= 5000) {
      this.droppedLocal++;
      return;
    }

    this.queue.push({
      startTime: new Date(span.startUs / 1000).toISOString(),
      meta: {
        serviceName: this.serviceName,
        environment: this.environment,
        kind: span.kind || 'INTERNAL',
      },
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId ?? null,
      kind: span.kind || 'INTERNAL',
      operationName: span.operationName,
      startUs: span.startUs,
      durationUs: span.durationUs,
      statusCode: span.statusCode || 'OK',
      attributes: span.attributes || {},
    });

    if (this.queue.length >= this.maxBatchSize) {
      this.flush();
    }
  }

  async flush() {
    if (this.flushing || this.queue.length === 0) return;
    this.flushing = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, this.maxBatchSize);
        await fetch(`${this.collectorUrl}/v1/traces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ spans: batch }),
        }).catch(() => {});
      }
    } finally {
      this.flushing = false;
    }
  }

  shutdown() {
    clearInterval(this.timer);
    return this.flush();
  }
}
