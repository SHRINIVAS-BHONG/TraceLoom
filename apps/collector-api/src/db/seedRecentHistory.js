import crypto from 'node:crypto';

const hex = (bytes) => crypto.randomBytes(bytes).toString('hex');

function sampleLatencyMs(medianMs, sigma = 0.44, tailSpikeChance = 0.022) {
  const u1 = Math.max(1e-7, Math.random());
  const u2 = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  let ms = medianMs * Math.exp(sigma * z);
  if (Math.random() < tailSpikeChance) {
    ms += 150 + Math.random() * 310;
  }
  return Math.max(2, Math.min(2500, ms));
}

const ROUTES = [
  { weight: 0.42, method: 'POST', path: '/checkout', baseMs: 58 },
  { weight: 0.28, method: 'GET', path: '/catalog/search', baseMs: 24 },
  { weight: 0.18, method: 'GET', path: '/users/session', baseMs: 12 },
  { weight: 0.12, method: 'POST', path: '/orders/refund', baseMs: 74 },
];

const FAULTS = [
  {
    id: 'STRIPE_503',
    service: 'checkout-service',
    httpStatus: 503,
    level: 'ERROR',
    code: 'UPSTREAM_UNAVAILABLE',
    message: 'Stripe gateway returned 503 Service Unavailable after 182ms (idempotency_key=ch_91f2a)',
    stack:
      'UpstreamGatewayError: 503 Service Unavailable\n' +
      '    at PaymentClient.charge (/srv/checkout/clients/stripe.js:114:15)\n' +
      '    at processCheckout (/srv/checkout/handlers/checkout.js:68:22)',
  },
  {
    id: 'PG_DEADLOCK',
    service: 'inventory-db',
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
    service: 'auth-service',
    httpStatus: 504,
    level: 'ERROR',
    code: 'ECONNRESET',
    message: 'Redis pool connection reset by peer (10.42.0.18:6379), failing closed on session lookup',
    stack:
      'AbortError: Redis connection gone from end event (ECONNRESET)\n' +
      '    at RedisSocket.onClose (/srv/auth/cache/redisPool.js:83:11)\n' +
      '    at verifySession (/srv/auth/middleware/jwt.js:31:19)',
  },
];

function pickRoute() {
  const r = Math.random();
  let acc = 0;
  for (const rt of ROUTES) {
    acc += rt.weight;
    if (r <= acc) return rt;
  }
  return ROUTES[0];
}

/**
 * Seeds the previous `minutes` (default 5) of realistic log-normal traces and
 * correlated structured logs on cold boot so the Heatmap & Error Logs views
 * are densely populated from left edge to right edge immediately.
 */
export async function seedRecentHistory(db, minutes = 15) {
  const existingCount = await db.collection('trace_summaries').countDocuments();
  if (existingCount > 0) return { seeded: 0 };

  const nowMs = Date.now();
  const startWindowMs = nowMs - minutes * 60_000;
  const totalTraces = Math.max(120, Math.round(minutes * 30)); // ~450 traces across 15m

  const spans = [];
  const summaries = [];
  const logs = [];

  for (let i = 0; i < totalTraces; i++) {
    // Spread traces evenly across the entire 5-minute timeline with slight jitter
    const tMs =
      startWindowMs + ((i + Math.random() * 0.85) / totalTraces) * (nowMs - startWindowMs);
    const traceStartUs = Math.round(tMs * 1000);
    const traceId = hex(16);
    const route = pickRoute();

    const isError = Math.random() < 0.035; // ~3.5% ambient error traces across backfill
    const fault = isError ? FAULTS[i % FAULTS.length] : null;
    const rootSpanId = hex(8);

    const traceSpans = [];
    const serviceSpanCounts = { 'api-gateway': 1 };

    let curUs = traceStartUs + 1200;

    if (route.path === '/checkout') {
      // Parallel auth + catalog fan-out
      const authClientId = hex(8);
      const authSrvId = hex(8);
      const catClientId = hex(8);
      const catSrvId = hex(8);

      const authMs = sampleLatencyMs(9, 0.4, 0.01);
      const catMs = sampleLatencyMs(14, 0.45, 0.015);
      const parallelMs = Math.max(authMs, catMs);

      traceSpans.push(
        {
          traceId,
          spanId: authClientId,
          parentSpanId: rootSpanId,
          kind: 'CLIENT',
          operationName: 'HTTP POST auth-service/verify',
          startTime: new Date(curUs / 1000),
          startUs: curUs,
          durationUs: Math.round(authMs * 1000),
          statusCode: fault?.service === 'auth-service' ? 'ERROR' : 'OK',
          meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'CLIENT' },
          attributes: { 'peer.service': 'auth-service' },
        },
        {
          traceId,
          spanId: authSrvId,
          parentSpanId: authClientId,
          kind: 'SERVER',
          operationName: 'POST /verify',
          startTime: new Date((curUs + 800) / 1000),
          startUs: curUs + 800,
          durationUs: Math.max(1000, Math.round(authMs * 1000) - 1200),
          statusCode: fault?.service === 'auth-service' ? 'ERROR' : 'OK',
          meta: { serviceName: 'auth-service', environment: 'prod', kind: 'SERVER' },
          attributes: { 'http.method': 'POST', 'http.status_code': fault?.service === 'auth-service' ? 504 : 200 },
        },
        {
          traceId,
          spanId: hex(8),
          parentSpanId: authSrvId,
          kind: 'CLIENT',
          operationName: 'redis.get session_token',
          startTime: new Date((curUs + 1200) / 1000),
          startUs: curUs + 1200,
          durationUs: Math.max(800, Math.round(authMs * 450)),
          statusCode: fault?.service === 'auth-service' ? 'ERROR' : 'OK',
          meta: { serviceName: 'auth-service', environment: 'prod', kind: 'CLIENT' },
          attributes: { 'db.system': 'redis', 'db.operation': 'GET' },
        },
        {
          traceId,
          spanId: catClientId,
          parentSpanId: rootSpanId,
          kind: 'CLIENT',
          operationName: 'HTTP GET catalog-service/items',
          startTime: new Date((curUs + 400) / 1000),
          startUs: curUs + 400,
          durationUs: Math.round(catMs * 1000),
          statusCode: 'OK',
          meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'CLIENT' },
          attributes: { 'peer.service': 'catalog-service' },
        },
        {
          traceId,
          spanId: catSrvId,
          parentSpanId: catClientId,
          kind: 'SERVER',
          operationName: 'GET /items',
          startTime: new Date((curUs + 1100) / 1000),
          startUs: curUs + 1100,
          durationUs: Math.max(1000, Math.round(catMs * 1000) - 1200),
          statusCode: 'OK',
          meta: { serviceName: 'catalog-service', environment: 'prod', kind: 'SERVER' },
          attributes: { 'http.method': 'GET', 'http.status_code': 200 },
        }
      );

      serviceSpanCounts['api-gateway'] += 2;
      serviceSpanCounts['auth-service'] = 2;
      serviceSpanCounts['catalog-service'] = 1;

      curUs += Math.round(parallelMs * 1000) + 1500;

      // Sequential checkout -> inventory-db + payment
      const chkClientId = hex(8);
      const chkSrvId = hex(8);
      const dbSpanId = hex(8);
      const paySpanId = hex(8);

      const dbMs = fault?.service === 'inventory-db' ? sampleLatencyMs(190, 0.3, 0.2) : sampleLatencyMs(12, 0.48, 0.02);
      const payMs = fault?.service === 'checkout-service' ? sampleLatencyMs(185, 0.25, 0.1) : sampleLatencyMs(26, 0.48, 0.025);
      const chkTotalUs = Math.round((dbMs + payMs + 6) * 1000);

      traceSpans.push(
        {
          traceId,
          spanId: chkClientId,
          parentSpanId: rootSpanId,
          kind: 'CLIENT',
          operationName: 'HTTP POST checkout-service/process',
          startTime: new Date(curUs / 1000),
          startUs: curUs,
          durationUs: chkTotalUs,
          statusCode: fault && fault.service !== 'auth-service' ? 'ERROR' : 'OK',
          meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'CLIENT' },
          attributes: { 'peer.service': 'checkout-service' },
        },
        {
          traceId,
          spanId: chkSrvId,
          parentSpanId: chkClientId,
          kind: 'SERVER',
          operationName: 'POST /process',
          startTime: new Date((curUs + 900) / 1000),
          startUs: curUs + 900,
          durationUs: Math.max(1000, chkTotalUs - 1500),
          statusCode: fault && fault.service !== 'auth-service' ? 'ERROR' : 'OK',
          meta: { serviceName: 'checkout-service', environment: 'prod', kind: 'SERVER' },
          attributes: { 'http.method': 'POST', 'http.status_code': fault ? fault.httpStatus : 200 },
        },
        {
          traceId,
          spanId: dbSpanId,
          parentSpanId: chkSrvId,
          kind: 'CLIENT',
          operationName: 'POSTGRES UPDATE inventory',
          startTime: new Date((curUs + 2000) / 1000),
          startUs: curUs + 2000,
          durationUs: Math.round(dbMs * 1000),
          statusCode: fault?.service === 'inventory-db' ? 'ERROR' : 'OK',
          meta: { serviceName: 'inventory-db', environment: 'prod', kind: 'CLIENT' },
          attributes: {
            'db.system': 'postgresql',
            'db.operation': 'UPDATE',
            'db.statement': 'UPDATE inventory SET reserved = reserved + $1 WHERE sku = $2',
          },
        },
        {
          traceId,
          spanId: paySpanId,
          parentSpanId: chkSrvId,
          kind: 'CLIENT',
          operationName: 'payment.charge (attempt 1)',
          startTime: new Date((curUs + 3000 + Math.round(dbMs * 1000)) / 1000),
          startUs: curUs + 3000 + Math.round(dbMs * 1000),
          durationUs: Math.round(payMs * 1000),
          statusCode: fault?.service === 'checkout-service' ? 'ERROR' : 'OK',
          meta: { serviceName: 'checkout-service', environment: 'prod', kind: 'CLIENT' },
          attributes: { 'payment.provider': 'stripe', 'retry.attempt': 1 },
        }
      );

      serviceSpanCounts['api-gateway'] += 1;
      serviceSpanCounts['checkout-service'] = 2;
      serviceSpanCounts['inventory-db'] = 1;

      logs.push({
        timestamp: new Date((curUs + 1100) / 1000),
        timestampUs: curUs + 1100,
        traceId,
        spanId: chkSrvId,
        serviceName: 'checkout-service',
        level: 'INFO',
        message: `Starting checkout flow (orderId=ord_${traceId.slice(0, 6)}, items=3)`,
        errorCode: null,
        stack: null,
        fields: { items: 3 },
      });

      if (fault) {
        const targetSpanId =
          fault.service === 'inventory-db'
            ? dbSpanId
            : fault.service === 'auth-service'
            ? authSrvId
            : paySpanId;
        logs.push({
          timestamp: new Date((curUs + chkTotalUs - 500) / 1000),
          timestampUs: curUs + chkTotalUs - 500,
          traceId,
          spanId: targetSpanId,
          serviceName: fault.service,
          level: fault.level,
          message: fault.message,
          errorCode: fault.code,
          stack: fault.stack,
          fields: { code: fault.code },
        });
      }

      curUs += chkTotalUs + 1000;
    } else {
      // Lightweight routes (/catalog/search, /users/session, /orders/refund)
      const routeMs = sampleLatencyMs(route.baseMs, 0.45, 0.02);
      const childDurUs = Math.round(routeMs * 1000);
      const svc =
        route.path === '/catalog/search'
          ? 'catalog-service'
          : route.path === '/users/session'
          ? 'auth-service'
          : 'checkout-service';
      const op =
        route.path === '/catalog/search'
          ? 'SELECT * FROM products WHERE tsv @@ plainto_tsquery($1)'
          : route.path === '/users/session'
          ? 'redis.hgetall user_session'
          : 'payment.refund_intent';

      const childId = hex(8);
      traceSpans.push({
        traceId,
        spanId: childId,
        parentSpanId: rootSpanId,
        kind: 'CLIENT',
        operationName: op,
        startTime: new Date(curUs / 1000),
        startUs: curUs,
        durationUs: childDurUs,
        statusCode: fault ? 'ERROR' : 'OK',
        meta: { serviceName: svc, environment: 'prod', kind: 'CLIENT' },
        attributes: { 'peer.service': svc },
      });
      serviceSpanCounts[svc] = 1;

      if (fault) {
        logs.push({
          timestamp: new Date((curUs + childDurUs) / 1000),
          timestampUs: curUs + childDurUs,
          traceId,
          spanId: childId,
          serviceName: svc,
          level: 'ERROR',
          message: fault.message,
          errorCode: fault.code,
          stack: fault.stack,
          fields: { code: fault.code },
        });
      }

      curUs += childDurUs + 800;
    }

    const totalDurationUs = Math.max(2000, curUs - traceStartUs);
    const rootSpan = {
      traceId,
      spanId: rootSpanId,
      parentSpanId: null,
      kind: 'SERVER',
      operationName: `${route.method} ${route.path}`,
      startTime: new Date(traceStartUs / 1000),
      startUs: traceStartUs,
      durationUs: totalDurationUs,
      statusCode: fault ? 'ERROR' : 'OK',
      meta: { serviceName: 'api-gateway', environment: 'prod', kind: 'SERVER' },
      attributes: {
        'http.method': route.method,
        'http.status_code': fault ? fault.httpStatus : 200,
      },
    };

    const allTraceSpans = [rootSpan, ...traceSpans];
    spans.push(...allTraceSpans);

    summaries.push({
      traceId,
      rootService: 'api-gateway',
      rootOperation: `${route.method} ${route.path}`,
      httpStatus: fault ? fault.httpStatus : 200,
      environment: 'prod',
      startTime: new Date(traceStartUs / 1000),
      startUs: traceStartUs,
      durationUs: totalDurationUs,
      spanCount: allTraceSpans.length,
      serviceSpanCounts,
      errorCount: fault ? 1 : 0,
      hasError: Boolean(fault),
      sampleReason: fault ? 'ERROR' : 'HEALTHY_SAMPLE',
      services: Object.keys(serviceSpanCounts),
      attributes: fault ? { 'error.code': fault.code } : {},
    });
  }

  if (spans.length > 0) {
    await db.collection('spans').insertMany(spans, { ordered: false });
  }
  if (summaries.length > 0) {
    await db.collection('trace_summaries').insertMany(summaries, { ordered: false });
  }
  if (logs.length > 0) {
    await db.collection('span_logs').insertMany(logs, { ordered: false });
  }

  console.log(
    `[Seed] Backfilled ${summaries.length} traces, ${spans.length} spans, and ${logs.length} correlated logs across last ${minutes}m`
  );
  return { seeded: summaries.length };
}
