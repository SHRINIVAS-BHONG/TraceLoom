import React, { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { Activity, Flame, GitCompare, ScrollText, Search, Terminal } from 'lucide-react';
import { useTelemetryStore } from './store/useTelemetryStore.js';
import LatencyHeatmap from './components/LatencyHeatmap.jsx';
import FlamegraphViewer from './components/FlamegraphViewer.jsx';
import TraceDiffView from './components/TraceDiffView.jsx';
import ErrorLogsView from './components/ErrorLogsView.jsx';
import ChaosHealthBar from './components/ChaosHealthBar.jsx';

const WINDOWS = [
  { label: '5m', value: 5 },
  { label: '15m', value: 15 },
  { label: '1h', value: 60 },
  { label: '6h', value: 360 },
];

const QUICK_PRESETS = [
  'service:checkout-service',
  'service:inventory-db duration:>50ms',
  'status:error',
  'duration:>200ms status:all',
];

export default function App() {
  const {
    activeScreen,
    setScreen,
    environment,
    setEnvironment,
    windowMinutes,
    setWindowMinutes,
    liveStreaming,
    toggleLiveStreaming,
    searchQuery,
    applySearchQuery,
    refreshDashboard,
    setCollectorHealth,
    setChaosDrawerOpen,
    chaosDrawerOpen,
  } = useTelemetryStore();

  const [draftQuery, setDraftQuery] = useState(searchQuery);
  const [showPresets, setShowPresets] = useState(false);

  useEffect(() => {
    setDraftQuery(searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    refreshDashboard();
  }, [refreshDashboard]);

  useEffect(() => {
    if (!liveStreaming) return;
    const interval = setInterval(refreshDashboard, 4000);
    return () => clearInterval(interval);
  }, [liveStreaming, refreshDashboard]);

  useEffect(() => {
    const socket = io('/', { transports: ['websocket', 'polling'] });
    socket.on('collector:health', (frame) => {
      setCollectorHealth(frame);
    });
    socket.on('traces:persisted', () => {
      if (useTelemetryStore.getState().liveStreaming) {
        refreshDashboard();
      }
    });
    return () => socket.disconnect();
  }, [refreshDashboard, setCollectorHealth]);

  const submitSearch = (e) => {
    e.preventDefault();
    applySearchQuery(draftQuery);
    setShowPresets(false);
  };

  return (
    <div className="h-screen w-screen flex bg-[#0c0d10] text-[#e4e7ec] overflow-hidden">
      {/* Persistent 48px Left Icon Rail */}
      <aside className="w-12 shrink-0 border-r border-[#22252e] bg-[#111318] flex flex-col items-center py-2.5 justify-between">
        <div className="flex flex-col items-center gap-1.5 w-full">
          {/* Clean 16px monochrome geometric SVG mark */}
          <button
            onClick={() => setScreen('heatmap')}
            title="TraceLoom"
            className="w-9 h-8 flex items-center justify-center text-[#eceff4] mb-1"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="1.5" y="2" width="13" height="2.2" rx="0.5" fill="currentColor" />
              <rect x="1.5" y="6.8" width="8.5" height="2.2" rx="0.5" fill="#3b82f6" />
              <rect x="4.5" y="11.6" width="10" height="2.2" rx="0.5" fill="currentColor" opacity="0.7" />
            </svg>
          </button>

          <div className="w-6 h-px bg-[#22252e] mb-1" />

          {[
            { id: 'heatmap', icon: Activity, label: 'Latency Heatmap & SLOs' },
            { id: 'flamegraph', icon: Flame, label: 'Trace Flamegraph Profiler' },
            { id: 'diff', icon: GitCompare, label: 'P50 vs P99 Trace Diff' },
            { id: 'logs', icon: ScrollText, label: 'Correlated Error Logs' },
          ].map((nav) => {
            const Icon = nav.icon;
            const active = activeScreen === nav.id;
            return (
              <button
                key={nav.id}
                onClick={() => setScreen(nav.id)}
                title={nav.label}
                className={`relative w-full h-9 flex items-center justify-center transition-colors ${
                  active
                    ? 'bg-[#181b22] text-[#eceff4]'
                    : 'text-[#6b7280] hover:text-[#d8dee9] hover:bg-[#161922]'
                }`}
              >
                {active && (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2px] bg-[#3b82f6]" />
                )}
                <Icon className="w-4 h-4" />
              </button>
            );
          })}
        </div>

        <button
          onClick={() => setChaosDrawerOpen(!chaosDrawerOpen)}
          title="Chaos Lab & Collector Telemetry"
          className={`relative w-full h-9 flex items-center justify-center transition-colors ${
            chaosDrawerOpen
              ? 'bg-[#181b22] text-[#f59e0b]'
              : 'text-[#6b7280] hover:text-[#d8dee9] hover:bg-[#161922]'
          }`}
        >
          {chaosDrawerOpen && (
            <span className="absolute left-0 top-1.5 bottom-1.5 w-[2px] bg-[#f59e0b]" />
          )}
          <Terminal className="w-4 h-4" />
        </button>
      </aside>

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* A. Unified Top Command Bar (44px) */}
        <header className="h-11 shrink-0 border-b border-[#22252e] bg-[#111318] px-3 flex items-center justify-between gap-2 min-w-0">
          {/* Left: Brand + / prod breadcrumb */}
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[13px] font-semibold tracking-tight text-[#eceff4]">
              TraceLoom
            </span>
            <span className="text-[#4b5563] text-xs">/</span>
            <select
              value={environment}
              onChange={(e) => setEnvironment(e.target.value)}
              className="bg-transparent text-xs font-mono text-[#8b93a5] hover:text-[#e4e7ec] focus:outline-none cursor-pointer"
            >
              <option value="prod" className="bg-[#111318]">prod</option>
              <option value="staging" className="bg-[#111318]">staging</option>
            </select>
          </div>

          {/* Center: Unified Filter Search Bar */}
          <div className="relative flex-1 min-w-0 max-w-md">
            <form onSubmit={submitSearch} className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-[#6b7280] absolute left-2.5 pointer-events-none" />
              <input
                value={draftQuery}
                onChange={(e) => setDraftQuery(e.target.value)}
                onFocus={() => setShowPresets(true)}
                onBlur={() => setTimeout(() => setShowPresets(false), 160)}
                placeholder="Filter traces · e.g. service:checkout-service duration:>200ms status:error"
                className="w-full h-7 rounded border border-[#22252e] bg-[#0c0d10] pl-8 pr-14 font-mono text-[11px] text-[#e4e7ec] placeholder-[#4b5563] focus:outline-none focus:border-[#3b82f6]"
              />
              {draftQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    setDraftQuery('');
                    applySearchQuery('');
                  }}
                  className="absolute right-2 text-[10px] font-mono text-[#8b93a5] hover:text-[#eceff4]"
                >
                  Clear
                </button>
              ) : (
                <span className="absolute right-2 text-[10px] font-mono text-[#4b5563] pointer-events-none">
                  Enter
                </span>
              )}
            </form>

            {showPresets && (
              <div className="absolute top-8 left-0 right-0 z-40 rounded border border-[#22252e] bg-[#111318] shadow-xl py-1">
                <div className="px-2.5 py-1 text-[10px] font-mono uppercase tracking-wider text-[#6b7280]">
                  Filter Syntax Presets
                </div>
                {QUICK_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onMouseDown={() => {
                      setDraftQuery(preset);
                      applySearchQuery(preset);
                      setShowPresets(false);
                    }}
                    className="w-full text-left px-2.5 py-1.5 font-mono text-[11px] text-[#d8dee9] hover:bg-[#181b22]"
                  >
                    {preset}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Right: Segmented Time Range + Live Toggle */}
          <div className="flex items-center gap-2 shrink-0">
            <div className="flex rounded border border-[#22252e] bg-[#0c0d10] p-0.5 text-[11px] font-mono">
              {WINDOWS.map((w) => (
                <button
                  key={w.value}
                  onClick={() => setWindowMinutes(w.value)}
                  className={`px-2 py-0.5 rounded-[3px] transition-colors ${
                    windowMinutes === w.value
                      ? 'bg-[#181b22] text-[#eceff4]'
                      : 'text-[#6b7280] hover:text-[#d8dee9]'
                  }`}
                >
                  {w.label}
                </button>
              ))}
            </div>

            <button
              onClick={toggleLiveStreaming}
              title={liveStreaming ? 'Pause live auto-refresh' : 'Resume live auto-refresh'}
              className={`h-7 px-2.5 rounded border text-[11px] font-mono flex items-center gap-1.5 transition-colors ${
                liveStreaming
                  ? 'border-[#22252e] bg-[#0c0d10] text-[#e4e7ec] hover:bg-[#161922]'
                  : 'border-[#f59e0b]/40 bg-[#f59e0b]/10 text-[#f59e0b]'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  liveStreaming ? 'bg-emerald-500' : 'bg-amber-400'
                }`}
              />
              {liveStreaming ? 'Live' : 'Paused'}
            </button>
          </div>
        </header>

        {/* Active Screen */}
        <main className="flex-1 min-h-0 overflow-hidden bg-[#0c0d10]">
          {activeScreen === 'heatmap' && <LatencyHeatmap />}
          {activeScreen === 'flamegraph' && <FlamegraphViewer />}
          {activeScreen === 'diff' && <TraceDiffView />}
          {activeScreen === 'logs' && <ErrorLogsView />}
        </main>

        {/* E. Quiet, Authentic Status Footer (28px) */}
        <ChaosHealthBar />
      </div>
    </div>
  );
}
