import React from 'react';
import { ChevronDown, ChevronUp, RotateCcw } from 'lucide-react';
import { useTelemetryStore } from '../store/useTelemetryStore.js';

export default function ChaosHealthBar() {
  const {
    collectorHealth,
    chaosDrawerOpen,
    setChaosDrawerOpen,
    chaosState,
    updateChaosScenario,
  } = useTelemetryStore();

  const rb = collectorHealth?.ringBuffer || {
    fillPct: 0,
    droppedTotal: 0,
    spansPerSec: 0,
  };
  const ts = collectorHealth?.tailSampler || {
    sampledTracesTotal: 0,
    droppedHealthyTracesTotal: 0,
  };
  const alerts = collectorHealth?.sloAlerts || [];

  const totalSeen = ts.sampledTracesTotal + ts.droppedHealthyTracesTotal;
  const keptPct = totalSeen > 0 ? ((ts.sampledTracesTotal / totalSeen) * 100).toFixed(1) : '0.0';

  const hasActiveChaos =
    Boolean(chaosState.dbRowLock) ||
    Boolean(chaosState.nPlusOne) ||
    Boolean(chaosState.payment503) ||
    Boolean(chaosState.cpuStall) ||
    Boolean(chaosState.burstStress);

  const scenarios = [
    {
      key: 'dbRowLock',
      label: 'DB Row Lock (+350ms)',
      active: chaosState.dbRowLock,
      desc: 'Injects lock contention on inventory-db queries.',
    },
    {
      key: 'nPlusOne',
      label: 'N+1 Query Storm (35x)',
      active: chaosState.nPlusOne,
      desc: 'Replaces batched catalog lookup with 35 sequential queries.',
    },
    {
      key: 'payment503',
      label: 'Payment 503 Retry Storm',
      active: chaosState.payment503,
      desc: 'Fails checkout payment with 3x exponential retries.',
    },
    {
      key: 'cpuStall',
      label: 'CPU Event-Loop Stall',
      active: chaosState.cpuStall,
      desc: 'Blocks api-gateway event loop for 180ms.',
    },
  ];

  return (
    <footer className="shrink-0 border-t border-[#22252e] bg-[#111318]">
      {chaosDrawerOpen && (
        <div className="p-3 border-b border-[#22252e] bg-[#0c0d10] space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <span className="text-xs font-semibold text-[#eceff4]">
                Chaos Fault Injection
              </span>
              <span className="text-[11px] font-mono text-[#6b7280]">
                api-gateway · auth-service · catalog-service · checkout-service · inventory-db
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() => updateChaosScenario({ burstStress: true })}
                className={`px-2.5 py-1 rounded border text-[11px] font-mono transition-colors ${
                  chaosState.burstStress
                    ? 'border-[#ef4444] bg-[#ef4444]/15 text-[#ef4444]'
                    : 'border-[#22252e] bg-[#111318] text-[#d8dee9] hover:border-[#f59e0b]/60'
                }`}
              >
                Burst 15k+ spans/s
              </button>

              <button
                onClick={() => updateChaosScenario({ resetAll: true })}
                className="flex items-center gap-1 px-2.5 py-1 rounded border border-[#22252e] bg-[#111318] hover:bg-[#181b22] text-[11px] text-[#d8dee9]"
              >
                <RotateCcw className="w-3 h-3" /> Reset All
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            {scenarios.map((sc) => (
              <button
                key={sc.key}
                onClick={() => updateChaosScenario({ [sc.key]: !sc.active })}
                className={`text-left rounded border p-2.5 transition-colors ${
                  sc.active
                    ? 'border-[#f59e0b]/70 bg-[#f59e0b]/10 text-[#eceff4]'
                    : 'border-[#22252e] bg-[#111318] hover:bg-[#161922] text-[#d8dee9]'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">{sc.label}</span>
                  <span
                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                      sc.active
                        ? 'bg-[#f59e0b]/20 text-[#f59e0b]'
                        : 'bg-[#181b22] text-[#6b7280]'
                    }`}
                  >
                    {sc.active ? 'ACTIVE' : 'OFF'}
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-[#8b93a5]">{sc.desc}</div>
              </button>
            ))}
          </div>

          {alerts.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {alerts.map((al, idx) => (
                <span
                  key={idx}
                  className="px-2 py-0.5 rounded border border-[#ef4444]/40 bg-[#ef4444]/10 text-[#ef4444] font-mono text-[11px]"
                >
                  {al.message}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 28px Quiet Status Footer */}
      <div className="h-7 px-3 flex items-center justify-between text-[11px] font-mono text-[#8b93a5]">
        <div className="flex items-center gap-2 truncate">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              rb.fillPct > 80 || rb.droppedTotal > 0 ? 'bg-amber-400' : 'bg-emerald-500'
            }`}
          />
          <span className="text-[#d8dee9]">
            Collector {rb.fillPct > 85 ? 'shedding' : 'healthy'}
          </span>
          <span className="text-[#4b5563]">·</span>
          <span>Ingest {rb.spansPerSec} spans/s</span>
          <span className="text-[#4b5563]">·</span>
          <span>
            Ring buffer {rb.fillPct}% ({rb.droppedTotal} dropped)
          </span>
          <span className="text-[#4b5563] hidden sm:inline">·</span>
          <span className="hidden sm:inline">Tail-sample {keptPct}% kept</span>
        </div>

        <button
          onClick={() => setChaosDrawerOpen(!chaosDrawerOpen)}
          className={`px-2 py-0.5 rounded border text-[11px] font-sans flex items-center gap-1 transition-colors ${
            hasActiveChaos
              ? 'border-[#f59e0b]/60 bg-[#f59e0b]/10 text-[#f59e0b]'
              : 'border-[#22252e] bg-[#0c0d10] text-[#8b93a5] hover:text-[#e4e7ec] hover:bg-[#161922]'
          }`}
        >
          <span>Chaos Lab</span>
          {chaosDrawerOpen ? (
            <ChevronDown className="w-3 h-3" />
          ) : (
            <ChevronUp className="w-3 h-3" />
          )}
        </button>
      </div>
    </footer>
  );
}
