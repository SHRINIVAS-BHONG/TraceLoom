import React, { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { formatUs } from '../canvas/flamegraphEngine.js';

function exportChromeTraceJson(flamegraph, traceId) {
  if (!flamegraph?.rows) return;
  const events = [];
  for (const row of flamegraph.rows) {
    for (const s of row) {
      events.push({
        name: `${s.serviceName}: ${s.operationName}`,
        cat: s.kind || 'SPAN',
        ph: 'X',
        ts: Math.round(s.startUs - flamegraph.minStartUs),
        dur: Math.round(s.durationUs),
        pid: 1,
        tid: s.visualRow ?? s.depth ?? 0,
        args: {
          spanId: s.spanId,
          parentSpanId: s.parentSpanId,
          statusCode: s.statusCode,
          selfTimeUs: s.selfTimeUs,
          ...(s.attributes || {}),
        },
      });
    }
  }
  const blob = new Blob([JSON.stringify({ traceEvents: events }, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `traceloom-${(traceId || 'trace').slice(0, 12)}.chrome.json`;
  a.click();
  URL.revokeObjectURL(url);
}

export default function SpanInspectorDrawer({
  span,
  flamegraph,
  traceId,
  logsBySpanId = {},
  onClose,
}) {
  const [activeTab, setActiveTab] = useState('attributes');

  const spanLogs = span ? logsBySpanId[span.spanId] || [] : [];

  useEffect(() => {
    if (span?.hasErrorLog || spanLogs.some((l) => l.level === 'ERROR')) {
      setActiveTab('logs');
    }
  }, [span?.spanId, span?.hasErrorLog, spanLogs]);

  if (!span) return null;

  const selfPct = Math.round((span.selfTimeUs / Math.max(1, span.durationUs)) * 100);
  const childPct = 100 - selfPct;
  const offsetUs = Math.max(0, span.startUs - (flamegraph?.minStartUs || span.startUs));
  const attrs = Object.entries(span.attributes || {});

  return (
    <aside className="w-[360px] shrink-0 border-l border-[#22252e] bg-[#111318] flex flex-col overflow-hidden">
      <div className="px-3.5 py-2.5 border-b border-[#22252e] flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] font-mono uppercase tracking-wider text-[#8b93a5]">
            {span.serviceName} · {span.kind}
          </div>
          <div className="text-xs font-semibold text-[#eceff4] truncate mt-0.5" title={span.operationName}>
            {span.operationName}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={() => exportChromeTraceJson(flamegraph, traceId)}
            title="Export Chrome DevTools Trace JSON"
            className="flex items-center gap-1 px-2 py-1 rounded border border-[#22252e] bg-[#0c0d10] hover:bg-[#161922] text-[10px] font-mono text-[#d8dee9]"
          >
            <Download className="w-3 h-3" /> Chrome JSON
          </button>
          <button onClick={onClose} className="p-1 text-[#6b7280] hover:text-[#eceff4] rounded">
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Timing Breakdown */}
      <div className="p-3.5 border-b border-[#22252e] space-y-2.5 shrink-0">
        <div className="rounded border border-[#22252e] bg-[#0c0d10] p-2.5 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-[#8b93a5]">Duration</span>
            <span className="font-mono font-semibold text-[#eceff4] tabular-nums">
              {formatUs(span.durationUs)}
            </span>
          </div>

          <div className="h-[3px] w-full bg-[#1e222b] overflow-hidden flex">
            <div style={{ width: `${selfPct}%` }} className="bg-[#f59e0b]" title="Self Time" />
            <div style={{ width: `${childPct}%` }} className="bg-[#3b82f6]" title="Child Wait" />
          </div>

          <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
            <div className="rounded bg-[#111318] p-1.5 border border-[#22252e]">
              <div className="text-[#6b7280]">Self ({selfPct}%)</div>
              <div className="text-[#eceff4] mt-0.5">{formatUs(span.selfTimeUs)}</div>
            </div>
            <div className="rounded bg-[#111318] p-1.5 border border-[#22252e]">
              <div className="text-[#6b7280]">Child wait ({childPct}%)</div>
              <div className="text-[#eceff4] mt-0.5">{formatUs(span.childWaitUs)}</div>
            </div>
          </div>

          <div className="flex items-center justify-between text-[10.5px] font-mono text-[#6b7280] pt-1 border-t border-[#22252e]">
            <span>Offset +{formatUs(offsetUs)}</span>
            <span>Lane {span.visualRow ?? span.depth} (depth {span.depth})</span>
          </div>
        </div>

        <div className="flex items-center gap-2 text-[10px] font-mono">
          <span
            className={`px-1.5 py-0.5 rounded border ${
              span.statusCode === 'ERROR'
                ? 'border-[#ef4444]/40 bg-[#ef4444]/10 text-[#ef4444]'
                : 'border-[#22252e] bg-[#0c0d10] text-[#d8dee9]'
            }`}
          >
            {span.statusCode}
          </span>
          {span.isCritical && (
            <span className="px-1.5 py-0.5 rounded border border-[#f59e0b]/40 bg-[#f59e0b]/10 text-[#fbbf24]">
              CRITICAL PATH
            </span>
          )}
        </div>
      </div>

      {/* Attributes | Logs Tabs */}
      <div className="px-3.5 border-b border-[#22252e] flex items-center gap-4 text-xs shrink-0">
        <button
          onClick={() => setActiveTab('attributes')}
          className={`py-2 border-b-2 transition-colors ${
            activeTab === 'attributes'
              ? 'border-[#3b82f6] text-[#eceff4] font-medium'
              : 'border-transparent text-[#6b7280] hover:text-[#d8dee9]'
          }`}
        >
          Attributes
        </button>
        <button
          onClick={() => setActiveTab('logs')}
          className={`py-2 border-b-2 flex items-center gap-1.5 transition-colors ${
            activeTab === 'logs'
              ? 'border-[#3b82f6] text-[#eceff4] font-medium'
              : 'border-transparent text-[#6b7280] hover:text-[#d8dee9]'
          }`}
        >
          <span>Logs</span>
          <span
            className={`px-1.5 py-0.2 rounded font-mono text-[10px] ${
              spanLogs.some((l) => l.level === 'ERROR')
                ? 'bg-[#ef4444]/20 text-[#ef4444]'
                : 'bg-[#181b22] text-[#8b93a5]'
            }`}
          >
            {spanLogs.length}
          </span>
        </button>
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
        {activeTab === 'attributes' ? (
          <>
            {span.attributes?.['error.message'] && (
              <div className="rounded border border-[#ef4444]/40 bg-[#ef4444]/10 p-2.5 space-y-1.5">
                <div className="text-xs font-medium text-[#fca5a5]">
                  {span.attributes['error.message']}
                </div>
                {span.attributes['error.stack'] && (
                  <pre className="text-[10px] font-mono text-[#fca5a5]/80 whitespace-pre-wrap max-h-28 overflow-y-auto">
                    {span.attributes['error.stack']}
                  </pre>
                )}
              </div>
            )}

            <div className="rounded border border-[#22252e] bg-[#0c0d10] divide-y divide-[#1c1f27] font-mono text-[11px]">
              <div className="px-2.5 py-1.5 flex justify-between gap-2">
                <span className="text-[#6b7280]">spanId</span>
                <span className="text-[#d8dee9]">{span.spanId}</span>
              </div>
              <div className="px-2.5 py-1.5 flex justify-between gap-2">
                <span className="text-[#6b7280]">parentSpanId</span>
                <span className="text-[#d8dee9]">{span.parentSpanId || 'root'}</span>
              </div>
              {attrs.map(([k, v]) => {
                if (k === 'error.stack') return null;
                return (
                  <div key={k} className="px-2.5 py-1.5 flex justify-between gap-3">
                    <span className="text-[#8b93a5] shrink-0">{k}</span>
                    <span className="text-[#d8dee9] text-right break-all">
                      {typeof v === 'object' ? JSON.stringify(v) : String(v)}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        ) : spanLogs.length === 0 ? (
          <div className="text-xs font-mono text-[#6b7280] py-4 text-center">
            No structured logs emitted inside this span.
          </div>
        ) : (
          <div className="space-y-2 font-mono text-[11px]">
            {spanLogs.map((log, idx) => (
              <div
                key={log._id || idx}
                className={`rounded border p-2 space-y-1 ${
                  log.level === 'ERROR'
                    ? 'border-[#ef4444]/40 bg-[#ef4444]/10'
                    : log.level === 'WARN'
                    ? 'border-[#f59e0b]/30 bg-[#f59e0b]/5'
                    : 'border-[#22252e] bg-[#0c0d10]'
                }`}
              >
                <div className="flex items-center justify-between text-[10px]">
                  <span
                    className={`font-semibold ${
                      log.level === 'ERROR'
                        ? 'text-[#ef4444]'
                        : log.level === 'WARN'
                        ? 'text-[#f59e0b]'
                        : 'text-[#3b82f6]'
                    }`}
                  >
                    {log.level}
                    {log.errorCode ? ` · ${log.errorCode}` : ''}
                  </span>
                  <span className="text-[#6b7280]">
                    {new Date(log.timestamp).toLocaleTimeString([], {
                      hour12: false,
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>
                <div className="text-[#e4e7ec] break-words">{log.message}</div>
                {log.stack && (
                  <pre className="text-[10px] text-[#fca5a5]/85 whitespace-pre-wrap pt-1 border-t border-[#ef4444]/20">
                    {log.stack}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
