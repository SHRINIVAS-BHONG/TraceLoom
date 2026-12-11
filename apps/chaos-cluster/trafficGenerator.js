import { ROUTE_MIX } from './src/ambientProfile.js';

/**
 * Continuous synthetic traffic generator driving weighted multi-endpoint traffic
 * across the 5-service Chaos Lab cluster.
 */
export function startTrafficGenerator({ gatewayUrl = 'http://localhost:5001', chaosState }) {
  let active = true;

  function pickRoute() {
    const r = Math.random();
    let acc = 0;
    for (const route of ROUTE_MIX) {
      acc += route.weight;
      if (r <= acc) return route;
    }
    return ROUTE_MIX[0];
  }

  async function fireOne() {
    if (!active) return;
    const route = pickRoute();
    try {
      await fetch(`${gatewayUrl}${route.path}`, {
        method: route.method,
        headers: route.method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: route.method === 'POST' ? JSON.stringify({ orderId: `ord-${Date.now()}` }) : undefined,
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // Expected during organic faults & chaos injection
    }
  }

  const tick = async () => {
    if (!active) return;
    const rps = Math.max(2, Math.min(50, Number(chaosState.rps || 20)));
    const intervalMs = Math.max(40, Math.round(1000 / rps));
    fireOne();
    setTimeout(tick, intervalMs);
  };

  setTimeout(tick, 1000);

  return {
    stop() {
      active = false;
    },
  };
}
