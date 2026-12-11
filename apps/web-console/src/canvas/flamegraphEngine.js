import { getVisibleSliceRange } from './hitTest.js';

// Distinct restrained engineering palette; muted slate reserved for unchanged Diff spans
const SERVICE_COLORS = {
  'api-gateway': '#2563eb',
  'auth-service': '#6366f1',
  'catalog-service': '#0d9488',
  'checkout-service': '#d97706',
  'inventory-db': '#8b5cf6',
};

function hashColor(name) {
  if (SERVICE_COLORS[name]) return SERVICE_COLORS[name];
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  const hue = (Math.abs(h) % 90) + 195;
  return `hsl(${hue}, 48%, 46%)`;
}

function getDiffBarColor(diffEntry, maxDeltaUs, metricKey = 'deltaSelfUs') {
  if (!diffEntry) return '#3f3f46';
  if (diffEntry.classification === 'NEW_N_PLUS_1') return '#ef4444';

  const deltaUs = diffEntry[metricKey] ?? diffEntry.deltaTotalUs ?? 0;
  if (Math.abs(deltaUs) < 1000) return '#3f3f46';

  const intensity = Math.min(1, Math.abs(deltaUs) / Math.max(10_000, maxDeltaUs));
  if (deltaUs > 0) {
    // Continuous crimson ramp scaled by delta magnitude
    const alpha = 0.28 + 0.72 * intensity;
    return `rgba(239, 68, 68, ${alpha.toFixed(2)})`;
  }
  const alpha = 0.25 + 0.65 * intensity;
  return `rgba(16, 185, 129, ${alpha.toFixed(2)})`;
}

export const ROW_HEIGHT = 23;
export const ROW_GAP = 2;
export const HEADER_AXIS_H = 24;

export function formatUs(us) {
  if (us >= 1_000_000) return `${(us / 1_000_000).toFixed(2)}s`;
  if (us >= 1000) return `${(us / 1000).toFixed(2)}ms`;
  return `${Math.round(us)}µs`;
}

export function renderFlamegraph({
  canvas,
  flamegraph,
  camera,
  criticalPathMode,
  selectedSpanId,
  hoveredSpanId,
  diffByKey = null,
  diffMetricKey = 'deltaSelfUs',
}) {
  if (!canvas || !flamegraph) return;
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

  const viewSpanUs = Math.max(10, camera.viewEndUs - camera.viewStartUs);
  const pxPerUs = width / viewSpanUs;

  // Compute max delta for continuous Diff color scaling
  let maxDeltaUs = 10_000;
  if (diffByKey) {
    for (const d of Object.values(diffByKey)) {
      const val = Math.abs(d[diffMetricKey] ?? d.deltaTotalUs ?? 0);
      if (val > maxDeltaUs) maxDeltaUs = val;
    }
  }

  // Top microsecond/millisecond ruler
  ctx.fillStyle = '#111318';
  ctx.fillRect(0, 0, width, HEADER_AXIS_H);
  ctx.strokeStyle = '#22252e';
  ctx.beginPath();
  ctx.moveTo(0, HEADER_AXIS_H);
  ctx.lineTo(width, HEADER_AXIS_H);
  ctx.stroke();

  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  const tickCount = 8;
  for (let i = 0; i <= tickCount; i++) {
    const ratio = i / tickCount;
    const x = width * ratio;
    const offsetUs = camera.viewStartUs - flamegraph.minStartUs + viewSpanUs * ratio;
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.beginPath();
    ctx.moveTo(x, HEADER_AXIS_H);
    ctx.lineTo(x, height);
    ctx.stroke();

    if (i < tickCount) {
      ctx.fillStyle = '#6b7280';
      ctx.fillText(`+${formatUs(offsetUs)}`, x + 4, HEADER_AXIS_H / 2);
    }
  }

  const rows = flamegraph.rows || [];
  ctx.textBaseline = 'middle';

  for (let depth = 0; depth < rows.length; depth++) {
    const y = HEADER_AXIS_H + 6 + depth * (ROW_HEIGHT + ROW_GAP) - (camera.scrollY || 0);
    if (y + ROW_HEIGHT < HEADER_AXIS_H || y > height) continue;

    const row = rows[depth];
    const [firstIdx, lastIdx] = getVisibleSliceRange(row, camera.viewStartUs, camera.viewEndUs);

    let lastSubPixelX = -10;
    for (let i = firstIdx; i <= lastIdx; i++) {
      const span = row[i];
      const x1 = (span.startUs - camera.viewStartUs) * pxPerUs;
      const rawW = span.durationUs * pxPerUs;

      if (rawW < 1.5) {
        if (Math.floor(x1) === lastSubPixelX) continue;
        lastSubPixelX = Math.floor(x1);
      }

      const drawX = Math.max(0, x1);
      const drawW = Math.min(width - drawX, Math.max(1.2, rawW - (x1 < 0 ? -x1 : 0)));
      if (drawW <= 0) continue;

      const isDimmed = criticalPathMode && !span.isCritical;
      ctx.globalAlpha = isDimmed ? 0.25 : 1.0;

      if (diffByKey) {
        const key = `${span.serviceName}::${span.operationName}::${span.depth}`;
        ctx.fillStyle = getDiffBarColor(diffByKey[key], maxDeltaUs, diffMetricKey);
      } else if (span.statusCode === 'ERROR') {
        ctx.fillStyle = '#ef4444';
      } else {
        ctx.fillStyle = hashColor(span.serviceName);
      }

      ctx.fillRect(drawX, y, drawW, ROW_HEIGHT);

      // 2px crimson top-border tick on spans with attached ERROR logs
      if (span.hasErrorLog) {
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(drawX, y, drawW, 2);
      }

      if (criticalPathMode && span.isCritical) {
        ctx.fillStyle = '#fbbf24';
        ctx.fillRect(drawX, y + ROW_HEIGHT - 2, drawW, 2);
      }

      if (span.spanId === selectedSpanId || span.spanId === hoveredSpanId) {
        ctx.globalAlpha = 1.0;
        ctx.strokeStyle = span.spanId === selectedSpanId ? '#eceff4' : '#93c5fd';
        ctx.lineWidth = span.spanId === selectedSpanId ? 1.5 : 1;
        ctx.strokeRect(drawX + 0.5, y + 0.5, Math.max(1, drawW - 1), ROW_HEIGHT - 1);
      }

      if (drawW >= 40) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(drawX + 3, y, drawW - 6, ROW_HEIGHT);
        ctx.clip();
        ctx.fillStyle = isDimmed ? '#9ca3af' : '#f8fafc';
        ctx.font = '500 10.5px "JetBrains Mono", monospace';

        let label = `${span.serviceName}: ${span.operationName} (${formatUs(span.durationUs)})`;
        if (diffByKey) {
          const dKey = `${span.serviceName}::${span.operationName}::${span.depth}`;
          const dEntry = diffByKey[dKey];
          if (dEntry && dEntry.callMultiplier >= 3) {
            label = `×${dEntry.targetCount} ${span.operationName}`;
          }
        }
        ctx.fillText(label, drawX + 5, y + ROW_HEIGHT / 2);
        ctx.restore();
      }
    }
  }
  ctx.globalAlpha = 1.0;
}
