import React, { useEffect } from 'react';
import { useTelemetryStore } from '../store/useTelemetryStore.js';

const LEVELS = ['ERROR', 'WARN', 'INFO', 'ALL'];

export default function ErrorLogsView() {
  const {
    errorLogs,
    logLevelFilter,
    setLogLevelFilter,
    fetchLogs,
    inspectTrace,
  } = useTelemetryStore();

  useEffect(() => {
    fetchLogs();
  }, [fetchLogs]);

  return (
    <div className="h-full flex flex-col overflow-hidden bg-[#0c0d10]">
      <div className="h-10 px-4 border-b border-[#22252e] bg-[#111318] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3">
          <span className="text-xs font-semibold text-[#eceff4]">Correlated Structured Logs</span>
          <span className="text-[11px] font-mono text-[#6b7280]">
            {errorLogs.length} entries · click any line to jump to its trace &amp; span
          </span>
        </div>

        <div className="flex rounded border border-[#22252e] bg-[#0c0d10] p-0.5 text-[10px] font-mono">
          {LEVELS.map((lvl) => (
            <button
              key={lvl}
              onClick={() => setLogLevelFilter(lvl)}
              className={`px-2 py-0.5 rounded-[2px] transition-colors ${
                logLevelFilter === lvl
                  ? 'bg-[#181b22] text-[#eceff4]'
                  : 'text-[#6b7280] hover:text-[#d8dee9]'
              }`}
            >
              {lvl}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[#1c1f27] font-mono text-[11px]">
        {errorLogs.length === 0 ? (
          <div className="h-full flex items-center justify-center text-xs text-[#6b7280]">
            No {logLevelFilter === 'ALL' ? '' : logLevelFilter} logs in the selected window.
          </div>
        ) : (
          errorLogs.map((log, idx) => (
            <div
              key={log._id || idx}
              onClick={() => inspectTrace(log.traceId, log.spanId)}
              className="px-4 py-2 hover:bg-[#161922] cursor-pointer transition-colors space-y-1"
            >
              <div className="flex items-center gap-3">
                <span className="text-[#6b7280] shrink-0">
                  {new Date(log.timestamp).toLocaleTimeString([], {
                    hour12: false,
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </span>
                <span
                  className={`w-12 shrink-0 font-semibold ${
                    log.level === 'ERROR'
                      ? 'text-[#ef4444]'
                      : log.level === 'WARN'
                      ? 'text-[#f59e0b]'
                      : 'text-[#3b82f6]'
                  }`}
                >
                  {log.level}
                </span>
                <span className="w-32 shrink-0 text-[#8b93a5] truncate">{log.serviceName}</span>
                <span className="flex-1 text-[#e4e7ec] truncate">{log.message}</span>
                {log.errorCode && (
                  <span className="px-1.5 py-0.5 rounded border border-[#ef4444]/30 bg-[#ef4444]/10 text-[#ef4444] text-[10px] shrink-0">
                    {log.errorCode}
                  </span>
                )}
                <span className="text-[#6b7280] shrink-0">
                  {log.traceId?.slice(0, 8)}
                </span>
              </div>

              {log.stack && (
                <pre className="pl-[188px] text-[10px] text-[#fca5a5]/75 whitespace-pre-wrap">
                  {log.stack}
                </pre>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
