import { fmtNum, clamp } from './utils.js';

export const DEFAULT_VIEW_COUNT = 60;
export const DEFAULT_WEEKLY_VIEW_COUNT = 52;
export const DEFAULT_MONTHLY_VIEW_COUNT = 26;
export const MIN_VIEW_COUNT = 15;

/**
 * 時間足ごとの既定表示本数を返す。
 */
export function getDefaultViewCountForTimeframe(timeframe = 'daily') {
  if (timeframe === 'monthly') return DEFAULT_MONTHLY_VIEW_COUNT;
  if (timeframe === 'weekly') return DEFAULT_WEEKLY_VIEW_COUNT;
  return DEFAULT_VIEW_COUNT;
}

/**
 * 現在の時間足に応じた描画対象バー配列と SMC 構造を解決する（月足 / 週足 / 日足）。
 */
export function resolveChartTimeframeContext(smc, state) {
  const timeframe = (state && state.timeframe) || 'daily';
  if (timeframe === 'weekly' && smc && smc.mtf && smc.mtf.weekly) {
    return {
      timeframe: 'weekly',
      bars: smc.mtf.weekly.bars || [],
      struct: smc.mtf.weekly
    };
  }
  if (timeframe === 'monthly' && smc && smc.mtf && smc.mtf.monthly) {
    return {
      timeframe: 'monthly',
      bars: smc.mtf.monthly.bars || [],
      struct: smc.mtf.monthly
    };
  }
  return {
    timeframe: 'daily',
    bars: (state && state.data) || [],
    struct: smc || {}
  };
}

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

/**
 * 日付文字列以上の最初のバーインデックスを探索する（上位足→下位足オーバーレイ X 座標マッピング用）。
 */
function findBarIndexByDate(bars, targetDate) {
  if (!bars || bars.length === 0 || !targetDate) return 0;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].date >= targetDate) return i;
  }
  return bars.length - 1;
}

/**
 * 上位足（週足・月足）FVG/IR オーバーレイの描画スタイル定義（日足と色・線種・ラベルで明確に区別）。
 */
const HTF_OVERLAY_STYLES = {
  weekly: {
    prefix: '[W]',
    fvgDash: [6, 3],
    fvgLineWidth: 1.5,
    bullFill: 'rgba(6, 182, 212, 0.13)',
    bullStroke: 'rgba(34, 211, 238, 0.8)',
    bullText: '#67e8f9',
    bearFill: 'rgba(249, 115, 22, 0.13)',
    bearStroke: 'rgba(251, 146, 60, 0.8)',
    bearText: '#fdba74',
    irDash: [8, 3, 2, 3],
    irLineWidth: 1.8,
    irBullStroke: '#22d3ee',
    irBullText: '#67e8f9',
    irBearStroke: '#fb923c',
    irBearText: '#fdba74',
    liqBslColor: '#38bdf8',
    liqSslColor: '#fb923c'
  },
  monthly: {
    prefix: '[M]',
    fvgDash: [10, 4],
    fvgLineWidth: 2,
    bullFill: 'rgba(99, 102, 241, 0.14)',
    bullStroke: 'rgba(129, 140, 248, 0.85)',
    bullText: '#c7d2fe',
    bearFill: 'rgba(217, 70, 239, 0.14)',
    bearStroke: 'rgba(232, 121, 249, 0.85)',
    bearText: '#f5d0fe',
    irDash: [12, 4],
    irLineWidth: 2.2,
    irBullStroke: '#a78bfa',
    irBullText: '#ddd6fe',
    irBearStroke: '#e879f9',
    irBearText: '#f5d0fe',
    liqBslColor: '#818cf8',
    liqSslColor: '#e879f9'
  }
};

/**
 * 水平線ラベルの衝突回避キュー。描画側は即時描画せず queueLabel で積み、
 * 全レイヤー描画後に resolveAndDrawLabels で Y 方向に 15px 間隔を確保して描く。
 */
export function createLabelQueue(bounds = null) {
  const q = [];
  q.bounds = bounds;
  return q;
}

export function queueLabel(queue, { text, x, y, color, bg = true, priority = 1 }) {
  if (!queue || !text || !Number.isFinite(x) || !Number.isFinite(y)) return;
  // プロット範囲外のラベルは持ち込まない（旧FVGラベルの上端溜まり防止）
  if (queue.bounds && (y < queue.bounds.top || y > queue.bounds.bottom)) return;
  queue.push({ text, x, y, color, bg, priority });
}

export function resolveLabelPositions(labels, measureWidth, bounds) {
  const minGap = 15;
  const items = (labels || []).map(l => ({
    ...l,
    width: measureWidth(l.text),
    y: Math.min(Math.max(l.y, bounds.top + 10), bounds.bottom - 4),
    x: Math.min(Math.max(l.x, bounds.left + 2), Math.max(bounds.left + 2, bounds.right - measureWidth(l.text) - 4))
  }));
  const xOverlaps = (a, b) => a.x < b.x + b.width + 6 && b.x < a.x + a.width + 6;

  // 優先度の高いラベル（キー水準・IR）から配置し、収まらない低優先度は落とす
  const order = [...items].sort((a, b) => (b.priority || 1) - (a.priority || 1) || a.y - b.y);
  const placed = [];
  for (const item of order) {
    let y = item.y;
    for (let iter = 0; iter < 60; iter++) {
      const conflict = placed.find(pl => xOverlaps(item, pl) && Math.abs(pl.y - y) < minGap);
      if (!conflict) break;
      y = conflict.y + minGap;
    }
    if (y > bounds.bottom - 4) {
      // 下に収まらなければ上方向を試す
      y = item.y;
      for (let iter = 0; iter < 60; iter++) {
        const conflict = placed.find(pl => xOverlaps(item, pl) && Math.abs(pl.y - y) < minGap);
        if (!conflict) break;
        y = conflict.y - minGap;
      }
    }
    if (y < bounds.top + 10 || y > bounds.bottom - 4) continue; // 配置不能は描画しない
    item.y = y;
    placed.push(item);
  }
  return placed.sort((a, b) => a.y - b.y);
}

function drawQueuedLabels(ctx, queue, geom) {
  if (!queue || queue.length === 0) return;
  const bounds = { left: geom.pad.left, right: geom.W - geom.pad.right, top: geom.pad.top, bottom: geom.H - geom.pad.bottom };
  const resolved = resolveLabelPositions(queue, t => ctx.measureText(t).width, bounds);
  ctx.save();
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.textAlign = 'left';
  for (const l of resolved) {
    if (l.bg) {
      ctx.fillStyle = 'rgba(7, 11, 20, 0.88)';
      ctx.fillRect(l.x - 3, l.y - 10, l.width + 6, 14);
    }
    ctx.fillStyle = l.color;
    ctx.fillText(l.text, l.x, l.y);
  }
  ctx.restore();
}

/**
 * X軸日付ラベルの間引き。最新ラベルを優先し、近すぎる直前ラベルを落とす。
 */
export function thinXAxisLabels(candidates, measureWidth, minExtraGap = 8) {
  const items = (candidates || []).map(c => ({ ...c, width: measureWidth(c.text) }));
  const kept = [];
  // 最新（最後）を先に確保し、右から左へ間引く
  for (let i = items.length - 1; i >= 0; i--) {
    const c = items[i];
    const conflict = kept.some(k => Math.abs(k.x - c.x) < (k.width + c.width) / 2 + minExtraGap);
    if (!conflict) kept.push(c);
  }
  return kept.sort((a, b) => a.x - b.x);
}

/**
 * 上位足（週足・月足）の未埋め FVG および直近 IR を現在のチャートへオーバーレイ描画する。
 */
function drawHtfFvgIrOverlay(ctx, htfStruct, tfKey, geom) {
  if (!htfStruct) return;
  const style = HTF_OVERLAY_STYLES[tfKey];
  if (!style) return;
  const { allBars, pad, W, minP, maxP, yOf, xOfOrig, labelQueue } = geom;

  // 1. 未埋め・一部埋め上位足 FVG ゾーン
  const fvgs = htfStruct.unfilledFvgs || (htfStruct.fvgs || []).filter(f => f.status !== '全埋め');
  fvgs.forEach(fvg => {
    // 現在の可視価格帯と交差しない遠いゾーンはスキップ（Y軸の視認性を維持）
    if (fvg.top < minP || fvg.bottom > maxP) return;

    const startIdx = findBarIndexByDate(allBars, fvg.startDate || fvg.date);
    const xStart = clamp(xOfOrig(startIdx), pad.left, W - pad.right - 20);
    const xEnd = W - pad.right;
    if (xEnd <= xStart) return;

    const yTop = yOf(fvg.top);
    const yBot = yOf(fvg.bottom);
    const h = Math.max(yBot - yTop, 3);
    const isBull = fvg.type === 'Bullish FVG';

    ctx.save();
    ctx.fillStyle = isBull ? style.bullFill : style.bearFill;
    ctx.fillRect(xStart, yTop, xEnd - xStart, h);

    ctx.strokeStyle = isBull ? style.bullStroke : style.bearStroke;
    ctx.lineWidth = style.fvgLineWidth;
    ctx.setLineDash(style.fvgDash);
    ctx.strokeRect(xStart, yTop, xEnd - xStart, h);

    // CE 50% ライン
    const yCe = yOf(fvg.ce);
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(xStart, yCe);
    ctx.lineTo(xEnd, yCe);
    ctx.stroke();
    ctx.restore();

    const lbl = `${style.prefix} ${isBull ? 'Bull FVG' : 'Bear FVG'} ${fvg.date.slice(0, 7)} (${Math.round(fvg.fillPct)}%埋)`;
    queueLabel(labelQueue, { text: lbl, x: xStart + 6, y: yTop + 12, color: isBull ? style.bullText : style.bearText });
  });

  // 2. 直近の上位足 Immediate Rebalance (IR) ライン
  const irCandidates = [];
  if (htfStruct.recentBearIr) irCandidates.push(htfStruct.recentBearIr);
  if (htfStruct.recentBullIr) irCandidates.push(htfStruct.recentBullIr);

  irCandidates.forEach(ir => {
    if (ir.price < minP || ir.price > maxP) return;
    const y = yOf(ir.price);
    const startIdx = findBarIndexByDate(allBars, ir.startDate || ir.date);
    const xStart = clamp(xOfOrig(startIdx), pad.left, W - pad.right - 40);
    const isBull = ir.type === 'Bullish IR';

    ctx.save();
    ctx.strokeStyle = isBull ? style.irBullStroke : style.irBearStroke;
    ctx.lineWidth = style.irLineWidth;
    ctx.globalAlpha = ir.broken ? 0.5 : 0.92;
    ctx.setLineDash(ir.broken ? [3, 4] : style.irDash);
    ctx.beginPath();
    ctx.moveTo(xStart, y);
    ctx.lineTo(W - pad.right, y);
    ctx.stroke();
    ctx.restore();

    const stateTxt = ir.broken ? '突破' : (ir.held ? '有効' : '検証待');
    const lbl = `${style.prefix} ${isBull ? 'Bull IR' : 'Bear IR'} ${fmtNum(ir.price, 0)} (${stateTxt})`;
    queueLabel(labelQueue, {
      text: lbl,
      x: xStart + 6,
      y: isBull ? y + 13 : y - 6,
      color: isBull ? style.irBullText : style.irBearText,
      priority: 3
    });
  });
}

/**
 * 上位足（週足・月足）の未消化スイング Liquidity (BSL/SSL) を水準線として任意オーバーレイ描画する。
 */
function drawHtfLiquidityOverlay(ctx, htfStruct, tfKey, geom) {
  if (!htfStruct || !htfStruct.swings) return;
  const style = HTF_OVERLAY_STYLES[tfKey];
  if (!style) return;
  const { pad, W, minP, maxP, yOf, labelQueue } = geom;

  // 可視レンジ内の未消化スイング高安（各最大直近3本）を描画
  const unsweptBsl = htfStruct.swings
    .filter(s => s.type === 'BSL' && !s.swept && s.price >= minP && s.price <= maxP)
    .slice(-3);
  const unsweptSsl = htfStruct.swings
    .filter(s => s.type === 'SSL' && !s.swept && s.price >= minP && s.price <= maxP)
    .slice(-3);

  [...unsweptBsl, ...unsweptSsl].forEach(s => {
    const y = yOf(s.price);
    const color = s.type === 'BSL' ? style.liqBslColor : style.liqSslColor;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(W - pad.right, y);
    ctx.stroke();
    ctx.restore();

    const lbl = `${style.prefix} ${s.type} ${fmtNum(s.price, 0)} (${s.date.slice(2, 7)})`;
    queueLabel(labelQueue, { text: lbl, x: pad.left + 6, y: s.type === 'BSL' ? y - 4 : y + 11, color });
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

  const { timeframe, bars: allBars, struct } = resolveChartTimeframeContext(smc, state);
  const total = allBars.length;
  if (total === 0) return null;

  const vp = computeViewport(total, state.viewStart, state.viewCount);
  state.viewStart = vp.start;
  state.viewCount = vp.count;

  const visibleBars = allBars.slice(vp.start, vp.end);
  const n = visibleBars.length;
  const isShowingLatest = vp.end >= total;
  const layers = state.layers || {};

  // Price bounds based on visible window (日足表示のレンジは現行を維持)
  let minP = Math.min(...visibleBars.map(b => b.l));
  let maxP = Math.max(...visibleBars.map(b => b.h));
  if (isShowingLatest && Number.isFinite(smc.curPrice)) {
    minP = Math.min(minP, smc.curPrice);
    maxP = Math.max(maxP, smc.curPrice);
  }
  if (timeframe === 'daily' && isShowingLatest && layers.pd && smc.activePd) {
    minP = Math.min(minP, smc.activePd.low);
    maxP = Math.max(maxP, smc.activePd.high);
  }
  const padRatio = timeframe === 'monthly' ? 0.10 : (timeframe === 'weekly' ? 0.08 : 0.06);
  const pPad = Math.max((maxP - minP) * padRatio, 50);
  // 月足は下端の Bull FVG 帯が見切れないよう下側マージンを厚くする
  minP -= timeframe === 'monthly' ? pPad * 1.6 : pPad;
  maxP += pPad;

  const yOf = (p) => pad.top + ((maxP - p) / (maxP - minP)) * plotH;
  const stepX = plotW / Math.max(n, 1);
  const xOfOrig = (origIdx) => pad.left + ((origIdx - vp.start) + 0.5) * stepX;

  const chartMeta = {
    timeframe,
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
    // 現在値タグと重なる右軸目盛りは省略する
    if (Math.abs(y - yOf(smc.curPrice)) >= 12) {
      ctx.fillText(fmtNum(p, 0), W - pad.right + 6, y + 3);
    }
  }

  const labelQueue = createLabelQueue({ top: pad.top, bottom: H - pad.bottom });

  // ---- Clipped Plot Area (layers + candles + markers) ----
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.left, pad.top, plotW, plotH);
  ctx.clip();

  // Layer: Premium / Discount & OTE Background Zones (日足または選択レンジ)
  if (layers.pd && smc.activePd) {
    const pd = smc.activePd;
    const yHigh = yOf(pd.high);
    const yEq = yOf(pd.eq);
    const yLow = yOf(pd.low);

    ctx.fillStyle = 'rgba(244, 63, 94, 0.05)';
    ctx.fillRect(pad.left, yHigh, plotW, yEq - yHigh);
    ctx.fillStyle = 'rgba(16, 185, 129, 0.05)';
    ctx.fillRect(pad.left, yEq, plotW, yLow - yEq);

    ctx.fillStyle = 'rgba(168, 85, 247, 0.10)';
    const yBOH = yOf(pd.bearOteHigh), yBOL = yOf(pd.bearOteLow);
    ctx.fillRect(pad.left, yBOH, plotW, yBOL - yBOH);
    const yBuOH = yOf(pd.bullOteHigh), yBuOL = yOf(pd.bullOteLow);
    ctx.fillRect(pad.left, yBuOH, plotW, yBuOL - yBuOH);

    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.65)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(pad.left, yEq);
    ctx.lineTo(W - pad.right, yEq);
    ctx.stroke();
    ctx.restore();
    queueLabel(labelQueue, { text: 'Eq 50%', x: pad.left + 6, y: yEq - 4, color: '#94a3b8', priority: 2 });
  }

  // Layer: Higher Timeframe Overlays (月足・週足 FVG/IR & 上位足 Liquidity)
  const overlayGeom = { allBars, pad, W, H, minP, maxP, yOf, xOfOrig, labelQueue };
  if (smc && smc.mtf) {
    if (timeframe === 'daily') {
      if (layers.monthlyFvgIr) {
        drawHtfFvgIrOverlay(ctx, smc.mtf.monthly, 'monthly', overlayGeom);
      }
      if (layers.weeklyFvgIr) {
        drawHtfFvgIrOverlay(ctx, smc.mtf.weekly, 'weekly', overlayGeom);
      }
      if (layers.htfLiquidity) {
        drawHtfLiquidityOverlay(ctx, smc.mtf.monthly, 'monthly', overlayGeom);
        drawHtfLiquidityOverlay(ctx, smc.mtf.weekly, 'weekly', overlayGeom);
      }
    } else if (timeframe === 'weekly') {
      if (layers.monthlyFvgIr) {
        drawHtfFvgIrOverlay(ctx, smc.mtf.monthly, 'monthly', overlayGeom);
      }
      if (layers.htfLiquidity) {
        drawHtfLiquidityOverlay(ctx, smc.mtf.monthly, 'monthly', overlayGeom);
      }
    }
  }

  // Layer: Active Timeframe FVG Boxes
  if (layers.fvg && struct.fvgs) {
    struct.fvgs.forEach(fvg => {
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

        queueLabel(labelQueue, {
          text: `${isBull ? 'Bull FVG' : 'Bear FVG'} (${Math.round(fvg.fillPct)}%埋)`,
          x: xStart + 4,
          y: yTop + 11,
          color: isBull ? '#6ee7b7' : '#fda4af'
        });
      }
    });
  }

  // Layer: Key Levels (pd/pw/pm 全6水準を対称・動的描画 — 日足タブ時)
  if (timeframe === 'daily' && layers.keyLevels && smc.keyLevels) {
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
      queueLabel(labelQueue, { text: item.tag, x: W - pad.right - tw - 6, y: y - 4, color: item.color, priority: 3 });
    });
  }

  // Layer: Active Timeframe Recent Immediate Rebalance (IR)
  if (layers.ir) {
    const irsToDraw = [];
    if (struct.recentBearIr) {
      irsToDraw.push({
        ir: struct.recentBearIr,
        label: `Bearish IR ${fmtNum(struct.recentBearIr.price, 0)}`,
        stroke: '#fbbf24',
        text: '#fcd34d',
        yOffset: -6
      });
    }
    if (struct.recentBullIr) {
      irsToDraw.push({
        ir: struct.recentBullIr,
        label: `Bullish IR ${fmtNum(struct.recentBullIr.price, 0)}`,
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
      queueLabel(labelQueue, {
        text: label,
        x: W - pad.right - tw - 10,
        y: yOffset < 0 ? y - 6 : y + 12,
        color: text,
        priority: 3
      });
    });
  }

  // Candlesticks (visible window)
  const candleW = Math.max(2, Math.min(20, stepX * 0.62));
  visibleBars.forEach((b, localIdx) => {
    const origIdx = vp.start + localIdx;
    const x = xOfOrig(origIdx);
    const isBull = b.c >= b.o;
    const isProvisional = Boolean(b.provisional);
    const isIncomplete = Boolean(b.incomplete) && timeframe !== 'daily';
    const isPartial = Boolean(b.partial);
    const color = isBull ? '#10b981' : '#f43f5e';
    const yO = yOf(b.o);
    const yC = yOf(b.c);
    const yH = yOf(b.h);
    const yL = yOf(b.l);

    ctx.save();
    if (isProvisional) {
      ctx.globalAlpha = 0.65;
    } else if (isIncomplete) {
      ctx.globalAlpha = 0.72;
    }

    // Wick (hidden if Institutional bodyOnly mode is active)
    if (!state.bodyOnly) {
      ctx.strokeStyle = isProvisional ? '#fbbf24' : (isIncomplete ? '#38bdf8' : color);
      ctx.lineWidth = (isProvisional || isIncomplete) ? 1.2 : 1.25;
      if (isProvisional || isIncomplete) ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(x, yH);
      ctx.lineTo(x, yL);
      ctx.stroke();
      if (isProvisional || isIncomplete) ctx.setLineDash([]);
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
    } else if (isIncomplete) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.strokeRect(x - candleW / 2 - 0.5, bodyTop - 0.5, candleW + 1, bodyH + 1);
      ctx.setLineDash([]);
      ctx.fillStyle = '#7dd3fc';
      ctx.font = 'bold 9px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText('進行中', x, Math.max(pad.top + 10, yH - 6));
      ctx.textAlign = 'left';
      ctx.font = '10px "JetBrains Mono", monospace';
    } else if (isPartial && timeframe !== 'daily') {
      // 週足・月足でデータ欠落候補を含む期間バーに小さな琥珀色ドットを付与
      ctx.fillStyle = '#fbbf24';
      ctx.beginPath();
      ctx.arc(x, Math.max(pad.top + 5, yH - 5), 2.3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  });

  // Layer: Active Timeframe Swing High (BSL) / Swing Low (SSL) Markers
  if (layers.liquidity && struct.swings) {
    struct.swings.forEach(s => {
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

  // 水平線ラベルを衝突回避して最前面に描画
  drawQueuedLabels(ctx, labelQueue, { pad, W, H });

  ctx.restore(); // end plot clip

  // X-axis date labels (時間足・表示本数に応じた書式、右端の重なりは間引く)
  const labelStride = Math.max(1, Math.ceil(n / 8));
  ctx.fillStyle = '#64748b';
  ctx.font = '10px "JetBrains Mono", monospace';
  const xCandidates = [];
  visibleBars.forEach((b, localIdx) => {
    if (localIdx % labelStride === 0 || localIdx === n - 1) {
      let dateLbl;
      if (timeframe === 'monthly') {
        dateLbl = b.period || b.date.slice(0, 7);
      } else if (timeframe === 'weekly') {
        dateLbl = n > 60 ? b.date.slice(2, 7) : b.date.slice(2);
      } else {
        dateLbl = n > 120 ? b.date.slice(2, 7) : b.date.slice(5);
      }
      xCandidates.push({ text: dateLbl, x: xOfOrig(vp.start + localIdx) });
    }
  });
  const xKept = thinXAxisLabels(xCandidates, t => ctx.measureText(t).width);
  ctx.textAlign = 'center';
  for (const c of xKept) {
    const half = c.width / 2;
    const cx = Math.min(Math.max(c.x, pad.left + half), W - pad.right + pad.right - half - 2);
    ctx.fillText(c.text, cx, H - 8);
  }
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
