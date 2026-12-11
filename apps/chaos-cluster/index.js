import express from 'express';
import { createChaosCluster } from './services/createCluster.js';
import { startTrafficGenerator } from './trafficGenerator.js';

const COLLECTOR_URL = process.env.COLLECTOR_URL || 'http://localhost:4100';
const CONTROL_PORT = Number(process.env.CHAOS_CONTROL_PORT || 5010);

const chaosState = {
  normalLoad: true,
  dbRowLock: false,
  nPlusOne: false,
  payment503: false,
  cpuStall: false,
  rps: 20,
};

const { apps, sdks } = createChaosCluster({
  collectorUrl: COLLECTOR_URL,
  chaosState,
});

const servers = apps.map(({ name, port, app }) =>
  app.listen(port, () => {
    console.log(`[ChaosCluster] ${name} listening on :${port}`);
  })
);

// Control plane HTTP endpoint for toggling fault flags from the Observability Console
const controlApp = express();
controlApp.use(express.json());
controlApp.get('/scenarios', (req, res) => {
  res.json(chaosState);
});
controlApp.post('/scenarios', (req, res) => {
  const patch = req.body || {};
  if (patch.resetAll) {
    chaosState.dbRowLock = false;
    chaosState.nPlusOne = false;
    chaosState.payment503 = false;
    chaosState.cpuStall = false;
    chaosState.normalLoad = true;
    chaosState.rps = 20;
  } else {
    Object.assign(chaosState, patch);
  }
  console.log('[ChaosCluster] Updated scenarios:', chaosState);
  res.json(chaosState);
});

const controlServer = controlApp.listen(CONTROL_PORT, () => {
  console.log(`[ChaosCluster] Fault control API listening on :${CONTROL_PORT}`);
});

const generator = startTrafficGenerator({
  gatewayUrl: 'http://localhost:5001',
  chaosState,
});

const shutdown = async () => {
  generator.stop();
  await Promise.all(Object.values(sdks).map((s) => s.shutdown()));
  controlServer.close();
  servers.forEach((s) => s.close());
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
