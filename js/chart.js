import { fmtNum, clamp } from './utils.js';

export const DEFAULT_VIEW_COUNT = 60;
export const MIN_VIEW_COUNT = 15;

/**
 * 全データ本数に対し、有効な表示範囲 [start, end) を計算する。
 */
export function computeViewport(totalBars, viewStart, viewCount) {
  const total = Math.max(0, totalBars | 0);
  if (total === 0) {
    return { start: 0, end: 0, count: 0, maxStart: 0 };
  }
  const minCount = Math.min(MIN_VIEW_COUNT, total);
  const desiredCount = Number.isFinite(viewCount) && viewCount > 0 ? Math.round(viewCount) : DEFAULT_VIEW_COUNT;
  const count = clamp(desiredCount, minCount, total);
  const maxStart = Math.max(0, total - count);
  const start = Number.isFinite(viewStart)
    ? clamp(Math.round(viewStart), 0, maxStart)
    : maxStart;
  return { start, end: start + count, count, maxStart };
}

/**
 * 最新足が右端に来るように初期表示（直近 preferredCount 本）へリセットする。
 */
export function resetViewportToLatest(totalBars, preferredCount = DEFAULT_VIEW_COUNT) {
  const vp = computeViewport(totalBars, Infinity, preferredCount);
  return { viewStart: vp.start, viewCount: vp.count };
}

/**
 * 指定倍率でズーム（factor < 1 で拡大＝表示本数減、factor > 1 で縮小＝表示本数増）。
 */
export function zoomViewport(totalBars, viewStart, viewCount, factor, anchorRatio = 1) {
  const cur = computeViewport(totalBars, viewStart, viewCount);
  if (cur.count === 0) return { viewStart: 0, viewCount: 0 };
  const minCount = Math.min(MIN_VIEW_COUNT, totalBars);
  let nextCount = Math.round(cur.count * factor);
  if (nextCount === cur.count) {
    nextCount = factor < 1 ? cur.count - 5 : cur.count + 5;
  }
  nextCount = clamp(nextCount, minCount, totalBars);
  const ratio = clamp(anchorRatio, 0, 1);
  const anchorBar = cur.start + cur.count * ratio;
  const rawStart = Math.round(anchorBar - nextCount * ratio);
  const next = computeViewport(totalBars, rawStart, nextCount);
  return { viewStart: next.start, viewCount: next.count };
}

/**
 * 指定本数だけ左右にスクロール（deltaBars > 0 で未来方向へ、deltaBars < 0 で過去方向へ）。
 */
export function panViewport(totalBars, viewStart, viewCount, deltaBars) {
  const cur = computeViewport(totalBars, viewStart, viewCount);
  const next = computeViewport(totalBars, cur.start + deltaBars, cur.count);
  return { viewStart: next.start, viewCount: next.count };
}

/**
 * pd/pw/pm の6水準すべてを描画対象とし、同値（0.05%以内）の水準はラベルを統合、
 * EQH/EQL と一致（0.25%以内）する場合は動的に注記を付与する（PART-1/3）。
 */
export function buildKeyLevelDrawList(keyLevels, eqPools = []) {
  if (!keyLevels) return [];
  const rawEntries = [
    { key: 'pmHigh', k: keyLevels.pmHigh, tag: 'pmHigh', color: '#38bdf8' },
    { key: 'pwHigh', k: keyLevels.pwHigh, tag: 'pwHigh', color: '#818cf8' },
    { key: 'pdHigh', k: keyLevels.pdHigh, tag: 'pdHigh', color: '#a5b4fc' },
    { key: 'pdLow', k: keyLevels.pdLow, tag: 'pdLow', color: '#fda4af' },
    { key: 'pwLow', k: keyLevels.pwLow, tag: 'pwLow', color: '#38bdf8' },
    { key: 'pmLow', k: keyLevels.pmLow, tag: 'pmLow', color: '#f43f5e' }
  ].filter(e => e.k && Number.isFinite(e.k.price));

  const merged = [];
  for (const entry of rawEntries) {
    const existing = merged.find(
      m => Math.abs(m.price - entry.k.price) / Math.max(Math.abs(entry.k.price), 1) <= 0.0005
    );
    if (existing) {
      existing.tags.push(entry.tag);
      existing.swept = existing.swept || Boolean(entry.k.swept);
    } else {
      merged.push({
        price: entry.k.price,
        tags: [entry.tag],
        color: entry.color,
        swept: Boolean(entry.k.swept)
      });
    }
  }

  return merged.map(item => {
    const hasEqh = (eqPools || []).some(
      eq => eq.type === 'EQH' && Math.abs(eq.price - item.price) / Math.max(Math.abs(item.price), 1) <= 0.0025
    );
    const hasEql = (eqPools || []).some(
      eq => eq.type === 'EQL' && Math.abs(eq.price - item.price) / Math.max(Math.abs(item.price), 1) <= 0.0025
    );
    const tags = [...item.tags];
    if (hasEqh && tags.some(t => t.endsWith('High'))) tags.push('EQH');
    if (hasEql && tags.some(t => t.endsWith('Low'))) tags.push('EQL');
    return {
      price: item.price,
      tag: tags.join(' / '),
      color: item.color,
      swept: item.swept
    };
  });
}

// ==================== CANVAS CANDLESTICK & SMC CHART RENDERER ====================
export function drawChart(canvas, smc, state) {
  if (!canvas || !canvas.parentElement) return null;
  const rect = canvas.parentElement.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return null;

  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  canvas.width = Math.floor(rect.width * dpr);
  canvas.height = Math.floor(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(dpr, dpr);

  const W = rect.width;
  const H = rect.height;
  const pad = { top: 20, right: 76, bottom: 28, left: 12 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const allBars = state.data || [];
  const total = allBars.length;
  if (total === 0) return null;

  const vp = computeViewport(total, state.viewStart, state.viewCount);
  state.viewStart = vp.start;
  state.viewCount = vp.count;

  const visibleBars = allBars.slice(vp.start, vp.end);
  const n = visibleBars.length;
  const isShowingLatest = vp.end >= total;

  // Price bounds based on visible window (and active P/D / current price when viewing latest)
  let minP = Math.min(...visibleBars.map(b => b.l));
  let maxP = Math.max(...visibleBars.map(b => b.h));
  if (isShowingLatest && Number.isFinite(smc.curPrice)) {
    minP = Math.min(minP, smc.curPrice);
    maxP = Math.max(maxP, smc.curPrice);
  }
  if (isShowingLatest && state.layers.pd && smc.activePd) {
    minP = Math.min(minP, smc.activePd.low);
    maxP = Math.max(maxP, smc.activePd.high);
  }
  const pPad = Math.max((maxP - minP) * 0.06, 50);
  minP -= pPad;
  maxP += pPad;

  const yOf = (p) => pad.top + ((maxP - p) / (maxP - minP)) * plotH;
  const stepX = plotW / Math.max(n, 1);
  // 元配列のインデックス origIdx を表示座標へ変換
  const xOfOrig = (origIdx) => pad.left + ((origIdx - vp.start) + 0.5) * stepX;

  const chartMeta = {
    pad, plotW, plotH, stepX, minP, maxP,
    n, start: vp.start, end: vp.end, total,
    bars: allBars, visibleBars
  };

  // Background
  ctx.fillStyle = '#070b14';
  ctx.fillRect(0, 0, W, H);

  // Horizontal Grid Lines
  ctx.strokeStyle = 'rgba(51, 65, 85, 0.35)';
  ctx.lineWidth = 1;
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.fillStyle = '#64748b';
  ctx.textAlign = 'left';
  const gridSteps = 6;
  for (let g = 0; g <= gridSteps; g++) {
    const p = minP + ((maxP - minP) * g) / gridSteps;
    const y = Math.round(yOf(p)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(W - pad.right, y);
    ctx.stroke();
    ctx.fillText(fmtNum(p, 0), W - pad.right + 6, y + 3);
  }

  // ---- Clipped Plot Area (layers + candles + markers) ----
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.left, pad.top, plotW, plotH);
  ctx.clip();

  // Layer: Premium / Discount & OTE Background Zones
  if (state.layers.pd && smc.activePd) {
    const pd = smc.activePd;
    const yHigh = yOf(pd.high);
    const yEq = yOf(pd.eq);
    const yLow = yOf(pd.low);

    // Premium tint
    ctx.fillStyle = 'rgba(244, 63, 94, 0.05)';
    ctx.fillRect(pad.left, yHigh, plotW, yEq - yHigh);
    // Discount tint
    ctx.fillStyle = 'rgba(16, 185, 129, 0.05)';
    ctx.fillRect(pad.left, yEq, plotW, yLow - yEq);

    // OTE zones (Bearish OTE in Premium, Bullish OTE in Discount)
    ctx.fillStyle = 'rgba(168, 85, 247, 0.10)';
    const yBOH = yOf(pd.bearOteHigh), yBOL = yOf(pd.bearOteLow);
    ctx.fillRect(pad.left, yBOH, plotW, yBOL - yBOH);
    const yBuOH = yOf(pd.bullOteHigh), yBuOL = yOf(pd.bullOteLow);
    ctx.fillRect(pad.left, yBuOH, plotW, yBuOL - yBuOH);

    // Equilibrium 0.5 Line
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.65)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(pad.left, yEq);
    ctx.lineTo(W - pad.right, yEq);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('Eq 50%', pad.left + 6, yEq - 4);
  }

  // Layer: FVG Boxes
  if (state.layers.fvg && smc.fvgs) {
    smc.fvgs.forEach(fvg => {
      const isUnfilled = fvg.status !== '全埋め';
      const xStartRaw = xOfOrig(fvg.idx - 1);
      const xEndRaw = isUnfilled ? (W - pad.right) : xOfOrig(Math.min(total - 1, fvg.idx + 4));
      if (xEndRaw < pad.left || xStartRaw > W - pad.right) return;
      const xStart = Math.max(pad.left, xStartRaw);
      const xEnd = Math.min(W - pad.right, xEndRaw);
      if (xEnd <= xStart) return;

      const yTop = yOf(fvg.top);
      const yBot = yOf(fvg.bottom);
      const isBull = fvg.type === 'Bullish FVG';

      ctx.fillStyle = isBull
        ? (isUnfilled ? 'rgba(16, 185, 129, 0.18)' : 'rgba(16, 185, 129, 0.05)')
        : (isUnfilled ? 'rgba(244, 63, 94, 0.18)' : 'rgba(244, 63, 94, 0.05)');
      ctx.fillRect(xStart, yTop, xEnd - xStart, Math.max(yBot - yTop, 2));

      if (isUnfilled) {
        ctx.strokeStyle = isBull ? 'rgba(52, 211, 153, 0.65)' : 'rgba(251, 113, 133, 0.65)';
        ctx.lineWidth = 1;
        ctx.strokeRect(xStart, yTop, xEnd - xStart, Math.max(yBot - yTop, 2));

        // CE 50% dashed line
        const yCe = yOf(fvg.ce);
        ctx.save();
        ctx.strokeStyle = isBull ? 'rgba(52, 211, 153, 0.5)' : 'rgba(251, 113, 133, 0.5)';
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(xStart, yCe);
        ctx.lineTo(xEnd, yCe);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = isBull ? '#6ee7b7' : '#fda4af';
        ctx.fillText(`${isBull ? 'Bull FVG' : 'Bear FVG'} (${Math.round(fvg.fillPct)}%埋)`, xStart + 4, yTop + 11);
      }
    });
  }

  // Layer: Key Levels (pd/pw/pm 全6水準を対称・動的描画)
  if (state.layers.keyLevels && smc.keyLevels) {
    const keysToDraw = buildKeyLevelDrawList(smc.keyLevels, smc.eqPools);
    keysToDraw.forEach(item => {
      const y = yOf(item.price);
      if (y < pad.top - 10 || y > H - pad.bottom + 10) return;
      ctx.save();
      ctx.strokeStyle = item.color;
      ctx.globalAlpha = item.swept ? 0.38 : 0.65;
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(W - pad.right, y);
      ctx.stroke();
      ctx.restore();
      const tw = ctx.measureText(item.tag).width;
      ctx.fillStyle = item.color;
      ctx.fillText(item.tag, W - pad.right - tw - 6, y - 4);
    });
  }

  // Layer: Recent Immediate Rebalance (IR) — Bearish IR & Bullish IR を対称描画 (PART-3)
  if (state.layers.ir) {
    const irsToDraw = [];
    if (smc.recentBearIr) {
      irsToDraw.push({
        ir: smc.recentBearIr,
        label: `Bearish IR ${fmtNum(smc.recentBearIr.price, 0)}`,
        stroke: '#fbbf24',
        text: '#fcd34d',
        yOffset: -6
      });
    }
    if (smc.recentBullIr) {
      irsToDraw.push({
        ir: smc.recentBullIr,
        label: `Bullish IR ${fmtNum(smc.recentBullIr.price, 0)}`,
        stroke: '#34d399',
        text: '#6ee7b7',
        yOffset: 12
      });
    }
    irsToDraw.forEach(({ ir, label, stroke, text, yOffset }) => {
      const y = yOf(ir.price);
      const xStart = Math.max(pad.left, xOfOrig(Math.max(0, ir.idx - 1)));
      if (xStart >= W - pad.right) return;
      ctx.save();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.6;
      if (ir.broken) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(xStart, y);
      ctx.lineTo(W - pad.right, y);
      ctx.stroke();
      ctx.restore();
      const tw = ctx.measureText(label).width;
      const lx = W - pad.right - tw - 10;
      const boxY = yOffset < 0 ? y - 16 : y + 2;
      ctx.fillStyle = 'rgba(7, 11, 20, 0.85)';
      ctx.fillRect(lx - 4, boxY, tw + 8, 14);
      ctx.fillStyle = text;
      ctx.fillText(label, lx, boxY + 10);
    });
  }

  // Candlesticks (visible window)
  const candleW = Math.max(2, Math.min(18, stepX * 0.62));
  visibleBars.forEach((b, localIdx) => {
    const origIdx = vp.start + localIdx;
    const x = xOfOrig(origIdx);
    const isBull = b.c >= b.o;
    const isProvisional = Boolean(b.provisional);
    const color = isBull ? '#10b981' : '#f43f5e';
    const yO = yOf(b.o);
    const yC = yOf(b.c);
    const yH = yOf(b.h);
    const yL = yOf(b.l);

    ctx.save();
    if (isProvisional) {
      ctx.globalAlpha = 0.65;
    }

    // Wick (hidden if Institutional bodyOnly mode is active)
    if (!state.bodyOnly) {
      ctx.strokeStyle = isProvisional ? '#fbbf24' : color;
      ctx.lineWidth = isProvisional ? 1.2 : 1.25;
      if (isProvisional) ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(x, yH);
      ctx.lineTo(x, yL);
      ctx.stroke();
      if (isProvisional) ctx.setLineDash([]);
    }

    // Body
    const bodyTop = Math.min(yO, yC);
    const bodyH = Math.max(Math.abs(yC - yO), 1.5);
    ctx.fillStyle = isBull ? 'rgba(16, 185, 129, 0.88)' : 'rgba(244, 63, 94, 0.88)';
    ctx.fillRect(x - candleW / 2, bodyTop, candleW, bodyH);

    if (isProvisional) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.strokeRect(x - candleW / 2 - 0.5, bodyTop - 0.5, candleW + 1, bodyH + 1);
      ctx.setLineDash([]);
      ctx.fillStyle = '#fcd34d';
      ctx.font = 'bold 9px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText('未確定', x, Math.max(pad.top + 10, yH - 6));
      ctx.textAlign = 'left';
      ctx.font = '10px "JetBrains Mono", monospace';
    }
    ctx.restore();
  });

  // Layer: Swing High (BSL) / Swing Low (SSL) Markers
  if (state.layers.liquidity && smc.swings) {
    smc.swings.forEach(s => {
      if (s.idx < vp.start || s.idx >= vp.end) return;
      const x = xOfOrig(s.idx);
      const y = yOf(s.price);
      ctx.fillStyle = s.type === 'BSL' ? '#38bdf8' : '#fb7185';
      ctx.beginPath();
      if (s.type === 'BSL') {
        ctx.moveTo(x, y - 10);
        ctx.lineTo(x - 4, y - 4);
        ctx.lineTo(x + 4, y - 4);
      } else {
        ctx.moveTo(x, y + 10);
        ctx.lineTo(x - 4, y + 4);
        ctx.lineTo(x + 4, y + 4);
      }
      ctx.closePath();
      ctx.fill();
    });
  }

  // Current / Simulated Price Line
  const yCur = yOf(smc.curPrice);
  if (yCur >= pad.top && yCur <= H - pad.bottom) {
    ctx.save();
    ctx.strokeStyle = state.isSimulating ? '#38bdf8' : '#e2e8f0';
    ctx.lineWidth = state.isSimulating ? 1.8 : 1.2;
    ctx.setLineDash(state.isSimulating ? [6, 3] : [2, 2]);
    ctx.beginPath();
    ctx.moveTo(pad.left, yCur);
    ctx.lineTo(W - pad.right, yCur);
    ctx.stroke();
    ctx.restore();
  }

  // Hover Crosshair
  if (state.hoverIdx !== null && state.hoverIdx >= vp.start && state.hoverIdx < vp.end) {
    const hx = xOfOrig(state.hoverIdx);
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hx, pad.top);
    ctx.lineTo(hx, H - pad.bottom);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore(); // end plot clip

  // X-axis date labels (dynamic stride based on visible count)
  const labelStride = Math.max(1, Math.ceil(n / 8));
  ctx.fillStyle = '#64748b';
  ctx.font = '10px "JetBrains Mono", monospace';
  visibleBars.forEach((b, localIdx) => {
    if (localIdx % labelStride === 0 || localIdx === n - 1) {
      const x = xOfOrig(vp.start + localIdx);
      ctx.textAlign = 'center';
      const dateLbl = n > 120 ? b.date.slice(2, 7) : b.date.slice(5);
      ctx.fillText(dateLbl, x, H - 8);
    }
  });
  ctx.textAlign = 'left';

  // Price tag on right axis
  if (yCur >= pad.top - 10 && yCur <= H - pad.bottom + 10) {
    ctx.fillStyle = state.isSimulating ? '#0284c7' : '#334155';
    ctx.fillRect(W - pad.right + 2, yCur - 9, pad.right - 4, 18);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 10px "JetBrains Mono", monospace';
    ctx.fillText(fmtNum(smc.curPrice, 0), W - pad.right + 6, yCur + 3);
  }

  return chartMeta;
}
