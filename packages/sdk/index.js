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
 * async child spans & correlated structured logs via AsyncLocalStorage.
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
    this.logQueue = [];
    this.flushing = false;
    this.flushingLogs = false;
    this.droppedLocal = 0;

    this.timer = setInterval(() => {
      this.flush();
      this.flushLogs();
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
        if (err?.code) attrs['error.code'] = err.code;
        if (err?.stack) attrs['error.stack'] = String(err.stack).slice(0, 700);
        this.log('ERROR', err?.message || String(err), {
          code: err?.code || null,
          stack: err?.stack ? String(err.stack).slice(0, 700) : null,
          operation: operationName,
        });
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
   * Emits a structured JSON log automatically correlated to the active
   * AsyncLocalStorage { traceId, spanId }.
   */
  log(level, message, fields = {}) {
    const ctx = traceContext.getStore();
    if (!ctx) return;

    if (this.logQueue.length >= 3000) return;

    const timestampUs = nowUs();
    this.logQueue.push({
      timestamp: new Date(timestampUs / 1000).toISOString(),
      timestampUs,
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      serviceName: this.serviceName,
      level: level || 'INFO',
      message,
      errorCode: fields.code || null,
      stack: fields.stack || null,
      fields,
    });

    if (this.logQueue.length >= 100) {
      this.flushLogs();
    }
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

  async flushLogs() {
    if (this.flushingLogs || this.logQueue.length === 0) return;
    this.flushingLogs = true;
    try {
      while (this.logQueue.length > 0) {
        const logs = this.logQueue.splice(0, 100);
        await fetch(`${this.collectorUrl}/v1/logs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ logs }),
        }).catch(() => {});
      }
    } finally {
      this.flushingLogs = false;
    }
  }

  async shutdown() {
    clearInterval(this.timer);
    await Promise.all([this.flush(), this.flushLogs()]);
  }
}
