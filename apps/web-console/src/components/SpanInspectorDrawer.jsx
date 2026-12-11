import React from 'react';
import { X } from 'lucide-react';
import { formatUs } from '../canvas/flamegraphEngine.js';

export default function SpanInspectorDrawer({ span, traceMinStartUs, onClose }) {
  if (!span) return null;

  const selfPct = Math.round((span.selfTimeUs / Math.max(1, span.durationUs)) * 100);
  const childPct = 100 - selfPct;
  const offsetUs = Math.max(0, span.startUs - (traceMinStartUs || span.startUs));
  const attrs = Object.entries(span.attributes || {});

  return (
    <aside className="w-[340px] shrink-0 border-l border-[#22252e] bg-[#111318] flex flex-col overflow-hidden">
      <div className="px-3.5 py-2.5 border-b border-[#22252e] flex items-center justify-between">
        <div className="min-w-0">
          <div className="text-[10px] font-mono uppercase tracking-wider text-[#8b93a5]">
            {span.serviceName} · {span.kind}
          </div>
          <div className="text-xs font-semibold text-[#eceff4] truncate mt-0.5" title={span.operationName}>
            {span.operationName}
          </div>
        </div>
        <button onClick={onClose} className="p-1 text-[#6b7280] hover:text-[#eceff4] rounded">
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        <div className="rounded border border-[#22252e] bg-[#0c0d10] p-3 space-y-2.5">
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
            <div className="rounded bg-[#111318] p-2 border border-[#22252e]">
              <div className="text-[#6b7280]">Self ({selfPct}%)</div>
              <div className="text-[#eceff4] mt-0.5">{formatUs(span.selfTimeUs)}</div>
            </div>
            <div className="rounded bg-[#111318] p-2 border border-[#22252e]">
              <div className="text-[#6b7280]">Child wait ({childPct}%)</div>
              <div className="text-[#eceff4] mt-0.5">{formatUs(span.childWaitUs)}</div>
            </div>
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono text-[#6b7280] pt-1 border-t border-[#22252e]">
            <span>Offset +{formatUs(offsetUs)}</span>
            <span>Depth {span.depth}</span>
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

        <div>
          <div className="text-[10px] font-mono uppercase tracking-wider text-[#6b7280] mb-1.5">
            Attributes
          </div>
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
        </div>
      </div>
    </aside>
  );
}
