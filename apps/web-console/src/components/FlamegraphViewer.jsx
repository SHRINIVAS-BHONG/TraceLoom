import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Crosshair, GitCompare, RotateCcw } from 'lucide-react';
import { useTelemetryStore } from '../store/useTelemetryStore.js';
import {
  formatUs,
  HEADER_AXIS_H,
  renderFlamegraph,
  ROW_GAP,
  ROW_HEIGHT,
} from '../canvas/flamegraphEngine.js';
import { findSpanAtPoint } from '../canvas/hitTest.js';
import SpanInspectorDrawer from './SpanInspectorDrawer.jsx';

const SHARE_COLORS = {
  'api-gateway': 'bg-[#2563eb]',
  'auth-service': 'bg-[#6366f1]',
  'catalog-service': 'bg-[#0d9488]',
  'checkout-service': 'bg-[#d97706]',
  'inventory-db': 'bg-[#8b5cf6]',
};

export default function FlamegraphViewer({
  diffByKey = null,
  diffMetricKey = 'deltaSelfUs',
  overrideTraceDetail = null,
}) {
  const {
    traceDetail: storeTraceDetail,
    traces,
    inspectTrace,
    criticalPathMode,
    toggleCriticalPath,
    selectedSpan,
    setSelectedSpan,
    setScreen,
    compareWithP50,
  } = useTelemetryStore();

  const detail = overrideTraceDetail || storeTraceDetail;
  const flamegraph = detail?.flamegraph;
  const criticalPath = detail?.criticalPath;
  const summary = detail?.summary;

  // Ensure the currently loaded trace is always present and strictly synced in the dropdown
  const dropdownTraces = useMemo(() => {
    const base = (traces || []).slice(0, 25);
    if (summary && !base.some((t) => t.traceId === summary.traceId)) {
      return [summary, ...base];
    }
    return base;
  }, [traces, summary]);

  const canvasRef = useRef(null);
  const minimapRef = useRef(null);
  const tooltipRef = useRef(null);

  const cameraRef = useRef({ viewStartUs: 0, viewEndUs: 1000, scrollY: 0 });
  const dragPanRef = useRef(null);
  const hoveredSpanRef = useRef(null);
  const rafRef = useRef(null);
  const [zoomVersion, setZoomVersion] = useState(0);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      renderFlamegraph({
        canvas: canvasRef.current,
        flamegraph,
        camera: cameraRef.current,
        criticalPathMode,
        selectedSpanId: selectedSpan?.spanId || null,
        hoveredSpanId: hoveredSpanRef.current?.spanId || null,
        diffByKey,
        diffMetricKey,
      });
    });
  }, [flamegraph, criticalPathMode, selectedSpan?.spanId, diffByKey, diffMetricKey]);

  useEffect(() => {
    if (!flamegraph) return;
    cameraRef.current = {
      viewStartUs: flamegraph.minStartUs,
      viewEndUs: flamegraph.maxEndUs,
      scrollY: 0,
    };
    setZoomVersion((v) => v + 1);
    scheduleDraw();
  }, [flamegraph, scheduleDraw]);

  useEffect(() => {
    scheduleDraw();
  }, [criticalPathMode, selectedSpan?.spanId, diffByKey, diffMetricKey, scheduleDraw]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'c' || e.key === 'C') {
        toggleCriticalPath();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', scheduleDraw);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', scheduleDraw);
    };
  }, [toggleCriticalPath, scheduleDraw]);

  useEffect(() => {
    const canvas = minimapRef.current;
    if (!canvas || !flamegraph) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    canvas.width = Math.floor(rect.width * dpr);
    canvas.height = Math.floor(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#0c0d10';
    ctx.fillRect(0, 0, rect.width, rect.height);

    const totalUs = Math.max(1, flamegraph.totalDurationUs);
    const rowH = Math.max(2, (rect.height - 4) / Math.max(1, flamegraph.maxDepth + 1));

    for (let d = 0; d < flamegraph.rows.length; d++) {
      for (const s of flamegraph.rows[d]) {
        const x = ((s.startUs - flamegraph.minStartUs) / totalUs) * rect.width;
        const w = Math.max(1, (s.durationUs / totalUs) * rect.width);
        ctx.fillStyle = s.statusCode === 'ERROR' ? '#ef4444' : s.isCritical ? '#f59e0b' : '#3b82f6';
        ctx.globalAlpha = s.isCritical ? 0.85 : 0.4;
        ctx.fillRect(x, 2 + d * rowH, w, Math.max(1.5, rowH - 0.5));
      }
    }
    ctx.globalAlpha = 1;

    const cam = cameraRef.current;
    const vx1 = ((cam.viewStartUs - flamegraph.minStartUs) / totalUs) * rect.width;
    const vx2 = ((cam.viewEndUs - flamegraph.minStartUs) / totalUs) * rect.width;
    ctx.strokeStyle = '#60a5fa';
    ctx.lineWidth = 1;
    ctx.fillStyle = 'rgba(59, 130, 246, 0.14)';
    ctx.fillRect(vx1, 0, Math.max(4, vx2 - vx1), rect.height);
    ctx.strokeRect(vx1, 0.5, Math.max(4, vx2 - vx1), rect.height - 1);
  }, [flamegraph, zoomVersion]);

  const handleWheel = (e) => {
    if (!flamegraph || !canvasRef.current) return;
    e.preventDefault();
    const rect = canvasRef.current.getBoundingClientRect();
    const mouseRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));

    const cam = cameraRef.current;
    const span = cam.viewEndUs - cam.viewStartUs;
    const anchorUs = cam.viewStartUs + span * mouseRatio;

    const factor = e.deltaY < 0 ? 0.78 : 1.28;
    const minSpan = 50;
    const maxSpan = flamegraph.totalDurationUs;
    const nextSpan = Math.max(minSpan, Math.min(maxSpan, span * factor));

    let nextStart = anchorUs - nextSpan * mouseRatio;
    let nextEnd = nextStart + nextSpan;

    if (nextStart < flamegraph.minStartUs) {
      nextStart = flamegraph.minStartUs;
      nextEnd = nextStart + nextSpan;
    }
    if (nextEnd > flamegraph.maxEndUs) {
      nextEnd = flamegraph.maxEndUs;
      nextStart = Math.max(flamegraph.minStartUs, nextEnd - nextSpan);
    }

    cameraRef.current = { ...cam, viewStartUs: nextStart, viewEndUs: nextEnd };
    setZoomVersion((v) => v + 1);
    scheduleDraw();
  };

  const handleMouseDown = (e) => {
    if (!canvasRef.current) return;
    dragPanRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origStartUs: cameraRef.current.viewStartUs,
      origEndUs: cameraRef.current.viewEndUs,
      origScrollY: cameraRef.current.scrollY,
      moved: false,
    };
  };

  const handleMouseMove = (e) => {
    if (!canvasRef.current || !flamegraph) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (dragPanRef.current) {
      const dx = e.clientX - dragPanRef.current.startX;
      const dy = e.clientY - dragPanRef.current.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragPanRef.current.moved = true;

      const span = dragPanRef.current.origEndUs - dragPanRef.current.origStartUs;
      const deltaUs = -(dx / rect.width) * span;
      let nextStart = dragPanRef.current.origStartUs + deltaUs;
      let nextEnd = dragPanRef.current.origEndUs + deltaUs;

      if (nextStart < flamegraph.minStartUs) {
        nextStart = flamegraph.minStartUs;
        nextEnd = nextStart + span;
      }
      if (nextEnd > flamegraph.maxEndUs) {
        nextEnd = flamegraph.maxEndUs;
        nextStart = Math.max(flamegraph.minStartUs, nextEnd - span);
      }

      const maxScrollY = Math.max(
        0,
        (flamegraph.maxDepth + 2) * (ROW_HEIGHT + ROW_GAP) - (rect.height - HEADER_AXIS_H)
      );
      const nextScrollY = Math.max(0, Math.min(maxScrollY, dragPanRef.current.origScrollY - dy));

      cameraRef.current = {
        viewStartUs: nextStart,
        viewEndUs: nextEnd,
        scrollY: nextScrollY,
      };
      scheduleDraw();
      return;
    }

    const cam = cameraRef.current;
    const targetUs = cam.viewStartUs + (x / rect.width) * (cam.viewEndUs - cam.viewStartUs);
    const depth = Math.floor((y - HEADER_AXIS_H - 6 + cam.scrollY) / (ROW_HEIGHT + ROW_GAP));
    const hit = y >= HEADER_AXIS_H ? findSpanAtPoint(flamegraph.rows, depth, targetUs) : null;

    if (hit !== hoveredSpanRef.current) {
      hoveredSpanRef.current = hit;
      scheduleDraw();
    }

    const tip = tooltipRef.current;
    if (tip) {
      if (hit) {
        tip.style.display = 'block';
        tip.style.transform = `translate3d(${Math.min(rect.width - 250, x + 12)}px, ${Math.min(rect.height - 64, y + 12)}px, 0)`;
        tip.innerHTML = `<div class="font-medium text-[#e4e7ec]">${hit.serviceName}</div><div class="text-[#8b93a5] truncate">${hit.operationName}</div><div class="text-[#93c5fd] mt-0.5">${formatUs(hit.durationUs)} · self ${formatUs(hit.selfTimeUs)}</div>`;
      } else {
        tip.style.display = 'none';
      }
    }
  };

  const handleMouseUp = (e) => {
    if (dragPanRef.current && !dragPanRef.current.moved && canvasRef.current && flamegraph) {
      const rect = canvasRef.current.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const cam = cameraRef.current;
      const targetUs = cam.viewStartUs + (x / rect.width) * (cam.viewEndUs - cam.viewStartUs);
      const depth = Math.floor((y - HEADER_AXIS_H - 6 + cam.scrollY) / (ROW_HEIGHT + ROW_GAP));
      const hit = findSpanAtPoint(flamegraph.rows, depth, targetUs);
      setSelectedSpan(hit || null);
    } else if (dragPanRef.current?.moved) {
      setZoomVersion((v) => v + 1);
    }
    dragPanRef.current = null;
  };

  const handleMinimapClick = (e) => {
    if (!minimapRef.current || !flamegraph) return;
    const rect = minimapRef.current.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const cam = cameraRef.current;
    const half = (cam.viewEndUs - cam.viewStartUs) / 2;
    const center = flamegraph.minStartUs + ratio * flamegraph.totalDurationUs;
    let nextStart = Math.max(flamegraph.minStartUs, center - half);
    let nextEnd = Math.min(flamegraph.maxEndUs, nextStart + half * 2);
    nextStart = Math.max(flamegraph.minStartUs, nextEnd - half * 2);
    cameraRef.current = { ...cam, viewStartUs: nextStart, viewEndUs: nextEnd };
    setZoomVersion((v) => v + 1);
    scheduleDraw();
  };

  if (!detail) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-[#8b93a5]">
        <span>No trace selected. Click any row in the trace table to inspect its execution timeline.</span>
        <button
          onClick={() => setScreen('heatmap')}
          className="px-2.5 py-1 rounded border border-[#22252e] bg-[#111318] hover:bg-[#181b22] text-[#d8dee9]"
        >
          Back to Heatmap
        </button>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden bg-[#0c0d10]">
      {!overrideTraceDetail && (
        <div className="px-3 py-2 border-b border-[#22252e] bg-[#111318] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setScreen('heatmap')}
              className="flex items-center gap-1 px-2 py-1 rounded border border-[#22252e] bg-[#0c0d10] hover:bg-[#161922] text-xs text-[#d8dee9]"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-[#eceff4]">{summary?.rootService}</span>
                <span className="font-mono text-[#8b93a5] truncate">{summary?.rootOperation}</span>
                <span className="font-mono text-[11px] text-[#6b7280]">
                  {summary?.traceId?.slice(0, 12)}
                </span>
              </div>
              <div className="text-[11px] font-mono text-[#8b93a5]">
                {formatUs(flamegraph.totalDurationUs)} · {flamegraph.spanCount} spans · {flamegraph.maxDepth + 1} lanes
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {dropdownTraces.length > 0 && (
              <select
                value={summary?.traceId || ''}
                onChange={(e) => inspectTrace(e.target.value)}
                className="h-7 max-w-[215px] rounded border border-[#22252e] bg-[#0c0d10] px-2 font-mono text-[11px] text-[#d8dee9] focus:outline-none"
              >
                {dropdownTraces.map((t) => (
                  <option key={t.traceId} value={t.traceId}>
                    {t.traceId.slice(0, 8)} · {(t.durationUs / 1000).toFixed(2)}ms {t.hasError ? '(ERR)' : ''}
                  </option>
                ))}
              </select>
            )}

            <button
              onClick={toggleCriticalPath}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium transition-colors ${
                criticalPathMode
                  ? 'border-[#f59e0b]/60 bg-[#f59e0b]/15 text-[#fbbf24]'
                  : 'border-[#22252e] bg-[#0c0d10] text-[#d8dee9] hover:bg-[#161922]'
              }`}
            >
              <Crosshair className="w-3.5 h-3.5" />
              Critical Path (C)
            </button>

            <button
              onClick={() => {
                cameraRef.current = {
                  viewStartUs: flamegraph.minStartUs,
                  viewEndUs: flamegraph.maxEndUs,
                  scrollY: 0,
                };
                setZoomVersion((v) => v + 1);
                scheduleDraw();
              }}
              className="flex items-center gap-1 px-2 py-1 rounded border border-[#22252e] bg-[#0c0d10] hover:bg-[#161922] text-xs text-[#d8dee9]"
            >
              <RotateCcw className="w-3 h-3" /> Reset
            </button>

            <button
              onClick={() => summary?.traceId && compareWithP50(summary.traceId)}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#3b82f6] hover:bg-[#2563eb] text-white text-xs font-medium"
            >
              <GitCompare className="w-3.5 h-3.5" /> Compare P50
            </button>
          </div>
        </div>
      )}

      {/* Critical-Path Service Share Bar */}
      {criticalPath?.serviceBreakdown?.length > 0 && (
        <div className="px-3 py-1.5 border-b border-[#22252e] bg-[#0c0d10] flex items-center gap-3 shrink-0">
          <span className="text-[10px] font-mono uppercase tracking-wider text-[#6b7280] shrink-0">
            Critical Path
          </span>
          <div className="flex-1 h-2 rounded-[2px] overflow-hidden flex bg-[#181b22]">
            {criticalPath.serviceBreakdown.map((seg) => (
              <div
                key={seg.serviceName}
                style={{ width: `${seg.pct}%` }}
                className={SHARE_COLORS[seg.serviceName] || 'bg-[#3b82f6]'}
                title={`${seg.serviceName}: ${seg.pct}%`}
              />
            ))}
          </div>
          <div className="hidden md:flex items-center gap-3 text-[11px] font-mono">
            {criticalPath.serviceBreakdown.slice(0, 4).map((seg) => (
              <span key={seg.serviceName} className="text-[#d8dee9]">
                <span className="text-[#6b7280]">{seg.serviceName}</span>{' '}
                <span>{seg.pct}%</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Minimap Scrubber */}
      <div className="h-8 border-b border-[#22252e] bg-[#0c0d10] shrink-0">
        <canvas
          ref={minimapRef}
          onClick={handleMinimapClick}
          className="w-full h-full block cursor-pointer"
        />
      </div>

      {/* Main 60fps Canvas Flamegraph + Docked 360px Span Inspector */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 relative min-w-0 bg-[#0c0d10]">
          <canvas
            ref={canvasRef}
            onWheel={handleWheel}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={() => {
              dragPanRef.current = null;
              if (tooltipRef.current) tooltipRef.current.style.display = 'none';
            }}
            className="w-full h-full block cursor-grab active:cursor-grabbing"
          />

          <div
            ref={tooltipRef}
            style={{ display: 'none' }}
            className="pointer-events-none absolute top-0 left-0 z-30 max-w-[240px] rounded border border-[#22252e] bg-[#111318]/95 px-2.5 py-1.5 text-[11px] font-mono shadow-xl"
          />
        </div>

        <SpanInspectorDrawer
          span={selectedSpan}
          flamegraph={flamegraph}
          traceId={summary?.traceId}
          logsBySpanId={detail?.logsBySpanId || {}}
          onClose={() => setSelectedSpan(null)}
        />
      </div>
    </div>
  );
}
