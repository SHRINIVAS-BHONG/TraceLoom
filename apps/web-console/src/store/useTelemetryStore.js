import { create } from 'zustand';

async function apiGet(path) {
  const res = await fetch(`/api${path}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `API error ${res.status}`);
  return data;
}

export function parseFilterTokens(query) {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  let service = 'ALL';
  let status = 'ALL';
  let minDurationMs = null;
  let maxDurationMs = null;

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower.startsWith('service:')) {
      const val = tok.slice(8).trim();
      service = val.toUpperCase() === 'ALL' || !val ? 'ALL' : val;
    } else if (lower.startsWith('status:')) {
      const val = tok.slice(7).trim().toUpperCase();
      if (val === 'ERROR' || val === 'ERR' || val === '5XX') status = 'ERROR';
      else if (val === 'OK' || val === '200') status = 'OK';
      else status = 'ALL';
    } else if (lower.startsWith('duration:>')) {
      const n = parseFloat(tok.slice(10).replace(/ms$/i, ''));
      if (!Number.isNaN(n)) minDurationMs = n;
    } else if (lower.startsWith('duration:<')) {
      const n = parseFloat(tok.slice(10).replace(/ms$/i, ''));
      if (!Number.isNaN(n)) maxDurationMs = n;
    }
  }

  return { service, status, minDurationMs, maxDurationMs };
}

export const useTelemetryStore = create((set, get) => ({
  activeScreen: 'heatmap', // 'heatmap' | 'flamegraph' | 'diff'
  environment: 'prod',
  windowMinutes: 15,
  liveStreaming: true,
  searchQuery: 'service:ALL status:all',
  serviceFilter: 'ALL',
  statusFilter: 'ALL',
  minDurationMs: null,
  maxDurationMs: null,
  brushBox: null, // { startMs, endMs, minMs, maxMs }

  kpis: null,
  serviceSLOs: [],
  heatmap: null,
  traces: [],
  attributeBreakdown: [],

  activeTraceId: null,
  traceDetail: null,
  criticalPathMode: false,
  selectedSpan: null,

  diffResult: null,
  diffLoading: false,
  diffError: null,

  collectorHealth: null,
  chaosDrawerOpen: false,
  chaosState: {
    normalLoad: true,
    dbRowLock: false,
    nPlusOne: false,
    payment503: false,
    cpuStall: false,
    burstStress: false,
  },

  setScreen: async (screen) => {
    set({ activeScreen: screen });
    const state = get();
    if (screen === 'flamegraph' && !state.activeTraceId) {
      let pool = state.traces;
      if (pool.length === 0) {
        const res = await apiGet('/traces?windowMinutes=60&limit=25').catch(() => ({ traces: [] }));
        pool = res.traces || [];
      }
      if (pool.length > 0) {
        const slowest = [...pool].sort((a, b) => (b.durationUs || 0) - (a.durationUs || 0))[0];
        if (slowest) state.inspectTrace(slowest.traceId);
      }
    } else if (screen === 'diff' && !state.diffResult && !state.diffLoading) {
      let pool = state.traces;
      if (pool.length === 0) {
        const res = await apiGet('/traces?windowMinutes=60&limit=25').catch(() => ({ traces: [] }));
        pool = res.traces || [];
      }
      if (pool.length > 0) {
        const slowest = [...pool].sort((a, b) => (b.durationUs || 0) - (a.durationUs || 0))[0];
        if (slowest) state.compareWithP50(slowest.traceId);
      }
    }
  },
  setEnvironment: (environment) => set({ environment }),
  toggleLiveStreaming: () => set((s) => ({ liveStreaming: !s.liveStreaming })),

  setWindowMinutes: (windowMinutes) => {
    set({ windowMinutes, brushBox: null });
    get().refreshDashboard();
  },

  applySearchQuery: (searchQuery) => {
    const parsed = parseFilterTokens(searchQuery);
    set({
      searchQuery,
      serviceFilter: parsed.service,
      statusFilter: parsed.status,
      minDurationMs: parsed.minDurationMs,
      maxDurationMs: parsed.maxDurationMs,
    });
    get().refreshDashboard();
  },

  setBrushBox: (brushBox) => {
    set({ brushBox });
    get().fetchTraces();
  },
  toggleCriticalPath: () => set((s) => ({ criticalPathMode: !s.criticalPathMode })),
  setSelectedSpan: (selectedSpan) => set({ selectedSpan }),
  setCollectorHealth: (collectorHealth) =>
    set((s) => ({
      collectorHealth,
      chaosState: collectorHealth?.chaos || s.chaosState,
    })),
  setChaosDrawerOpen: (open) => set({ chaosDrawerOpen: open }),

  refreshDashboard: async () => {
    const { windowMinutes, serviceFilter } = get();
    try {
      const [overview, heatmap] = await Promise.all([
        apiGet(`/metrics/overview?windowMinutes=${windowMinutes}&service=${serviceFilter}`),
        apiGet(`/metrics/heatmap?windowMinutes=${windowMinutes}&service=${serviceFilter}`),
      ]);
      set({
        kpis: overview.kpis,
        serviceSLOs: overview.services || [],
        heatmap,
      });
      await get().fetchTraces();
    } catch (err) {
      console.error('[Store] refreshDashboard error:', err.message);
    }
  },

  fetchTraces: async () => {
    const {
      windowMinutes,
      serviceFilter,
      statusFilter,
      minDurationMs,
      maxDurationMs,
      brushBox,
    } = get();

    const params = new URLSearchParams({
      windowMinutes: String(windowMinutes),
      service: serviceFilter,
      status: statusFilter,
      limit: '250',
    });

    if (brushBox) {
      params.set('startMs', String(Math.floor(brushBox.startMs)));
      params.set('endMs', String(Math.ceil(brushBox.endMs)));
      params.set('minDurationUs', String(Math.floor(brushBox.minMs * 1000)));
      params.set('maxDurationUs', String(Math.ceil(brushBox.maxMs * 1000)));
    } else {
      if (minDurationMs !== null) params.set('minDurationUs', String(Math.floor(minDurationMs * 1000)));
      if (maxDurationMs !== null) params.set('maxDurationUs', String(Math.ceil(maxDurationMs * 1000)));
    }

    try {
      const res = await apiGet(`/traces?${params.toString()}`);
      set({
        traces: res.traces || [],
        attributeBreakdown: res.attributeBreakdown || [],
      });
    } catch (err) {
      console.error('[Store] fetchTraces error:', err.message);
    }
  },

  inspectTrace: async (traceId) => {
    set({ activeTraceId: traceId, activeScreen: 'flamegraph', selectedSpan: null });
    try {
      const detail = await apiGet(`/traces/${traceId}`);
      set({ traceDetail: detail });
    } catch (err) {
      console.error('[Store] inspectTrace error:', err.message);
    }
  },

  compareWithP50: async (targetId, baselineId = null) => {
    set({ activeScreen: 'diff', diffLoading: true, diffError: null });
    try {
      const q = new URLSearchParams({ targetId });
      if (baselineId) q.set('baselineId', baselineId);
      const diff = await apiGet(`/traces/diff?${q.toString()}`);
      set({ diffResult: diff, diffLoading: false });
    } catch (err) {
      set({ diffError: err.message, diffLoading: false });
    }
  },

  updateChaosScenario: async (patch) => {
    try {
      const res = await fetch('/api/chaos/scenarios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      set({ chaosState: data });
    } catch (err) {
      console.error('[Store] updateChaosScenario error:', err.message);
    }
  },
}));
