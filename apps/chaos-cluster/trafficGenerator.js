/**
 * Continuous synthetic traffic generator driving requests through the 5-service
 * Chaos Lab cluster at the configured RPS.
 */
export function startTrafficGenerator({ gatewayUrl = 'http://localhost:5001', chaosState }) {
  let active = true;

  async function fireOne() {
    if (!active) return;
    try {
      await fetch(`${gatewayUrl}/checkout`, { signal: AbortSignal.timeout(4000) });
    } catch {
      // Errors are expected during Chaos 503 fault injection
    }
  }

  const tick = async () => {
    if (!active) return;
    const rps = Math.max(2, Math.min(50, Number(chaosState.rps || 20)));
    const intervalMs = Math.max(40, Math.round(1000 / rps));
    fireOne();
    setTimeout(tick, intervalMs);
  };

  setTimeout(tick, 1200);

  return {
    stop() {
      active = false;
    },
  };
}
