import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTelemetryStore } from '../store/useTelemetryStore.js';
import { formatUs } from '../canvas/flamegraphEngine.js';
import FlamegraphViewer from './FlamegraphViewer.jsx';

const BADGE_STYLE = {
  NEW_N_PLUS_1: 'bg-[#ef4444]/15 text-[#ef4444] border-[#ef4444]/40',
  REGRESSED: 'bg-[#f59e0b]/15 text-[#fbbf24] border-[#f59e0b]/40',
  IMPROVED: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30',
  UNCHANGED: 'bg-[#181b22] text-[#6b7280] border-[#22252e]',
};

export default function TraceDiffView() {
  const { diffResult, diffLoading, diffError, traces, compareWithP50, setScreen } =
    useTelemetryStore();

  if (diffLoading) {
    return (
      <div className="h-full flex items-center justify-center text-xs font-mono text-[#8b93a5]">
        Aligning spans against P50 baseline...
      </div>
    );
  }

  if (diffError || !diffResult) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2.5 p-4">
        <div className="text-xs text-[#8b93a5]">
          {diffError || 'Select any trace row and click Diff to compare against its P50 baseline.'}
        </div>
        <button
          onClick={() => setScreen('heatmap')}
          className="px-2.5 py-1 rounded border border-[#22252e] bg-[#111318] hover:bg-[#181b22] text-xs text-[#d8dee9]"
        >
          Back to Heatmap
        </button>
      </div>
    );
  }

  const {
    baselineSummary,
    targetSummary,
    targetFlamegraph,
    diffs,
    diffByKey,
    durationRegressions,
    callCountRegressions,
  } = diffResult;

  const totalDeltaUs = targetSummary.durationUs - baselineSummary.durationUs;

  const syntheticDetail = {
    summary: targetSummary,
    flamegraph: targetFlamegraph,
    criticalPath: { serviceBreakdown: [] },
  };

  return (
    <div className="h-full flex flex-col overflow-hidden bg-[#0c0d10]">
      <div className="px-3 py-2 border-b border-[#22252e] bg-[#111318] flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3">
          <button
            onClick={() => setScreen('heatmap')}
            className="flex items-center gap-1 px-2 py-1 rounded border border-[#22252e] bg-[#0c0d10] hover:bg-[#161922] text-xs text-[#d8dee9]"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back
          </button>
          <div className="text-xs">
            <span className="font-semibold text-[#eceff4]">Baseline vs. Target</span>
            <span className="ml-2 font-mono text-[#8b93a5]">
              {targetSummary.rootService} {targetSummary.rootOperation}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3 text-xs font-mono tabular-nums">
          {traces?.length > 0 && (
            <select
              value={targetSummary.traceId}
              onChange={(e) => compareWithP50(e.target.value)}
              className="h-7 max-w-[210px] rounded border border-[#22252e] bg-[#0c0d10] px-2 font-mono text-[11px] text-[#d8dee9] focus:outline-none"
            >
              {traces.slice(0, 25).map((t) => (
                <option key={t.traceId} value={t.traceId}>
                  Target: {t.traceId.slice(0, 8)} · {(t.durationUs / 1000).toFixed(1)}ms
                </option>
              ))}
            </select>
          )}
          <span className="text-[#8b93a5]">
            P50 <strong className="text-[#d8dee9]">{formatUs(baselineSummary.durationUs)}</strong> ({baselineSummary.spanCount} spans)
          </span>
          <span className="text-[#8b93a5]">
            Target <strong className="text-[#eceff4]">{formatUs(targetSummary.durationUs)}</strong> ({targetSummary.spanCount} spans)
          </span>
          <span
            className={`px-2 py-0.5 rounded border font-semibold ${
              totalDeltaUs > 0
                ? 'border-[#ef4444]/40 bg-[#ef4444]/10 text-[#ef4444]'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
            }`}
          >
            {totalDeltaUs >= 0 ? '+' : ''}
            {formatUs(totalDeltaUs)}
          </span>
        </div>
      </div>

      {/* Duration vs Call-Count Regression Summary */}
      <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#22252e] border-b border-[#22252e] bg-[#111318] shrink-0">
        <div className="px-4 py-2.5">
          <div className="text-[10px] font-mono uppercase tracking-wider text-[#8b93a5] mb-1.5">
            Duration Regressions
          </div>
          {durationRegressions.length === 0 ? (
            <div className="text-[11px] font-mono text-[#6b7280]">None</div>
          ) : (
            durationRegressions.map((d) => (
              <div key={d.key} className="flex items-center justify-between text-[11px] font-mono py-0.5">
                <span className="text-[#d8dee9] truncate pr-2">
                  {d.serviceName} · {d.operationName}
                </span>
                <span className="text-[#ef4444] shrink-0">+{formatUs(d.deltaTotalUs)}</span>
              </div>
            ))
          )}
        </div>

        <div className="px-4 py-2.5">
          <div className="text-[10px] font-mono uppercase tracking-wider text-[#8b93a5] mb-1.5">
            Call-Count / N+1 Regressions
          </div>
          {callCountRegressions.length === 0 ? (
            <div className="text-[11px] font-mono text-[#6b7280]">None</div>
          ) : (
            callCountRegressions.map((d) => (
              <div key={d.key} className="flex items-center justify-between text-[11px] font-mono py-0.5">
                <span className="text-[#d8dee9] truncate pr-2">
                  {d.serviceName} · {d.operationName}
                </span>
                <span className="text-[#ef4444] shrink-0">
                  {d.baselineCount} → {d.targetCount} (×{d.callMultiplier})
                </span>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="h-[52%] min-h-[180px] border-b border-[#22252e]">
          <FlamegraphViewer overrideTraceDetail={syntheticDetail} diffByKey={diffByKey} />
        </div>

        <div className="flex-1 overflow-y-auto bg-[#0c0d10]">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-[#111318] border-b border-[#22252e] text-[10px] font-medium uppercase tracking-wider text-[#6b7280]">
              <tr>
                <th className="px-4 py-1.5">Class</th>
                <th className="px-3 py-1.5">Service · Operation (Depth)</th>
                <th className="px-3 py-1.5 text-right">Calls</th>
                <th className="px-3 py-1.5 text-right">Base</th>
                <th className="px-3 py-1.5 text-right">Target</th>
                <th className="px-4 py-1.5 text-right">Delta</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1c1f27] font-mono text-[11px]">
              {diffs.map((d) => (
                <tr key={d.key} className="hover:bg-[#161922]">
                  <td className="px-4 py-1.5">
                    <span className={`px-1.5 py-0.5 rounded border text-[10px] ${BADGE_STYLE[d.classification]}`}>
                      {d.classification === 'NEW_N_PLUS_1'
                        ? `N+1 ×${d.callMultiplier}`
                        : d.classification}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 text-[#d8dee9]">
                    {d.serviceName} · <span className="text-[#8b93a5]">{d.operationName}</span>{' '}
                    <span className="text-[#6b7280]">(d{d.depth})</span>
                  </td>
                  <td className="px-3 py-1.5 text-right text-[#8b93a5]">
                    {d.baselineCount} → {d.targetCount}
                  </td>
                  <td className="px-3 py-1.5 text-right text-[#6b7280]">
                    {formatUs(d.baselineTotalUs)}
                  </td>
                  <td className="px-3 py-1.5 text-right text-[#d8dee9]">
                    {formatUs(d.targetTotalUs)}
                  </td>
                  <td
                    className={`px-4 py-1.5 text-right font-semibold ${
                      d.deltaTotalUs > 0 ? 'text-[#ef4444]' : 'text-emerald-400'
                    }`}
                  >
                    {d.deltaTotalUs >= 0 ? '+' : ''}
                    {formatUs(d.deltaTotalUs)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
