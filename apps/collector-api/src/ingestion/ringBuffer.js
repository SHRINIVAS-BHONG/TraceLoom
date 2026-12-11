/**
 * Preallocated O(1) circular buffer for absorbing bursty OTLP span batches.
 * Immediately sheds excess traffic with backpressure instead of letting V8 heap
 * grow unbounded under traffic spikes.
 */
export class BoundedRingBuffer {
  constructor(capacity = 16384) {
    this.capacity = capacity;
    this.buffer = new Array(capacity);
    this.head = 0;
    this.tail = 0;
    this.size = 0;

    this.acceptedTotal = 0;
    this.droppedTotal = 0;
    this.ingestedLastSec = 0;
    this.currentRpsSpans = 0;

    this.rateTimer = setInterval(() => {
      this.currentRpsSpans = this.ingestedLastSec;
      this.ingestedLastSec = 0;
    }, 1000);
    this.rateTimer.unref();
  }

  /**
   * Enqueues a batch of spans in O(k) time without allocating new backing arrays.
   * Returns { accepted: boolean, count: number } — if full, sheds immediately so
   * the ingestion gateway can respond with HTTP 429 + Retry-After.
   */
  pushBatch(spans) {
    if (!Array.isArray(spans) || spans.length === 0) {
      return { accepted: true, count: 0 };
    }

    const available = this.capacity - this.size;
    if (available <= 0 || spans.length > available) {
      this.droppedTotal += spans.length;
      return { accepted: false, count: 0, dropped: spans.length };
    }

    for (let i = 0; i < spans.length; i++) {
      this.buffer[this.tail] = spans[i];
      this.tail = (this.tail + 1) % this.capacity;
      this.size++;
    }

    this.acceptedTotal += spans.length;
    this.ingestedLastSec += spans.length;
    return { accepted: true, count: spans.length };
  }

  /**
   * Drains up to `maxItems` spans in O(k) time, clearing slots for GC.
   */
  drain(maxItems = 1000) {
    const count = Math.min(this.size, maxItems);
    if (count === 0) return [];

    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.buffer[this.head];
      this.buffer[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      this.size--;
    }
    return out;
  }

  getStats() {
    return {
      capacity: this.capacity,
      size: this.size,
      fillPct: Number(((this.size / this.capacity) * 100).toFixed(1)),
      acceptedTotal: this.acceptedTotal,
      droppedTotal: this.droppedTotal,
      spansPerSec: this.currentRpsSpans,
    };
  }

  close() {
    clearInterval(this.rateTimer);
  }
}
