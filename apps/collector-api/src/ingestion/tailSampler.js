/**
 * Deterministic 32-bit FNV-1a hash of traceId for consistent tail sampling.
 */
function hashTraceId(traceId) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < traceId.length; i++) {
    hash ^= traceId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Tail-Sampling Pipeline:
 * Drains spans from BoundedRingBuffer, buffers spans per traceId for a quiet
 * assembly window (default 2.5s) until straggler microservice spans arrive, then
 * retains 100% of error traces & slow outliers (> 400ms) while deterministically
 * sampling 10% (configurable) of fast healthy traces.
 */
export class TailSampler {
  constructor({
    ringBuffer,
    db,
    assemblyWindowMs = 2500,
    maxTraceAgeMs = 12000,
    slowThresholdUs = 400_000,
    healthySamplePct = 10,
    drainIntervalMs = 50,
    onPersistedBatch = null,
    onIncident = null,
  }) {
    this.ringBuffer = ringBuffer;
    this.db = db;
    this.assemblyWindowMs = assemblyWindowMs;
    this.maxTraceAgeMs = maxTraceAgeMs;
    this.slowThresholdUs = slowThresholdUs;
    this.healthySamplePct = healthySamplePct;
    this.drainIntervalMs = drainIntervalMs;
    this.onPersistedBatch = onPersistedBatch;
    this.onIncident = onIncident;

    this.inFlight = new Map();
    this.sampledTracesTotal = 0;
    this.droppedHealthyTracesTotal = 0;
    this.persistedSpansTotal = 0;
    this.timer = null;
    this.flushing = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => console.error('[TailSampler] Tick error:', err.message));
    }, this.drainIntervalMs);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flushAllNow();
  }

  ingestFromRingBuffer() {
    const batch = this.ringBuffer.drain(2000);
    if (batch.length === 0) return;

    const now = Date.now();
    for (const raw of batch) {
      if (!raw?.traceId || !raw?.spanId) continue;

      const startUs = Number(raw.startUs || Date.now() * 1000);
      const durationUs = Math.max(1, Number(raw.durationUs || 1));
      const endUs = startUs + durationUs;
      const startTime = raw.startTime ? new Date(raw.startTime) : new Date(startUs / 1000);
      const meta = {
        serviceName: raw.meta?.serviceName || raw.serviceName || 'unknown-service',
        environment: raw.meta?.environment || 'prod',
        kind: raw.meta?.kind || raw.kind || 'INTERNAL',
      };

      const span = {
        traceId: String(raw.traceId),
        spanId: String(raw.spanId),
        parentSpanId: raw.parentSpanId ? String(raw.parentSpanId) : null,
        operationName: raw.operationName || 'unknown',
        kind: meta.kind,
        startTime,
        startUs,
        durationUs,
        statusCode: raw.statusCode || 'OK',
        attributes: raw.attributes || {},
        meta,
      };

      let entry = this.inFlight.get(span.traceId);
      if (!entry) {
        entry = {
          traceId: span.traceId,
          firstSeenAt: now,
          lastSeenAt: now,
          minStartUs: startUs,
          maxEndUs: endUs,
          hasError: span.statusCode === 'ERROR',
          spans: [],
        };
        this.inFlight.set(span.traceId, entry);
      }

      entry.lastSeenAt = now;
      entry.minStartUs = Math.min(entry.minStartUs, startUs);
      entry.maxEndUs = Math.max(entry.maxEndUs, endUs);
      if (span.statusCode === 'ERROR') entry.hasError = true;
      entry.spans.push(span);
    }
  }

  shouldRetainTrace(entry) {
    const wallDurationUs = Math.max(1, entry.maxEndUs - entry.minStartUs);
    if (entry.hasError) return { retain: true, reason: 'ERROR' };
    if (wallDurationUs >= this.slowThresholdUs) return { retain: true, reason: 'SLOW_OUTLIER' };
    if (this.healthySamplePct >= 100) return { retain: true, reason: 'HEALTHY_SAMPLE' };

    const bucket = hashTraceId(entry.traceId) % 100;
    return {
      retain: bucket < this.healthySamplePct,
      reason: bucket < this.healthySamplePct ? 'HEALTHY_SAMPLE' : 'TAIL_DROPPED',
    };
  }

  async tick() {
    this.ingestFromRingBuffer();
    if (this.flushing) return;

    const now = Date.now();
    const ready = [];
    for (const [traceId, entry] of this.inFlight.entries()) {
      const idleMs = now - entry.lastSeenAt;
      const ageMs = now - entry.firstSeenAt;
      if (idleMs >= this.assemblyWindowMs || ageMs >= this.maxTraceAgeMs) {
        ready.push(entry);
        this.inFlight.delete(traceId);
      }
    }

    if (ready.length > 0) {
      await this.persistEntries(ready);
    }
  }

  async flushAllNow() {
    this.ingestFromRingBuffer();
    const entries = Array.from(this.inFlight.values());
    this.inFlight.clear();
    if (entries.length > 0) {
      await this.persistEntries(entries);
    }
  }

  async persistEntries(entries) {
    this.flushing = true;
    try {
      const spansToInsert = [];
      const summaryOps = [];

      for (const entry of entries) {
        const decision = this.shouldRetainTrace(entry);
        if (!decision.retain) {
          this.droppedHealthyTracesTotal++;
          continue;
        }

        this.sampledTracesTotal++;
        const spans = entry.spans;
        spansToInsert.push(...spans);

        // Identify root span (parentSpanId === null, or earliest span)
        let root = spans.find((s) => !s.parentSpanId);
        if (!root) {
          root = spans.reduce((best, cur) => (cur.startUs < best.startUs ? cur : best), spans[0]);
        }

        const services = Array.from(new Set(spans.map((s) => s.meta.serviceName)));
        const errorCount = spans.filter((s) => s.statusCode === 'ERROR').length;
        const durationUs = Math.max(1, entry.maxEndUs - entry.minStartUs);

        // Collect key low-cardinality attributes & per-service span counts
        const commonAttrs = {};
        const serviceSpanCounts = {};
        for (const s of spans) {
          const svc = s.meta.serviceName;
          serviceSpanCounts[svc] = (serviceSpanCounts[svc] || 0) + 1;
          if (s.attributes?.['db.operation']) commonAttrs['db.operation'] = s.attributes['db.operation'];
          if (s.attributes?.['chaos.fault']) commonAttrs['chaos.fault'] = s.attributes['chaos.fault'];
          if (s.attributes?.['error.code']) commonAttrs['error.code'] = s.attributes['error.code'];
          if (s.attributes?.['http.status_code'] >= 400) {
            commonAttrs['http.status_code'] = s.attributes['http.status_code'];
          }
        }

        const httpStatus =
          root.attributes?.['http.status_code'] || (entry.hasError ? 503 : 200);

        const summary = {
          traceId: entry.traceId,
          rootService: root.meta.serviceName,
          rootOperation: root.operationName,
          httpStatus,
          environment: root.meta.environment,
          startTime: new Date(entry.minStartUs / 1000),
          startUs: entry.minStartUs,
          durationUs,
          spanCount: spans.length,
          serviceSpanCounts,
          errorCount,
          hasError: entry.hasError,
          sampleReason: decision.reason,
          services,
          attributes: commonAttrs,
        };

        summaryOps.push({
          updateOne: {
            filter: { traceId: entry.traceId },
            update: { $set: summary },
            upsert: true,
          },
        });
      }

      if (spansToInsert.length > 0 && this.db) {
        await this.db.collection('spans').insertMany(spansToInsert, { ordered: false });
        this.persistedSpansTotal += spansToInsert.length;
      }

      if (summaryOps.length > 0 && this.db) {
        await this.db.collection('trace_summaries').bulkWrite(summaryOps, { ordered: false });
        if (this.onPersistedBatch) {
          this.onPersistedBatch(summaryOps.length, spansToInsert.length);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  getStats() {
    return {
      inFlightTraces: this.inFlight.size,
      sampledTracesTotal: this.sampledTracesTotal,
      droppedHealthyTracesTotal: this.droppedHealthyTracesTotal,
      persistedSpansTotal: this.persistedSpansTotal,
      assemblyWindowMs: this.assemblyWindowMs,
      healthySamplePct: this.healthySamplePct,
    };
  }
}
