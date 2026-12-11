import express from 'express';
import { TraceLoomSDK } from '@traceloom/sdk';
import { runRealisticWork } from '../src/middleware/ambientBehavior.js';
import { sampleLatencyMs } from '../src/ambientProfile.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    try {
      await runRealisticWork(sdks.inventoryDb, {
        service: 'inventory-db',
        operation: locked ? 'POSTGRES LOCK_INVENTORY' : 'POSTGRES UPDATE inventory',
        kind: 'CLIENT',
        medianMs: locked ? 410 : 12,
        sigma: locked ? 0.25 : 0.48,
        skipFaultCheck: locked,
        attributes: {
          'db.system': 'postgresql',
          'db.operation': locked ? 'LOCK_INVENTORY' : 'UPDATE',
          'db.statement': 'UPDATE inventory SET reserved = reserved + $1 WHERE sku = $2',
          ...(locked ? { 'chaos.fault': 'DB_ROW_LOCK' } : {}),
        },
      });
      res.json({ reserved: true, locked });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  dbApp.post('/restock', async (req, res) => {
    try {
      await runRealisticWork(sdks.inventoryDb, {
        service: 'inventory-db',
        operation: 'POSTGRES UPDATE inventory_restock',
        kind: 'CLIENT',
        medianMs: 12,
        attributes: {
          'db.system': 'postgresql',
          'db.operation': 'RESTOCK',
          'db.statement': 'UPDATE inventory SET available = available + $1 WHERE order_id = $2',
        },
      });
      res.json({ restocked: true });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  // 4. checkout-service (port 5004)
  const checkoutApp = express();
  checkoutApp.use(express.json());
  checkoutApp.use(sdks.checkout.expressMiddleware());
  checkoutApp.post('/process', async (req, res) => {
    try {
      sdks.checkout.log('INFO', `Starting checkout flow (orderId=${req.body?.orderId || 'ord-1'}, items=3)`);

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
          if (!r.ok) {
            const body = await r.json().catch(() => ({}));
            const err = new Error(body.error || `inventory-db HTTP ${r.status}`);
            err.statusCode = r.status;
            err.code = body.code || `HTTP_${r.status}`;
            throw err;
          }
        }
      );

      const failStorm = Boolean(chaosState.payment503);
      const maxAttempts = failStorm ? 3 : 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await runRealisticWork(sdks.checkout, {
            service: 'checkout-service',
            operation: `payment.charge (attempt ${attempt})`,
            kind: 'CLIENT',
            medianMs: 26,
            sigma: 0.48,
            skipFaultCheck: failStorm,
            attributes: {
              'payment.provider': 'stripe',
              'retry.attempt': attempt,
              ...(failStorm ? { 'chaos.fault': 'PAYMENT_503_RETRY_STORM' } : {}),
            },
          });

          if (failStorm) {
            const err = new Error(`Upstream Stripe 503 Service Unavailable (attempt ${attempt}/3)`);
            err.code = 'UPSTREAM_UNAVAILABLE';
            err.statusCode = 503;
            sdks.checkout.log('ERROR', err.message, { code: err.code });
            throw err;
          }
          break;
        } catch (err) {
          if (attempt < maxAttempts) {
            sdks.checkout.log('WARN', `payment.charge attempt ${attempt} failed; retrying after ${attempt * 45}ms backoff`);
            await sdks.checkout.withSpan(
              `backoff.sleep (${attempt * 45}ms)`,
              'INTERNAL',
              { 'retry.backoff_ms': attempt * 45 },
              () => sleep(attempt * 45)
            );
          } else {
            return res.status(err.statusCode || 503).json({ error: err.message, code: err.code });
          }
        }
      }

      return res.json({ status: 'charged', orderId: req.body?.orderId || 'ord-1' });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  checkoutApp.post('/refund', async (req, res) => {
    try {
      await runRealisticWork(sdks.checkout, {
        service: 'checkout-service',
        operation: 'payment.refund_intent',
        kind: 'CLIENT',
        medianMs: 28,
        attributes: { 'payment.provider': 'stripe', 'refund.reason': 'customer_request' },
      });

      await sdks.checkout.withSpan(
        'HTTP POST inventory-db/restock',
        'CLIENT',
        { 'peer.service': 'inventory-db' },
        async () => {
          const r = await fetch('http://localhost:5005/restock', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...sdks.checkout.getPropagationHeaders(),
            },
            body: JSON.stringify(req.body || {}),
          });
          if (!r.ok) {
            const err = new Error(`inventory-db HTTP ${r.status}`);
            err.statusCode = r.status;
            throw err;
          }
        }
      );
      res.json({ refunded: true });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  // 3. catalog-service (port 5003)
  const catalogApp = express();
  catalogApp.use(express.json());
  catalogApp.use(sdks.catalog.expressMiddleware());
  catalogApp.get('/items', async (req, res) => {
    try {
      if (chaosState.nPlusOne) {
        sdks.catalog.log('WARN', 'N+1 fallback path triggered for product price hydration (35 items)');
        for (let i = 1; i <= 35; i++) {
          await runRealisticWork(sdks.catalog, {
            service: 'catalog-service',
            operation: 'SELECT product_prices WHERE id = ?',
            kind: 'CLIENT',
            medianMs: 6,
            sigma: 0.3,
            skipFaultCheck: true,
            attributes: {
              'db.system': 'postgresql',
              'db.operation': 'N_PLUS_ONE_PRICE_LOOKUP',
              'db.item_index': i,
              'chaos.fault': 'N_PLUS_ONE_STORM',
            },
          });
        }
        return res.json({ mode: 'n+1', count: 35 });
      }

      await runRealisticWork(sdks.catalog, {
        service: 'catalog-service',
        operation: 'SELECT products WHERE id IN (...)',
        kind: 'CLIENT',
        medianMs: 12,
        attributes: { 'db.system': 'postgresql', 'db.operation': 'BATCH_SELECT' },
      });
      return res.json({ mode: 'batched', count: 35 });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  catalogApp.get('/search', async (req, res) => {
    try {
      await runRealisticWork(sdks.catalog, {
        service: 'catalog-service',
        operation: 'redis.get search_cache',
        kind: 'CLIENT',
        medianMs: 4,
        sigma: 0.35,
        skipFaultCheck: true,
        attributes: { 'db.system': 'redis', 'db.operation': 'GET', 'cache.hit': false },
      });
      await runRealisticWork(sdks.catalog, {
        service: 'catalog-service',
        operation: 'SELECT * FROM products WHERE tsv @@ plainto_tsquery($1)',
        kind: 'CLIENT',
        medianMs: 20,
        attributes: { 'db.system': 'postgresql', 'db.operation': 'FULLTEXT_SEARCH' },
      });
      res.json({ hits: 18 });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  // 2. auth-service (port 5002)
  const authApp = express();
  authApp.use(express.json());
  authApp.use(sdks.auth.expressMiddleware());
  authApp.post('/verify', async (req, res) => {
    try {
      await runRealisticWork(sdks.auth, {
        service: 'auth-service',
        operation: 'redis.get session_token',
        kind: 'CLIENT',
        medianMs: 5,
        attributes: { 'db.system': 'redis', 'db.operation': 'GET' },
      });
      await runRealisticWork(sdks.auth, {
        service: 'auth-service',
        operation: 'jwt.verify_rs256',
        kind: 'INTERNAL',
        medianMs: 3,
        skipFaultCheck: true,
        attributes: { 'auth.scheme': 'Bearer' },
      });
      res.json({ authenticated: true, userId: 'usr_demo_42' });
    } catch (err) {
      res.status(err.statusCode || 504).json({ error: err.message, code: err.code });
    }
  });

  authApp.get('/session', async (req, res) => {
    try {
      await runRealisticWork(sdks.auth, {
        service: 'auth-service',
        operation: 'redis.hgetall user_session',
        kind: 'CLIENT',
        medianMs: 6,
        attributes: { 'db.system': 'redis', 'db.operation': 'HGETALL' },
      });
      res.json({ active: true, ttlSec: 3600 });
    } catch (err) {
      res.status(err.statusCode || 504).json({ error: err.message, code: err.code });
    }
  });

  // 1. api-gateway (port 5001) — propagates downstream 5xx/4xx status codes faithfully
  const gatewayApp = express();
  gatewayApp.use(express.json());
  gatewayApp.use(sdks.gateway.expressMiddleware());

  async function callUpstream(operation, targetService, url, options = {}) {
    return sdks.gateway.withSpan(operation, 'CLIENT', { 'peer.service': targetService }, async () => {
      const r = await fetch(url, {
        ...options,
        headers: {
          ...(options.headers || {}),
          ...sdks.gateway.getPropagationHeaders(),
        },
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        const err = new Error(body.error || `${targetService} HTTP ${r.status}`);
        err.statusCode = r.status;
        err.code = body.code || `HTTP_${r.status}`;
        throw err;
      }
      return r;
    });
  }

  async function handleCheckout(req, res) {
    try {
      if (chaosState.cpuStall) {
        await sdks.gateway.withSpan(
          'v8.json_schema_compile (CPU stall)',
          'INTERNAL',
          { 'chaos.fault': 'EVENT_LOOP_STALL' },
          async () => {
            sdks.gateway.log('WARN', 'Event loop stall detected (>150ms synchronous frame)');
            const end = Date.now() + 180;
            while (Date.now() < end) {
              // Intentional event-loop CPU stall
            }
          }
        );
      }

      await Promise.all([
        callUpstream('HTTP POST auth-service/verify', 'auth-service', 'http://localhost:5002/verify', {
          method: 'POST',
        }),
        callUpstream('HTTP GET catalog-service/items', 'catalog-service', 'http://localhost:5003/items'),
      ]);

      await callUpstream(
        'HTTP POST checkout-service/process',
        'checkout-service',
        'http://localhost:5004/process',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: `ord-${Date.now()}` }),
        }
      );

      // Slight organic gateway serialization variance
      await sleep(sampleLatencyMs(3, 0.35, 0.005));
      return res.json({ ok: true });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  }

  gatewayApp.post('/checkout', handleCheckout);
  gatewayApp.get('/checkout', handleCheckout);

  gatewayApp.get('/catalog/search', async (req, res) => {
    try {
      await callUpstream('HTTP GET auth-service/session', 'auth-service', 'http://localhost:5002/session');
      await callUpstream('HTTP GET catalog-service/search', 'catalog-service', 'http://localhost:5003/search');
      res.json({ ok: true });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  gatewayApp.post('/orders/refund', async (req, res) => {
    try {
      await callUpstream('HTTP POST auth-service/verify', 'auth-service', 'http://localhost:5002/verify', {
        method: 'POST',
      });
      await callUpstream(
        'HTTP POST checkout-service/refund',
        'checkout-service',
        'http://localhost:5004/refund',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: `ord-rf-${Date.now()}` }),
        }
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  gatewayApp.get('/users/session', async (req, res) => {
    try {
      await callUpstream('HTTP GET auth-service/session', 'auth-service', 'http://localhost:5002/session');
      res.json({ ok: true });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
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
