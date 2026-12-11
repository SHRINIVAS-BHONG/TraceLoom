// Log-normal latency generator: creates realistic P50/P95/P99 separation + occasional natural tail spikes
export function sampleLatencyMs(medianMs, sigma = 0.44, tailSpikeChance = 0.022) {
  const u1 = Math.max(1e-7, Math.random());
  const u2 = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  let ms = medianMs * Math.exp(sigma * z);

  // Rare organic GC pause / cold connection / lock wait outlier
  if (Math.random() < tailSpikeChance) {
    ms += 150 + Math.random() * 310;
  }
  return Math.max(2, Math.min(2500, ms));
}

// Weighted real-world route mix
export const ROUTE_MIX = [
  { weight: 0.42, method: 'POST', path: '/checkout', baseMs: 58 },
  { weight: 0.28, method: 'GET', path: '/catalog/search', baseMs: 24 },
  { weight: 0.18, method: 'GET', path: '/users/session', baseMs: 12 },
  { weight: 0.12, method: 'POST', path: '/orders/refund', baseMs: 74 },
];

// Realistic ambient production errors (~2.2% baseline rate even with Chaos Lab OFF)
export const AMBIENT_FAULTS = [
  {
    id: 'STRIPE_503',
    probability: 0.011,
    service: 'checkout-service',
    operation: 'payment.charge',
    httpStatus: 503,
    level: 'ERROR',
    code: 'UPSTREAM_UNAVAILABLE',
    message: 'Stripe gateway returned 503 Service Unavailable after 182ms (idempotency_key=ch_91f2a)',
    stack:
      'UpstreamGatewayError: 503 Service Unavailable\n' +
      '    at PaymentClient.charge (/srv/checkout/clients/stripe.js:114:15)\n' +
      '    at processCheckout (/srv/checkout/handlers/checkout.js:68:22)\n' +
      '    at async Layer.handle (/srv/checkout/node_modules/express/lib/router/layer.js:95:5)',
  },
  {
    id: 'PG_DEADLOCK',
    probability: 0.008,
    service: 'inventory-db',
    operation: 'POSTGRES UPDATE inventory',
    httpStatus: 500,
    level: 'ERROR',
    code: '40P01',
    message: 'pq: deadlock detected while updating relation "inventory_reservations" (sku=SKU-4092)',
    stack:
      'DatabaseError: deadlock detected (SQLSTATE 40P01)\n' +
      '    at Parser.parseErrorMessage (/srv/inventory/node_modules/pg-protocol/dist/parser.js:287:98)\n' +
      '    at reserveStock (/srv/inventory/repo/stockRepo.js:49:18)',
  },
  {
    id: 'REDIS_RESET',
    probability: 0.007,
    service: 'auth-service',
    operation: 'redis.get session_token',
    httpStatus: 504,
    level: 'ERROR',
    code: 'ECONNRESET',
    message: 'Redis pool connection reset by peer (10.42.0.18:6379), failing closed on session lookup',
    stack:
      'AbortError: Redis connection gone from end event (ECONNRESET)\n' +
      '    at RedisSocket.onClose (/srv/auth/cache/redisPool.js:83:11)\n' +
      '    at verifySession (/srv/auth/middleware/jwt.js:31:19)',
  },
  {
    id: 'INVENTORY_CONFLICT',
    probability: 0.009,
    service: 'checkout-service',
    operation: 'payment.refund_intent',
    httpStatus: 409,
    level: 'WARN',
    code: 'OPTIMISTIC_LOCK_CONFLICT',
    message: 'Version mismatch on order_id=ord_88214 (expected v3, found v4); refund aborted',
    stack:
      'ConflictError: Optimistic lock version mismatch\n' +
      '    at RefundService.apply (/srv/checkout/services/refund.js:92:13)',
  },
];

export function pickAmbientFault(serviceName, operationName) {
  for (const fault of AMBIENT_FAULTS) {
    if (fault.service === serviceName && operationName.includes(fault.operation.split(' ')[0])) {
      if (Math.random() < fault.probability) return fault;
    }
  }
  return null;
}
