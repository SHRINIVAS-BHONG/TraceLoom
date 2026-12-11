const PADDING = { top: 12, right: 16, bottom: 24, left: 52 };

export function msToY(ms, plotHeight, minMs = 0, maxMs = 500) {
  const span = Math.max(1, maxMs - minMs);
  const norm = Math.max(0, Math.min(1, (ms - minMs) / span));
  return PADDING.top + plotHeight * (1 - norm);
}

export function yToMs(y, plotHeight, minMs = 0, maxMs = 500) {
  const norm = Math.max(0, Math.min(1, 1 - (y - PADDING.top) / Math.max(1, plotHeight)));
  return minMs + norm * (maxMs - minMs);
}

export function getHeatmapPlotRect(width, height) {
  return {
    x: PADDING.left,
    y: PADDING.top,
    w: Math.max(100, width - PADDING.left - PADDING.right),
    h: Math.max(80, height - PADDING.top - PADDING.bottom),
  };
}

function getDensityColor(intensity) {
  if (intensity < 0.25) return '#1e293b';
  if (intensity < 0.5) return '#1d4ed8';
  if (intensity < 0.75) return '#3b82f6';
  return '#60a5fa';
}

export function renderLatencyHeatmap(
  canvas,
  heatmap,
  brushRect,
  activeFilterBox,
  hoverPos = null
) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  const targetW = Math.floor(rect.width * dpr);
  const targetH = Math.floor(rect.height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const width = rect.width;
  const height = rect.height;

  ctx.fillStyle = '#0c0d10';
  ctx.fillRect(0, 0, width, height);

  const plot = getHeatmapPlotRect(width, height);
  const minMs = heatmap?.minMs ?? 0;
  const maxMs = heatmap?.maxMs ?? 500;
  const sloMs = heatmap?.sloMs ?? 400;

  // Horizontal Y-axis gridlines & labels
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';

  const ySteps = 4;
  for (let i = 0; i <= ySteps; i++) {
    const valMs = minMs + ((maxMs - minMs) * i) / ySteps;
    const y = msToY(valMs, plot.h, minMs, maxMs);
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();

    ctx.fillStyle = '#6b7280';
    const label = valMs >= 1000 ? `${(valMs / 1000).toFixed(1)}s` : `${Math.round(valMs)}ms`;
    ctx.fillText(label, plot.x - 8, y);
  }

  // SLO 400ms subtle dashed threshold line
  if (sloMs <= maxMs) {
    const sloY = msToY(sloMs, plot.h, minMs, maxMs);
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.35)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(plot.x, sloY);
    ctx.lineTo(plot.x + plot.w, sloY);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Faint vertical dotted gridlines + HH:MM:SS X-axis timestamps
  if (heatmap) {
    const ticks = 6;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (let i = 0; i <= ticks; i++) {
      const ratio = i / ticks;
      const tx = plot.x + plot.w * ratio;

      ctx.strokeStyle = 'rgba(255,255,255,0.04)';
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(tx, plot.y);
      ctx.lineTo(tx, plot.y + plot.h);
      ctx.stroke();
      ctx.setLineDash([]);

      const ts = heatmap.startMs + (heatmap.endMs - heatmap.startMs) * ratio;
      const label = new Date(ts).toLocaleTimeString([], {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      ctx.fillStyle = '#6b7280';
      ctx.fillText(label, Math.min(width - 28, Math.max(plot.x + 24, tx)), plot.y + plot.h + 6);
    }
  }

  // Density cells
  if (heatmap && heatmap.cells?.length > 0) {
    const cellW = plot.w / heatmap.timeBuckets;
    const cellH = plot.h / heatmap.latencyBuckets;
    const maxLogCount = Math.log1p(heatmap.maxCount || 1);

    for (const c of heatmap.cells) {
      const cx = plot.x + c.t * cellW;
      const cy = plot.y + plot.h - (c.y + 1) * cellH;
      const intensity = Math.min(1, Math.log1p(c.count) / Math.max(0.01, maxLogCount));

      ctx.fillStyle = getDensityColor(intensity);
      const cw = Math.max(2, cellW - 1);
      const ch = Math.max(2, cellH - 1);
      ctx.fillRect(cx + 0.5, cy + 0.5, cw, ch);

      if (c.errorCount > 0) {
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 1;
        ctx.strokeRect(cx + 0.5, cy + 0.5, cw, ch);
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(cx + cw - 3, cy + 1, 2.5, 2.5);
      }
    }
  } else {
    ctx.fillStyle = '#4b5563';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.fillText('No spans in selected window', plot.x + plot.w / 2, plot.y + plot.h / 2);
  }

  // Active persisted brush box
  if (activeFilterBox && heatmap) {
    const x1 =
      plot.x +
      ((activeFilterBox.startMs - heatmap.startMs) / Math.max(1, heatmap.endMs - heatmap.startMs)) *
        plot.w;
    const x2 =
      plot.x +
      ((activeFilterBox.endMs - heatmap.startMs) / Math.max(1, heatmap.endMs - heatmap.startMs)) *
        plot.w;
    const y1 = msToY(activeFilterBox.maxMs, plot.h, minMs, maxMs);
    const y2 = msToY(activeFilterBox.minMs, plot.h, minMs, maxMs);

    ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 1;
    ctx.fillRect(x1, y1, Math.max(4, x2 - x1), Math.max(4, y2 - y1));
    ctx.strokeRect(x1, y1, Math.max(4, x2 - x1), Math.max(4, y2 - y1));
  }

  // Active drag brush selection
  if (brushRect) {
    const rx = Math.min(brushRect.x1, brushRect.x2);
    const ry = Math.min(brushRect.y1, brushRect.y2);
    const rw = Math.abs(brushRect.x2 - brushRect.x1);
    const rh = Math.abs(brushRect.y2 - brushRect.y1);

    ctx.fillStyle = 'rgba(59, 130, 246, 0.16)';
    ctx.strokeStyle = '#60a5fa';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.setLineDash([]);
  }

  // Subtle dashed hover crosshair
  if (
    hoverPos &&
    hoverPos.x >= plot.x &&
    hoverPos.x <= plot.x + plot.w &&
    hoverPos.y >= plot.y &&
    hoverPos.y <= plot.y + plot.h
  ) {
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hoverPos.x, plot.y);
    ctx.lineTo(hoverPos.x, plot.y + plot.h);
    ctx.moveTo(plot.x, hoverPos.y);
    ctx.lineTo(plot.x + plot.w, hoverPos.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}
