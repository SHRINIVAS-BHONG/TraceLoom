import express from 'express';
import { TraceLoomSDK } from '@traceloom/sdk';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.random() * (max - min);

export function createChaosCluster({
  collectorUrl = 'http://localhost:4100',
  chaosState,
}) {
  const sdks = {
    gateway: new TraceLoomSDK({ serviceName: 'api-gateway', collectorUrl, flushIntervalMs: 350 }),
    auth: new TraceLoomSDK({ serviceName: 'auth-service', collectorUrl, flushIntervalMs: 350 }),
    catalog: new TraceLoomSDK({ serviceName: 'catalog-service', collectorUrl, flushIntervalMs: 350 }),
    checkout: new TraceLoomSDK({ serviceName: 'checkout-service', collectorUrl, flushIntervalMs: 350 }),
    inventoryDb: new TraceLoomSDK({ serviceName: 'inventory-db', collectorUrl, flushIntervalMs: 350 }),
  };

  // 5. inventory-db (port 5005)
  const dbApp = express();
  dbApp.use(express.json());
  dbApp.use(sdks.inventoryDb.expressMiddleware());
  dbApp.post('/reserve', async (req, res) => {
    const locked = Boolean(chaosState.dbRowLock);
    const result = await sdks.inventoryDb.withSpan(
      locked ? 'POSTGRES LOCK_INVENTORY' : 'POSTGRES UPDATE inventory',
      'CLIENT',
      {
        'db.system': 'postgresql',
        'db.operation': locked ? 'LOCK_INVENTORY' : 'UPDATE',
        'db.statement': 'UPDATE inventory SET reserved = reserved + $1 WHERE sku = $2',
        ...(locked ? { 'chaos.fault': 'DB_ROW_LOCK' } : {}),
      },
      async () => {
        await sleep(locked ? jitter(360, 520) : jitter(6, 16));
        return { reserved: true, locked };
      }
    );
    res.json(result);
  });

  // 4. checkout-service (port 5004)
  const checkoutApp = express();
  checkoutApp.use(express.json());
  checkoutApp.use(sdks.checkout.expressMiddleware());
  checkoutApp.post('/process', async (req, res) => {
    try {
      // Reserve stock in inventory-db via W3C traceparent propagation
      await sdks.checkout.withSpan(
        'HTTP POST inventory-db/reserve',
        'CLIENT',
        { 'peer.service': 'inventory-db' },
        async () => {
          const r = await fetch('http://localhost:5005/reserve', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...sdks.checkout.getPropagationHeaders(),
            },
            body: JSON.stringify(req.body || {}),
          });
          if (!r.ok) throw new Error(`inventory-db HTTP ${r.status}`);
          return r.json();
        }
      );

      // Payment charge with optional 503 Retry Storm chaos
      const failStorm = Boolean(chaosState.payment503);
      const maxAttempts = failStorm ? 3 : 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await sdks.checkout.withSpan(
            `payment.charge (attempt ${attempt})`,
            'CLIENT',
            {
              'payment.provider': 'stripe',
              'retry.attempt': attempt,
              ...(failStorm ? { 'chaos.fault': 'PAYMENT_503_RETRY_STORM' } : {}),
            },
            async () => {
              await sleep(jitter(12, 26));
              if (failStorm) {
                const err = new Error(`Upstream Stripe 503 Service Unavailable (attempt ${attempt}/3)`);
                err.statusCode = 503;
                throw err;
              }
            }
          );
          break;
        } catch (err) {
          if (attempt < maxAttempts) {
            await sdks.checkout.withSpan(
              `backoff.sleep (${attempt * 45}ms)`,
              'INTERNAL',
              { 'retry.backoff_ms': attempt * 45 },
              () => sleep(attempt * 45)
            );
          } else {
            return res.status(503).json({ error: err.message });
          }
        }
      }

      return res.json({ status: 'charged', orderId: req.body?.orderId || 'ord-1' });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 3. catalog-service (port 5003)
  const catalogApp = express();
  catalogApp.use(express.json());
  catalogApp.use(sdks.catalog.expressMiddleware());
  catalogApp.get('/items', async (req, res) => {
    if (chaosState.nPlusOne) {
      // N+1 Query Storm: 35 sequential DB calls producing staircase Flamegraph
      const items = [];
      for (let i = 1; i <= 35; i++) {
        const row = await sdks.catalog.withSpan(
          'SELECT product_prices WHERE id = ?',
          'CLIENT',
          {
            'db.system': 'postgresql',
            'db.operation': 'N_PLUS_ONE_PRICE_LOOKUP',
            'db.item_index': i,
            'chaos.fault': 'N_PLUS_ONE_STORM',
          },
          async () => {
            await sleep(jitter(4, 9));
            return { sku: `SKU-${i}`, price: 19.99 + i };
          }
        );
        items.push(row);
      }
      return res.json({ mode: 'n+1', count: items.length });
    }

    await sdks.catalog.withSpan(
      'SELECT products WHERE id IN (...)',
      'CLIENT',
      {
        'db.system': 'postgresql',
        'db.operation': 'BATCH_SELECT',
      },
      () => sleep(jitter(7, 15))
    );

    return res.json({ mode: 'batched', count: 35 });
  });

  // 2. auth-service (port 5002)
  const authApp = express();
  authApp.use(express.json());
  authApp.use(sdks.auth.expressMiddleware());
  authApp.post('/verify', async (req, res) => {
    await sdks.auth.withSpan(
      'redis.get session_token',
      'CLIENT',
      { 'db.system': 'redis', 'db.operation': 'GET' },
      () => sleep(jitter(2, 6))
    );
    await sdks.auth.withSpan(
      'jwt.verify_rs256',
      'INTERNAL',
      { 'auth.scheme': 'Bearer' },
      () => sleep(jitter(2, 5))
    );
    res.json({ authenticated: true, userId: 'usr_demo_42' });
  });

  // 1. api-gateway (port 5001)
  const gatewayApp = express();
  gatewayApp.use(express.json());
  gatewayApp.use(sdks.gateway.expressMiddleware());

  gatewayApp.get('/checkout', async (req, res) => {
    try {
      if (chaosState.cpuStall) {
        await sdks.gateway.withSpan(
          'v8.json_schema_compile (CPU stall)',
          'INTERNAL',
          { 'chaos.fault': 'EVENT_LOOP_STALL' },
          async () => {
            const end = Date.now() + 180;
            while (Date.now() < end) {
              // Intentional event-loop CPU stall
            }
          }
        );
      }

      // Parallel auth + catalog fan-out
      await Promise.all([
        sdks.gateway.withSpan('HTTP POST auth-service/verify', 'CLIENT', { 'peer.service': 'auth-service' }, async () => {
          const r = await fetch('http://localhost:5002/verify', {
            method: 'POST',
            headers: { ...sdks.gateway.getPropagationHeaders() },
          });
          if (!r.ok) throw new Error(`auth HTTP ${r.status}`);
        }),
        sdks.gateway.withSpan('HTTP GET catalog-service/items', 'CLIENT', { 'peer.service': 'catalog-service' }, async () => {
          const r = await fetch('http://localhost:5003/items', {
            headers: { ...sdks.gateway.getPropagationHeaders() },
          });
          if (!r.ok) throw new Error(`catalog HTTP ${r.status}`);
        }),
      ]);

      // Sequential checkout -> inventory-db + payment
      const checkoutStatus = await sdks.gateway.withSpan(
        'HTTP POST checkout-service/process',
        'CLIENT',
        { 'peer.service': 'checkout-service' },
        async () => {
          const r = await fetch('http://localhost:5004/process', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...sdks.gateway.getPropagationHeaders(),
            },
            body: JSON.stringify({ orderId: `ord-${Date.now()}` }),
          });
          return r.status;
        }
      );

      if (checkoutStatus >= 500) {
        return res.status(503).json({ ok: false, upstreamStatus: checkoutStatus });
      }
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  return {
    sdks,
    apps: [
      { name: 'api-gateway', port: 5001, app: gatewayApp },
      { name: 'auth-service', port: 5002, app: authApp },
      { name: 'catalog-service', port: 5003, app: catalogApp },
      { name: 'checkout-service', port: 5004, app: checkoutApp },
      { name: 'inventory-db', port: 5005, app: dbApp },
    ],
  };
}
