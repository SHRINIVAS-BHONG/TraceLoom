import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Check, Copy, GitCompare, X } from 'lucide-react';
import { useTelemetryStore } from '../store/useTelemetryStore.js';
import {
  getHeatmapPlotRect,
  renderLatencyHeatmap,
  yToMs,
} from '../canvas/heatmapEngine.js';

function MonochromeSparkline({ data = [], valueKey }) {
  if (!data || data.length < 2) return null;
  const vals = data.map((d) => Number(d[valueKey] || 0));
  const min = Math.min(...vals);
  const max = Math.max(...vals, min + 0.001);
  const w = 72;
  const h = 20;
  const pts = vals
    .map((v, idx) => {
      const x = (idx / (vals.length - 1)) * w;
      const y = h - ((v - min) / (max - min)) * (h - 4) - 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={w} height={h} className="overflow-visible shrink-0">
      <polyline fill="none" stroke="#64748b" strokeWidth="1" points={pts} />
    </svg>
  );
}

export function MetricsStrip({ kpis }) {
  const rps = kpis?.rps ?? 0;
  const sampledCount = kpis?.totalTraces ?? 0;
  const errorRate = kpis?.errorRate ?? 0;
  const errorCount = kpis?.errorCount ?? 0;
  const p50Ms = kpis?.p50Ms ?? 0;
  const p95Ms = kpis?.p95Ms ?? 0;
  const p99Ms = kpis?.p99Ms ?? 0;

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 divide-x divide-[#22252e] border-b border-[#22252e] bg-[#111318] shrink-0">
      {/* 1. Throughput */}
      <div className="px-4 py-2.5 flex items-end justify-between gap-2">
        <div>
          <span className="text-[11px] font-medium uppercase tracking-wider text-[#8b93a5]">
            Throughput
          </span>
          <div className="mt-1 flex items-baseline gap-1 font-mono tabular-nums">
            <span className="text-lg font-semibold tracking-tight text-[#eceff4]">
              {rps.toFixed(2)}
            </span>
            <span className="text-[11px] text-[#6b7280]">req/s</span>
          </div>
          <span className="text-[11px] font-mono text-[#6b7280]">{sampledCount} sampled</span>
        </div>
        <MonochromeSparkline data={kpis?.sparkline} valueKey="rps" />
      </div>

      {/* 2. Error rate */}
      <div className="px-4 py-2.5 flex flex-col justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-[#8b93a5]">
          Error rate
        </span>
        <div className="mt-1 flex items-baseline gap-1 font-mono tabular-nums">
          <span
            className={`text-lg font-semibold tracking-tight ${
              errorRate > 0 ? 'text-[#ef4444]' : 'text-[#eceff4]'
            }`}
          >
            {errorRate.toFixed(2)}%
          </span>
        </div>
        <span className="text-[11px] font-mono text-[#6b7280]">{errorCount} failed traces</span>
      </div>

      {/* 3. P95 latency */}
      <div className="px-4 py-2.5 flex flex-col justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-[#8b93a5]">
          P95 latency
        </span>
        <div className="mt-1 flex items-baseline gap-1 font-mono tabular-nums">
          <span className="text-lg font-semibold tracking-tight text-[#eceff4]">
            {p95Ms.toFixed(1)}
          </span>
          <span className="text-[11px] text-[#6b7280]">ms</span>
        </div>
        <span className="text-[11px] font-mono text-[#6b7280]">P50 {p50Ms.toFixed(1)} ms</span>
      </div>

      {/* 4. P99 latency */}
      <div className="px-4 py-2.5 flex flex-col justify-between">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wider text-[#8b93a5]">
            P99 latency
          </span>
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              p99Ms < 400 ? 'bg-emerald-500' : 'bg-[#ef4444]'
            }`}
          />
        </div>
        <div className="mt-1 flex items-baseline gap-1 font-mono tabular-nums">
          <span
            className={`text-lg font-semibold tracking-tight ${
              p99Ms >= 400 ? 'text-[#f59e0b]' : 'text-[#eceff4]'
            }`}
          >
            {p99Ms.toFixed(1)}
          </span>
          <span className="text-[11px] text-[#6b7280]">ms</span>
        </div>
        <span className="text-[11px] font-mono text-[#6b7280]">SLO target 400 ms</span>
      </div>
    </div>
  );
}

export default function LatencyHeatmap() {
  const {
    kpis,
    heatmap,
    traces,
    attributeBreakdown,
    brushBox,
    setBrushBox,
    serviceFilter,
    inspectTrace,
    compareWithP50,
  } = useTelemetryStore();

  const canvasRef = useRef(null);
  const tableParentRef = useRef(null);
  const tooltipRef = useRef(null);
  const hoverPosRef = useRef(null);
  const [dragBrush, setDragBrush] = useState(null);
  const [copiedId, setCopiedId] = useState(null);

  const cellLookup = useMemo(() => {
    const map = new Map();
    if (heatmap?.cells) {
      for (const c of heatmap.cells) {
        map.set(`${c.t}:${c.y}`, c);
      }
    }
    return map;
  }, [heatmap]);

  useEffect(() => {
    renderLatencyHeatmap(canvasRef.current, heatmap, dragBrush, brushBox, hoverPosRef.current);
  }, [heatmap, dragBrush, brushBox]);

  useEffect(() => {
    const onResize = () =>
      renderLatencyHeatmap(canvasRef.current, heatmap, dragBrush, brushBox, hoverPosRef.current);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [heatmap, dragBrush, brushBox]);

  const rowVirtualizer = useVirtualizer({
    count: traces.length,
    getScrollElement: () => tableParentRef.current,
    estimateSize: () => 35,
    overscan: 14,
  });

  const handleMouseDown = (e) => {
    if (!canvasRef.current || !heatmap) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    setDragBrush({ x1: x, y1: y, x2: x, y2: y });
  };

  const handleMouseMove = (e) => {
    if (!canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    hoverPosRef.current = { x, y };

    if (dragBrush) {
      setDragBrush((b) => (b ? { ...b, x2: x, y2: y } : null));
    } else {
      renderLatencyHeatmap(canvasRef.current, heatmap, null, brushBox, hoverPosRef.current);
    }

    const tip = tooltipRef.current;
    if (tip && heatmap) {
      const plot = getHeatmapPlotRect(rect.width, rect.height);
      if (x >= plot.x && x <= plot.x + plot.w && y >= plot.y && y <= plot.y + plot.h) {
        const tRatio = (x - plot.x) / plot.w;
        const yRatio = 1 - (y - plot.y) / plot.h;
        const tBucket = Math.min(heatmap.timeBuckets - 1, Math.max(0, Math.floor(tRatio * heatmap.timeBuckets)));
        const yBucket = Math.min(heatmap.latencyBuckets - 1, Math.max(0, Math.floor(yRatio * heatmap.latencyBuckets)));
        const cell = cellLookup.get(`${tBucket}:${yBucket}`);

        const minMs = heatmap.minMs ?? 0;
        const maxMs = heatmap.maxMs ?? 500;
        const bucketMsLow = minMs + ((maxMs - minMs) * yBucket) / heatmap.latencyBuckets;
        const bucketMsHigh = minMs + ((maxMs - minMs) * (yBucket + 1)) / heatmap.latencyBuckets;
        const ts = heatmap.startMs + (heatmap.endMs - heatmap.startMs) * tRatio;
        const timeStr = new Date(ts).toLocaleTimeString([], {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });

        tip.style.display = 'block';
        tip.style.transform = `translate3d(${Math.min(rect.width - 210, x + 12)}px, ${Math.max(4, y - 28)}px, 0)`;
        tip.textContent = `${timeStr} · ${Math.round(bucketMsLow)}–${Math.round(bucketMsHigh)}ms · ${cell?.count || 0} traces`;
      } else {
        tip.style.display = 'none';
      }
    }
  };

  const handleMouseUp = () => {
    if (!dragBrush || !canvasRef.current || !heatmap) {
      setDragBrush(null);
      return;
    }
    const rect = canvasRef.current.getBoundingClientRect();
    const plot = getHeatmapPlotRect(rect.width, rect.height);
    const rx1 = Math.max(plot.x, Math.min(plot.x + plot.w, Math.min(dragBrush.x1, dragBrush.x2)));
    const rx2 = Math.max(plot.x, Math.min(plot.x + plot.w, Math.max(dragBrush.x1, dragBrush.x2)));
    const ry1 = Math.max(plot.y, Math.min(plot.y + plot.h, Math.min(dragBrush.y1, dragBrush.y2)));
    const ry2 = Math.max(plot.y, Math.min(plot.y + plot.h, Math.max(dragBrush.y1, dragBrush.y2)));

    setDragBrush(null);
    if (rx2 - rx1 < 6 || ry2 - ry1 < 6) return;

    const minMsBound = heatmap.minMs ?? 0;
    const maxMsBound = heatmap.maxMs ?? 500;
    const spanMs = heatmap.endMs - heatmap.startMs;
    const startMs = heatmap.startMs + ((rx1 - plot.x) / plot.w) * spanMs;
    const endMs = heatmap.startMs + ((rx2 - plot.x) / plot.w) * spanMs;
    const maxMs = yToMs(ry1, plot.h, minMsBound, maxMsBound);
    const minMs = yToMs(ry2, plot.h, minMsBound, maxMsBound);

    setBrushBox({
      startMs,
      endMs,
      minMs: Math.min(minMs, maxMs),
      maxMs: Math.max(minMs, maxMs),
    });
  };

  const handleMouseLeave = () => {
    hoverPosRef.current = null;
    if (tooltipRef.current) tooltipRef.current.style.display = 'none';
    if (dragBrush) {
      handleMouseUp();
    } else {
      renderLatencyHeatmap(canvasRef.current, heatmap, null, brushBox, null);
    }
  };

  const maxTraceMs = Math.max(100, ...traces.map((t) => (t.durationUs || 0) / 1000));

  return (
    <div className="h-full flex flex-col overflow-hidden bg-[#0c0d10]">
      {/* B. Hairline Split Metrics Strip */}
      <MetricsStrip kpis={kpis} />

      {/* C. Precision Latency Heatmap (Edge-to-Edge) */}
      <div className="border-b border-[#22252e] bg-[#0c0d10] flex flex-col shrink-0">
        <div className="h-8 px-4 border-b border-[#1c1f27] flex items-center justify-between text-xs">
          <div className="flex items-center gap-3">
            <span className="font-medium text-[#d8dee9]">Latency Distribution</span>
            {brushBox && (
              <button
                onClick={() => setBrushBox(null)}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-[#3b82f6]/50 bg-[#3b82f6]/10 text-[#93c5fd] text-[11px] font-mono hover:bg-[#3b82f6]/20"
              >
                <X className="w-3 h-3" />
                {Math.round(brushBox.minMs)}–{Math.round(brushBox.maxMs)}ms
              </button>
            )}
          </div>

          {/* Density Legend */}
          <div className="flex items-center gap-1.5 text-[10px] font-mono text-[#6b7280]">
            <span>Low</span>
            <span className="w-2.5 h-2.5 rounded-[1px] bg-[#1e293b]" />
            <span className="w-2.5 h-2.5 rounded-[1px] bg-[#1d4ed8]" />
            <span className="w-2.5 h-2.5 rounded-[1px] bg-[#3b82f6]" />
            <span className="w-2.5 h-2.5 rounded-[1px] bg-[#60a5fa]" />
            <span>High</span>
          </div>
        </div>

        <div className="h-[192px] w-full relative">
          <canvas
            ref={canvasRef}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseLeave}
            className="w-full h-full block cursor-crosshair"
          />
          <div
            ref={tooltipRef}
            style={{ display: 'none' }}
            className="pointer-events-none absolute top-0 left-0 z-20 rounded border border-[#22252e] bg-[#111318]/95 px-2 py-1 font-mono text-[10px] text-[#e4e7ec] shadow-lg whitespace-nowrap"
          />
        </div>

        {brushBox && attributeBreakdown.length > 0 && (
          <div className="px-4 py-1.5 border-t border-[#1c1f27] bg-[#111318] flex flex-wrap items-center gap-2 text-[11px]">
            <span className="text-[#8b93a5] font-medium">
              Isolated ({traces.length}):
            </span>
            {attributeBreakdown.map((attr) => (
              <span
                key={attr.label}
                className="px-1.5 py-0.5 rounded border border-[#22252e] bg-[#0c0d10] font-mono text-[#d8dee9]"
              >
                {attr.label}{' '}
                <span className="text-[#3b82f6]">
                  · {Math.round(attr.selectedPct)}% vs {attr.baselinePct}% base
                </span>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* D. High-Density Trace Table (Edge-to-Edge, Clickable Rows) */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#0c0d10]">
        <div className="h-7 shrink-0 grid grid-cols-12 items-center px-4 border-b border-[#22252e] bg-[#111318] text-[10px] font-medium uppercase tracking-wider text-[#6b7280]">
          <div className="col-span-2">Trace ID</div>
          <div className="col-span-4">Service &amp; Operation</div>
          <div className="col-span-1">Status</div>
          <div className="col-span-1 text-right">Spans</div>
          <div className="col-span-3 pl-4 text-right">Duration</div>
          <div className="col-span-1" />
        </div>

        <div ref={tableParentRef} className="flex-1 overflow-y-auto">
          {traces.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs font-mono text-[#6b7280]">
              No matching traces in selected filter window.
            </div>
          ) : (
            <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const t = traces[vRow.index];
                const durationMs = (t.durationUs || 0) / 1000;
                const pct = Math.min(100, Math.max(2, (durationMs / maxTraceMs) * 100));
                const barColor = t.hasError
                  ? 'bg-[#ef4444]'
                  : durationMs > 300
                  ? 'bg-[#f59e0b]'
                  : 'bg-[#3b82f6]/85';

                const matchedSubCount =
                  serviceFilter !== 'ALL' && t.serviceSpanCounts?.[serviceFilter]
                    ? t.serviceSpanCounts[serviceFilter]
                    : null;

                return (
                  <div
                    key={t.traceId}
                    onClick={() => inspectTrace(t.traceId)}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    className="group grid grid-cols-12 items-center px-4 border-b border-[#1c1f27] hover:bg-[#161922] cursor-pointer transition-colors text-[12px]"
                  >
                    <div className="col-span-2 font-mono text-[#8b93a5] tabular-nums truncate pr-2">
                      {t.traceId.slice(0, 12)}
                    </div>

                    <div className="col-span-4 truncate pr-2">
                      <span className="font-medium text-[#d8dee9]">{t.rootService}</span>
                      {serviceFilter !== 'ALL' && t.rootService !== serviceFilter && (
                        <span className="text-[#6b7280] mx-1">→ {serviceFilter}</span>
                      )}
                      <span className="ml-2 font-mono text-[11px] text-[#8b93a5]">
                        {t.rootOperation}
                      </span>
                    </div>

                    <div className="col-span-1 font-mono text-[11px]">
                      <span className="inline-flex items-center gap-1.5 text-[#9ca3af]">
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            t.hasError ? 'bg-[#ef4444]' : 'bg-emerald-500'
                          }`}
                        />
                        {t.httpStatus || (t.hasError ? 503 : 200)}
                      </span>
                    </div>

                    <div className="col-span-1 text-right font-mono tabular-nums text-[11px] text-[#8b93a5] truncate">
                      {t.spanCount}
                      {matchedSubCount ? (
                        <span className="text-[#6b7280]"> ({matchedSubCount})</span>
                      ) : null}
                    </div>

                    <div className="col-span-3 pl-4 flex items-center gap-3">
                      <div className="h-[3px] flex-1 bg-[#1e222b] overflow-hidden">
                        <div className={`h-full ${barColor}`} style={{ width: `${pct}%` }} />
                      </div>
                      <span className="w-16 text-right font-mono tabular-nums text-[#d8dee9]">
                        {durationMs.toFixed(1)} ms
                      </span>
                    </div>

                    <div className="col-span-1 flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          compareWithP50(t.traceId);
                        }}
                        title="Compare vs P50 baseline"
                        className="p-1 rounded border border-[#22252e] bg-[#181b22] text-[#8b93a5] hover:text-[#eceff4]"
                      >
                        <GitCompare className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigator.clipboard?.writeText(t.traceId);
                          setCopiedId(t.traceId);
                          setTimeout(() => setCopiedId(null), 1200);
                        }}
                        title="Copy Trace ID"
                        className="p-1 rounded border border-[#22252e] bg-[#181b22] text-[#8b93a5] hover:text-[#eceff4]"
                      >
                        {copiedId === t.traceId ? (
                          <Check className="w-3 h-3 text-emerald-500" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
