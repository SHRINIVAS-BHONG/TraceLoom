import { sampleLatencyMs, pickAmbientFault } from '../ambientProfile.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Executes simulated microservice work using the exact Box-Muller log-normal
 * latency distribution + ~2.2% organic ambient fault profile + correlated SDK logs.
 */
export async function runRealisticWork(
  sdk,
  {
    service,
    operation,
    kind = 'INTERNAL',
    medianMs,
    sigma = 0.44,
    chaosExtraMs = 0,
    attributes = {},
    skipFaultCheck = false,
  }
) {
  return sdk.withSpan(operation, kind, { 'service.name': service, ...attributes }, async () => {
    const delayMs = sampleLatencyMs(medianMs, sigma) + chaosExtraMs;
    await sleep(delayMs);

    if (!skipFaultCheck) {
      const fault = pickAmbientFault(service, operation);
      if (fault) {
        sdk.log(fault.level, fault.message, { code: fault.code, stack: fault.stack });
        const err = new Error(fault.message);
        err.statusCode = fault.httpStatus;
        err.code = fault.code;
        err.stack = fault.stack;
        throw err;
      }
    }

    if (delayMs > 180) {
      sdk.log('WARN', `Slow operation detected (${delayMs.toFixed(1)}ms) in ${operation}`, {
        durationMs: Math.round(delayMs),
      });
    }
  });
}
