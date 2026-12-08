import { fmtNum, clamp } from './utils.js';
import {
  filterConfirmedBars,
  filterCompletedBars,
  parseIsoDateUtc,
  getCalendarWeekStart,
  getPreviousYearMonth,
  buildMultiTimeframeBars
} from './mtf.js';

// 既存テスト・呼び出し元の互換性維持のため日付・確定足ユーティリティを再エクスポート
export {
  filterConfirmedBars,
  filterCompletedBars,
  parseIsoDateUtc,
  getCalendarWeekStart,
  getPreviousYearMonth
};

/**
 * 最新確定足の日付を基準に、前暦週（月〜金）と前暦月のバー群および当週・当月バー群を抽出する（PART-2）。
 */
export function selectCalendarPrevPeriods(bars) {
  const n = bars.length;
  const last = bars[n - 1];
  const fallbackBars = bars.slice(0, Math.max(1, n - 1));

  // 当週・前暦週（月曜起点）
  const curWeekStart = getCalendarWeekStart(last.date);
  const curWeekBars = curWeekStart
    ? bars.filter(b => getCalendarWeekStart(b.date) === curWeekStart)
    : [last];
  let prevWeekBars = [];
  let prevWeekLabel = '前週';
  if (curWeekStart) {
    const curWeekStartDate = parseIsoDateUtc(curWeekStart);
    const targetPrevWeekStart = new Date(curWeekStartDate.getTime() - 7 * 86400000)
      .toISOString()
      .slice(0, 10);
    prevWeekBars = bars.filter(b => getCalendarWeekStart(b.date) === targetPrevWeekStart);
    if (prevWeekBars.length === 0) {
      // 全休週（年末年始等）の場合は、当週より前の直近の暦週を採用
      const priorWeekStarts = bars
        .map(b => getCalendarWeekStart(b.date))
        .filter(ws => ws && ws < curWeekStart)
        .sort();
      const latestPriorWeek = priorWeekStarts[priorWeekStarts.length - 1];
      if (latestPriorWeek) {
        prevWeekBars = bars.filter(b => getCalendarWeekStart(b.date) === latestPriorWeek);
      }
    }
  }
  if (prevWeekBars.length === 0) {
    prevWeekBars = fallbackBars;
  }
  if (prevWeekBars.length > 0) {
    const firstD = prevWeekBars[0].date;
    const lastD = prevWeekBars[prevWeekBars.length - 1].date;
    prevWeekLabel = firstD === lastD ? firstD : `${firstD}〜${lastD.slice(5)}`;
  }

  // 当月・前暦月（YYYY-MM）
  const lastYM = String(last.date || '').slice(0, 7);
  const curMonthBars = lastYM
    ? bars.filter(b => String(b.date || '').slice(0, 7) === lastYM)
    : [last];
  const targetPrevYM = getPreviousYearMonth(lastYM);
  let prevMonthBars = targetPrevYM
    ? bars.filter(b => String(b.date || '').slice(0, 7) === targetPrevYM)
    : [];
  let prevMonthYM = targetPrevYM || '';
  if (prevMonthBars.length === 0 && lastYM) {
    // 欠損月がある場合は当月より前の直近暦月のみを採用（複数月を混ぜない）
    const priorYMs = [...new Set(
      bars.map(b => String(b.date || '').slice(0, 7)).filter(ym => ym && ym < lastYM)
    )].sort();
    const latestPriorYM = priorYMs[priorYMs.length - 1];
    if (latestPriorYM) {
      prevMonthYM = latestPriorYM;
      prevMonthBars = bars.filter(b => String(b.date || '').slice(0, 7) === latestPriorYM);
    }
  }
  if (prevMonthBars.length === 0) {
    prevMonthBars = fallbackBars;
    prevMonthYM = prevMonthBars[0]?.date?.slice(0, 7) || '前月';
  }

  return {
    curWeekBars,
    prevWeekBars,
    prevWeekLabel,
    curMonthBars,
    prevMonthBars,
    prevMonthYM
  };
}

// ==================== GENERALIZED 3-CANDLE SMC PRIMITIVES (日足/週足/月足 共通) ====================

/**
 * 厳密3本足 Swing High (BSL) & Swing Low (SSL) を検出する（任意時間足対応）。
 */
export function detectSwings(bars, evalPrice, options = {}) {
  const {
    bodyOnly = false,
    origIndices = null,
    timeframe = 'daily'
  } = options;
  const n = (bars || []).length;
  if (n < 3) return [];

  const curPrice = Number.isFinite(evalPrice) ? evalPrice : bars[n - 1].c;
  const swings = [];

  for (let i = 1; i < n - 1; i++) {
    const mappedIdx = origIndices ? origIndices[i] : i;
    const hi = bodyOnly ? Math.max(bars[i].o, bars[i].c) : bars[i].h;
    const hiL = bodyOnly ? Math.max(bars[i - 1].o, bars[i - 1].c) : bars[i - 1].h;
    const hiR = bodyOnly ? Math.max(bars[i + 1].o, bars[i + 1].c) : bars[i + 1].h;
    if (hi > hiL && hi > hiR) {
      let swept = false, sweepIdx = -1, sweepDepth = 0;
      for (let j = i + 2; j < n; j++) {
        const testH = bodyOnly ? Math.max(bars[j].o, bars[j].c) : bars[j].h;
        if (testH > hi) {
          swept = true;
          if (sweepIdx === -1) sweepIdx = j;
          sweepDepth = Math.max(sweepDepth, testH - hi);
        }
      }
      if (curPrice > hi) {
        swept = true;
        if (sweepIdx === -1) sweepIdx = n - 1;
        sweepDepth = Math.max(sweepDepth, curPrice - hi);
      }
      const isShallow = swept && (sweepDepth / hi) < 0.0025;
      swings.push({
        type: 'BSL',
        timeframe,
        idx: mappedIdx,
        date: bars[i].date,
        price: hi,
        swept,
        sweepIdx,
        sweepDepth,
        isShallow
      });
    }

    const lo = bodyOnly ? Math.min(bars[i].o, bars[i].c) : bars[i].l;
    const loL = bodyOnly ? Math.min(bars[i - 1].o, bars[i - 1].c) : bars[i - 1].l;
    const loR = bodyOnly ? Math.min(bars[i + 1].o, bars[i + 1].c) : bars[i + 1].l;
    if (lo < loL && lo < loR) {
      let swept = false, sweepIdx = -1, sweepDepth = 0;
      for (let j = i + 2; j < n; j++) {
        const testL = bodyOnly ? Math.min(bars[j].o, bars[j].c) : bars[j].l;
        if (testL < lo) {
          swept = true;
          if (sweepIdx === -1) sweepIdx = j;
          sweepDepth = Math.max(sweepDepth, lo - testL);
        }
      }
      if (curPrice < lo) {
        swept = true;
        if (sweepIdx === -1) sweepIdx = n - 1;
        sweepDepth = Math.max(sweepDepth, lo - curPrice);
      }
      const isShallow = swept && (sweepDepth / lo) < 0.0025;
      swings.push({
        type: 'SSL',
        timeframe,
        idx: mappedIdx,
        date: bars[i].date,
        price: lo,
        swept,
        sweepIdx,
        sweepDepth,
        isShallow
      });
    }
  }
  return swings;
}

/**
 * Equal High (EQH) / Equal Low (EQL) を検出する（許容誤差 0.25%）。
 */
export function detectEqualPools(swings) {
  const eqPools = [];
  const bsls = (swings || []).filter(s => s.type === 'BSL');
  for (let i = 0; i < bsls.length; i++) {
    for (let j = i + 1; j < bsls.length; j++) {
      const diff = Math.abs(bsls[i].price - bsls[j].price);
      if (diff / bsls[i].price <= 0.0025) {
        const topPrice = Math.max(bsls[i].price, bsls[j].price);
        eqPools.push({
          type: 'EQH',
          dates: `${bsls[i].date} & ${bsls[j].date}`,
          price: topPrice,
          diff,
          swept: bsls[i].swept && bsls[j].swept
        });
      }
    }
  }
  const ssls = (swings || []).filter(s => s.type === 'SSL');
  for (let i = 0; i < ssls.length; i++) {
    for (let j = i + 1; j < ssls.length; j++) {
      const diff = Math.abs(ssls[i].price - ssls[j].price);
      if (diff / ssls[i].price <= 0.0025) {
        const botPrice = Math.min(ssls[i].price, ssls[j].price);
        eqPools.push({
          type: 'EQL',
          dates: `${ssls[i].date} & ${ssls[j].date}`,
          price: botPrice,
          diff,
          swept: ssls[i].swept && ssls[j].swept
        });
      }
    }
  }
  return eqPools;
}

/**
 * 3本足 Fair Value Gap (FVG) & CE 50%・埋め率を検出する（任意時間足対応）。
 */
export function detectFvgs(bars, evalPrice, options = {}) {
  const {
    isSimulating = false,
    origIndices = null,
    timeframe = 'daily'
  } = options;
  const n = (bars || []).length;
  if (n < 3) return [];

  const curPrice = Number.isFinite(evalPrice) ? evalPrice : bars[n - 1].c;
  const fvgs = [];

  for (let i = 1; i < n - 1; i++) {
    const mappedIdx = origIndices ? origIndices[i] : i;
    const startDate = bars[i - 1].startDate || bars[i - 1].date;
    const endDate = bars[i].endDate || bars[i].date;
    const confirmDate = bars[i + 1].date;

    // Bullish FVG (BISI): bar[i-1].h < bar[i+1].l
    if (bars[i - 1].h < bars[i + 1].l) {
      const bottom = bars[i - 1].h;
      const top = bars[i + 1].l;
      const ce = (top + bottom) / 2;
      let minTouch = top;
      for (let j = i + 2; j < n; j++) {
        minTouch = Math.min(minTouch, bars[j].l);
      }
      if (isSimulating) minTouch = Math.min(minTouch, curPrice);
      const fillPct = clamp(((top - minTouch) / (top - bottom)) * 100, 0, 100);
      const status = fillPct >= 99.5 ? '全埋め' : (fillPct > 0 ? '一部埋め' : '未埋め');
      fvgs.push({
        type: 'Bullish FVG',
        timeframe,
        idx: mappedIdx,
        date: bars[i].date,
        startDate,
        endDate,
        confirmDate,
        top,
        bottom,
        ce,
        fillPct,
        status
      });
    }
    // Bearish FVG (SIBI): bar[i-1].l > bar[i+1].h
    if (bars[i - 1].l > bars[i + 1].h) {
      const top = bars[i - 1].l;
      const bottom = bars[i + 1].h;
      const ce = (top + bottom) / 2;
      let maxTouch = bottom;
      for (let j = i + 2; j < n; j++) {
        maxTouch = Math.max(maxTouch, bars[j].h);
      }
      if (isSimulating) maxTouch = Math.max(maxTouch, curPrice);
      const fillPct = clamp(((maxTouch - bottom) / (top - bottom)) * 100, 0, 100);
      const status = fillPct >= 99.5 ? '全埋め' : (fillPct > 0 ? '一部埋め' : '未埋め');
      fvgs.push({
        type: 'Bearish FVG',
        timeframe,
        idx: mappedIdx,
        date: bars[i].date,
        startDate,
        endDate,
        confirmDate,
        top,
        bottom,
        ce,
        fillPct,
        status
      });
    }
  }
  return fvgs;
}

/**
 * 厳密3本足 Immediate Rebalance (IR) を検出する（任意時間足対応）。
 */
export function detectImmediateRebalances(bars, evalPrice, options = {}) {
  const {
    origIndices = null,
    timeframe = 'daily'
  } = options;
  const n = (bars || []).length;
  if (n < 3) return [];

  const curPrice = Number.isFinite(evalPrice) ? evalPrice : bars[n - 1].c;
  const irs = [];

  for (let i = 0; i < n - 2; i++) {
    const mappedIdx = origIndices ? origIndices[i + 1] : (i + 1);
    const startDate = bars[i].startDate || bars[i].date;

    // Bullish IR: bar[i+1].c > bar[i].h -> bar[i].h acts as support on bar[i+2]
    if (bars[i + 1].c > bars[i].h) {
      const line = bars[i].h;
      const tested = bars[i + 2].l <= line * 1.001;
      const held = tested && bars[i + 2].c > line;
      const broken = bars[i + 2].c < line || curPrice < line;
      irs.push({
        type: 'Bullish IR',
        timeframe,
        idx: mappedIdx,
        date: bars[i + 1].date,
        startDate,
        testDate: bars[i + 2].date,
        price: line,
        tested,
        held,
        broken,
        isRecent: i >= n - 4
      });
    }
    // Bearish IR: bar[i+1].c < bar[i].l -> bar[i].l acts as resistance on bar[i+2]
    if (bars[i + 1].c < bars[i].l) {
      const line = bars[i].l;
      const tested = bars[i + 2].h >= line * 0.999;
      const held = tested && bars[i + 2].c < line;
      const broken = bars[i + 2].c > line || curPrice > line;
      irs.push({
        type: 'Bearish IR',
        timeframe,
        idx: mappedIdx,
        date: bars[i + 1].date,
        startDate,
        testDate: bars[i + 2].date,
        price: line,
        tested,
        held,
        broken,
        isRecent: i >= n - 4
      });
    }
  }
  return irs;
}

/**
 * 任意時間足（月足 / 週足 / 日足）のバー配列に対して、
 * 3本足 Swing (BSL/SSL)・EQH/EQL・FVG・Immediate Rebalance を一括検出する（TODO-4）。
 *
 * DECISIONS.md Phase 2 追加決定:
 * 週足・月足（HTF）では進行中（incomplete: true）バーを表示用 bars に残しつつ、
 * SMC 構造検出（Swing/FVG/IR）の入力からは除外し、完成した期間のみで判定する。
 */
export function analyzeTimeframeStructure(bars, evalPrice, options = {}) {
  const {
    bodyOnly = false,
    isSimulating = false,
    origIndices = null,
    timeframe = 'daily',
    excludeIncomplete = (timeframe === 'weekly' || timeframe === 'monthly')
  } = options;
  const safeBars = bars || [];
  let evalBars = safeBars;
  let evalOrigIndices = origIndices;
  let hasIncomplete = false;
  if (excludeIncomplete) {
    const filtered = filterCompletedBars(safeBars);
    evalBars = filtered.completed;
    hasIncomplete = filtered.hasIncomplete;
    evalOrigIndices = origIndices
      ? filtered.origIndices.map(idx => origIndices[idx])
      : filtered.origIndices;
  }

  const swings = detectSwings(evalBars, evalPrice, { bodyOnly, origIndices: evalOrigIndices, timeframe });
  const eqPools = detectEqualPools(swings);
  const fvgs = detectFvgs(evalBars, evalPrice, { isSimulating, origIndices: evalOrigIndices, timeframe });
  const irs = detectImmediateRebalances(evalBars, evalPrice, { origIndices: evalOrigIndices, timeframe });

  const unfilledFvgs = fvgs.filter(f => f.status !== '全埋め');
  const activeUnfilledBullFvg = unfilledFvgs.filter(f => f.type === 'Bullish FVG').slice(-1)[0] || null;
  const activeUnfilledBearFvg = unfilledFvgs.filter(f => f.type === 'Bearish FVG').slice(-1)[0] || null;
  const recentBearIr = irs.filter(r => r.type === 'Bearish IR' && r.isRecent).slice(-1)[0] || null;
  const recentBullIr = irs.filter(r => r.type === 'Bullish IR' && r.isRecent).slice(-1)[0] || null;

  return {
    timeframe,
    bars: safeBars,
    completedBars: evalBars,
    completedCount: evalBars.length,
    hasIncomplete,
    swings,
    eqPools,
    fvgs,
    unfilledFvgs,
    irs,
    recentBearIr,
    recentBullIr,
    activeUnfilledBullFvg,
    activeUnfilledBearFvg
  };
}

/**
 * 上位足支配（月足 > 週足 > 日足）のスコア補正を算出する（HTF枠 ±10 の内側で適用）。
 *
 * 【HTF スコア反映ルール（Bull/Bear 完全対称・総枠 ±10 は不変）】
 * 1. 月足 IR（直近 isRecent）:
 *    - Bearish IR がテスト保持・有効 (!broken && held && curPrice <= price) : -4
 *    - Bearish IR を上抜け無効化 (broken && curPrice > price)              : +3
 *    - Bullish IR がテスト保持・有効 (!broken && held && curPrice >= price) : +4
 *    - Bullish IR を下抜け無効化 (broken && curPrice < price)              : -3
 * 2. 週足 IR（直近 isRecent）:
 *    - Bearish IR がテスト保持・有効 (!broken && held && curPrice <= price) : -3
 *    - Bearish IR を上抜け無効化 (broken && curPrice > price)              : +2
 *    - Bullish IR がテスト保持・有効 (!broken && held && curPrice >= price) : +3
 *    - Bullish IR を下抜け無効化 (broken && curPrice < price)              : -2
 * 3. 月足 FVG（未埋め・現在値がゾーン内 bottom <= curPrice <= top）:
 *    - Bullish FVG 内: CE 以下 (curPrice <= ce) = +4（サポート反発帯） / CE 超 = -2（CE 吸引）
 *    - Bearish FVG 内: CE 以上 (curPrice >= ce) = -4（レジスタンス反落帯） / CE 未満 = +2（CE 吸引）
 * 4. 週足 FVG（未埋め・現在値がゾーン内 bottom <= curPrice <= top）:
 *    - Bullish FVG 内: CE 以下 (curPrice <= ce) = +3（サポート反発帯） / CE 超 = -1（CE 吸引）
 *    - Bearish FVG 内: CE 以上 (curPrice >= ce) = -3（レジスタンス反落帯） / CE 未満 = +1（CE 吸引）
 *
 * ※未テストの IR (!tested && !broken) および現在値がゾーン外の FVG は 0 とし、
 *   3本目の検証確認や価格到達前の誤発火を防ぐ。
 */
export function evaluateHtfMtfAdjustment(weeklyStruct, monthlyStruct, curPrice) {
  let delta = 0;
  const notes = [];

  const getIncompleteDateSet = (struct) => {
    const set = new Set();
    if (struct && Array.isArray(struct.bars)) {
      for (const b of struct.bars) {
        if (b && b.incomplete && b.date) set.add(b.date);
      }
    }
    return set;
  };

  const isIrIncomplete = (ir, incompleteDates) => Boolean(
    !ir || ir.incomplete || incompleteDates.has(ir.date) || incompleteDates.has(ir.testDate)
  );

  const isFvgIncomplete = (fvg, incompleteDates) => Boolean(
    !fvg || fvg.incomplete || incompleteDates.has(fvg.date) || incompleteDates.has(fvg.confirmDate)
  );

  const evalIr = (struct, label, heldWeight, brokenWeight) => {
    if (!struct) return;
    const incompleteDates = getIncompleteDateSet(struct);
    const { recentBearIr, recentBullIr } = struct;
    if (recentBearIr && !isIrIncomplete(recentBearIr, incompleteDates)) {
      if (!recentBearIr.broken && recentBearIr.held && curPrice <= recentBearIr.price) {
        delta -= heldWeight;
        notes.push(`${label}Bearish IR(${fmtNum(recentBearIr.price)})がレジスタンスとして有効(${-heldWeight})。`);
      } else if (recentBearIr.broken && curPrice > recentBearIr.price) {
        delta += brokenWeight;
        notes.push(`${label}Bearish IR(${fmtNum(recentBearIr.price)})を上抜け無効化(+${brokenWeight})。`);
      }
    }
    if (recentBullIr && !isIrIncomplete(recentBullIr, incompleteDates)) {
      if (!recentBullIr.broken && recentBullIr.held && curPrice >= recentBullIr.price) {
        delta += heldWeight;
        notes.push(`${label}Bullish IR(${fmtNum(recentBullIr.price)})がサポートとして有効(+${heldWeight})。`);
      } else if (recentBullIr.broken && curPrice < recentBullIr.price) {
        delta -= brokenWeight;
        notes.push(`${label}Bullish IR(${fmtNum(recentBullIr.price)})を下抜け無効化(${-brokenWeight})。`);
      }
    }
  };

  const evalFvgZone = (struct, label, reactWeight, magnetWeight) => {
    if (!struct || !struct.unfilledFvgs) return;
    const incompleteDates = getIncompleteDateSet(struct);
    const validFvgs = struct.unfilledFvgs.filter(f => !isFvgIncomplete(f, incompleteDates));
    const inBullFvg = validFvgs
      .filter(f => f.type === 'Bullish FVG' && curPrice >= f.bottom && curPrice <= f.top)
      .slice(-1)[0] || null;
    if (inBullFvg) {
      if (curPrice <= inBullFvg.ce) {
        delta += reactWeight;
        notes.push(`${label}Bullish FVG(${fmtNum(inBullFvg.bottom, 0)}〜${fmtNum(inBullFvg.top, 0)})のCE以下サポート反発帯(+${reactWeight})。`);
      } else {
        delta -= magnetWeight;
        notes.push(`${label}Bullish FVG(${fmtNum(inBullFvg.bottom, 0)}〜${fmtNum(inBullFvg.top, 0)})のCE(${fmtNum(inBullFvg.ce, 0)})へ吸引中(${-magnetWeight})。`);
      }
    }

    const inBearFvg = validFvgs
      .filter(f => f.type === 'Bearish FVG' && curPrice >= f.bottom && curPrice <= f.top)
      .slice(-1)[0] || null;
    if (inBearFvg) {
      if (curPrice >= inBearFvg.ce) {
        delta -= reactWeight;
        notes.push(`${label}Bearish FVG(${fmtNum(inBearFvg.bottom, 0)}〜${fmtNum(inBearFvg.top, 0)})のCE以上レジスタンス反落帯(${-reactWeight})。`);
      } else {
        delta += magnetWeight;
        notes.push(`${label}Bearish FVG(${fmtNum(inBearFvg.bottom, 0)}〜${fmtNum(inBearFvg.top, 0)})のCE(${fmtNum(inBearFvg.ce, 0)})へ吸引中(+${magnetWeight})。`);
      }
    }
  };

  // 月足（最上位）→ 週足の順で評価
  evalIr(monthlyStruct, '月足', 4, 3);
  evalIr(weeklyStruct, '週足', 3, 2);
  evalFvgZone(monthlyStruct, '月足', 4, 2);
  evalFvgZone(weeklyStruct, '週足', 3, 1);

  return { delta, notes };
}

// ==================== SMC ANALYSIS ENGINE (YUKI.WORLD ICT COMPLIANT) ====================
export function analyzeSMC(rawBars, evalPrice, options = {}) {
  const {
    bodyOnly = false,
    pdAnchor = 'monthly',
    isSimulating = false
  } = options;

  // OPEN-3 決定: SMC 構造検出は確定足のみを対象にする（provisional バーは入力から除外）
  const mtfBars = buildMultiTimeframeBars(rawBars);
  const { bars, origIndices, hasProvisional } = mtfBars.daily;
  const n = bars.length;

  if (n < 3) {
    const fallbackPrice = Number.isFinite(evalPrice) ? evalPrice : (bars[n - 1]?.c ?? 0);
    const emptyWeekly = {
      ...analyzeTimeframeStructure(mtfBars.weekly.bars, fallbackPrice, { bodyOnly, isSimulating, timeframe: 'weekly' }),
      partialCount: mtfBars.weekly.partialCount
    };
    const emptyMonthly = {
      ...analyzeTimeframeStructure(mtfBars.monthly.bars, fallbackPrice, { bodyOnly, isSimulating, timeframe: 'monthly' }),
      partialCount: mtfBars.monthly.partialCount
    };
    return {
      swings: [], fvgs: [], irs: [], eqPools: [], keyLevels: {},
      pdRanges: {}, activePd: null, bias: { score: 0, label: 'Neutral', program: '観察モード', components: [] },
      dol: null, scenarios: {}, confluenceStrict: evaluateConfluenceStrict(bars),
      curPrice: fallbackPrice,
      recentBearIr: null, recentBullIr: null, activeUnfilledBullFvg: null, activeUnfilledBearFvg: null,
      confirmedCount: n, hasProvisional, latestConfirmedDate: bars[n - 1]?.date || '',
      mtf: {
        weekly: emptyWeekly,
        monthly: emptyMonthly,
        dataQuality: mtfBars.dataQuality,
        htfAdjustment: { baseScore: 0, delta: 0, finalScore: 0, notes: [] }
      }
    };
  }

  const last = bars[n - 1];
  const prev = bars[n - 2];
  const curPrice = Number.isFinite(evalPrice) ? evalPrice : last.c;

  // 1 & 2 & 4 & 5. 日足 3本足 Swing (BSL/SSL), EQH/EQL, FVG, IR（共通プリミティブ使用）
  const dailyStruct = analyzeTimeframeStructure(bars, curPrice, {
    bodyOnly,
    isSimulating,
    origIndices,
    timeframe: 'daily'
  });
  const {
    swings,
    eqPools,
    fvgs,
    irs,
    activeUnfilledBullFvg,
    activeUnfilledBearFvg,
    recentBearIr,
    recentBullIr
  } = dailyStruct;

  // Phase 2: 週足・月足の上位足 SMC 検出（日足と同一の3本足ロジック）
  const weeklyStruct = {
    ...analyzeTimeframeStructure(mtfBars.weekly.bars, curPrice, {
      bodyOnly,
      isSimulating,
      timeframe: 'weekly'
    }),
    partialCount: mtfBars.weekly.partialCount
  };
  const monthlyStruct = {
    ...analyzeTimeframeStructure(mtfBars.monthly.bars, curPrice, {
      bodyOnly,
      isSimulating,
      timeframe: 'monthly'
    }),
    partialCount: mtfBars.monthly.partialCount
  };

  // 3. Special Key Liquidity: pdHigh/pdLow, pwHigh/pwLow, pmHigh/pmLow (PART-2: 暦週・暦月ベース)
  const pdHigh = prev.h;
  const pdLow = prev.l;
  const {
    curWeekBars,
    prevWeekBars,
    prevWeekLabel,
    curMonthBars,
    prevMonthBars,
    prevMonthYM
  } = selectCalendarPrevPeriods(bars);
  const pwHigh = Math.max(...prevWeekBars.map(b => b.h));
  const pwLow = Math.min(...prevWeekBars.map(b => b.l));
  const pmHigh = Math.max(...prevMonthBars.map(b => b.h));
  const pmLow = Math.min(...prevMonthBars.map(b => b.l));

  const curWeekMaxH = Math.max(...curWeekBars.map(b => b.h), curPrice);
  const curWeekMinL = Math.min(...curWeekBars.map(b => b.l), curPrice);
  const curMonthMaxH = Math.max(...curMonthBars.map(b => b.h), curPrice);
  const curMonthMinL = Math.min(...curMonthBars.map(b => b.l), curPrice);

  const keyLevels = {
    pdHigh: { label: 'pdHigh (前日高値)', price: pdHigh, date: prev.date, swept: Math.max(last.h, curPrice) > pdHigh },
    pdLow: { label: 'pdLow (前日安値)', price: pdLow, date: prev.date, swept: Math.min(last.l, curPrice) < pdLow },
    pwHigh: { label: 'pwHigh (前週高値)', price: pwHigh, date: prevWeekLabel, barCount: prevWeekBars.length, swept: curWeekMaxH > pwHigh },
    pwLow: { label: 'pwLow (前週安値)', price: pwLow, date: prevWeekLabel, barCount: prevWeekBars.length, swept: curWeekMinL < pwLow },
    pmHigh: { label: 'pmHigh (前月高値)', price: pmHigh, date: prevMonthYM, barCount: prevMonthBars.length, swept: curMonthMaxH > pmHigh },
    pmLow: { label: 'pmLow (前月安値)', price: pmLow, date: prevMonthYM, barCount: prevMonthBars.length, swept: curMonthMinL < pmLow }
  };

  // 6. Premium / Discount & OTE Ranges
  const calcPd = (name, high, low, directionHint) => {
    const range = Math.max(high - low, 1);
    const eq = (high + low) / 2;
    const pct = ((curPrice - low) / range) * 100; // 100% = High, 0% = Low
    const zone = pct >= 50 ? 'Premium' : 'Discount';
    const bearOteLow = low + range * 0.62;
    const bearOteSweet = low + range * 0.705;
    const bearOteHigh = low + range * 0.79;
    const bullOteHigh = high - range * 0.62;
    const bullOteSweet = high - range * 0.705;
    const bullOteLow = high - range * 0.79;

    let oteState = 'OTE外';
    if (curPrice >= bearOteLow && curPrice <= bearOteHigh) oteState = 'Bearish OTE (Deep Premium)';
    else if (curPrice >= bullOteLow && curPrice <= bullOteHigh) oteState = 'Bullish OTE (Deep Discount)';

    return {
      name, high, low, eq, pct, zone, directionHint,
      bearOteLow, bearOteSweet, bearOteHigh,
      bullOteLow, bullOteSweet, bullOteHigh,
      oteState
    };
  };

  const swingWindow = bars.slice(Math.max(0, n - 12));
  const latestHighBar = swingWindow.reduce((a, b) => b.h > a.h ? b : a, bars[n - 1]);
  const latestLowBar = swingWindow.reduce((a, b) => b.l < a.l ? b : a, bars[n - 1]);
  const pmHighBar = prevMonthBars.reduce((a, b) => b.h > a.h ? b : a, prevMonthBars[0]);
  const pmLowBar = prevMonthBars.reduce((a, b) => b.l < a.l ? b : a, prevMonthBars[0]);
  const isMonthlyBearishLeg = pmHighBar.date <= pmLowBar.date;
  const isSwingBullishLeg = latestLowBar.date <= latestHighBar.date;
  const shortDate = (d) => String(d || '').slice(5).replace('-', '/');

  const pdRanges = {
    monthly: calcPd(
      `${prevMonthYM}レンジ (${isMonthlyBearishLeg ? 'pmH→pmL' : 'pmL→pmH'})`,
      pmHigh,
      pmLow,
      isMonthlyBearishLeg ? 'Bearish Leg' : 'Bullish Leg'
    ),
    swing: calcPd(
      `${isSwingBullishLeg ? '短期上昇波' : '短期下落波'} (${shortDate(isSwingBullishLeg ? latestLowBar.date : latestHighBar.date)}→${shortDate(isSwingBullishLeg ? latestHighBar.date : latestLowBar.date)})`,
      latestHighBar.h,
      latestLowBar.l,
      isSwingBullishLeg ? 'Bullish Leg' : 'Bearish Leg'
    ),
    weekly: calcPd(`前週レンジ (${prevWeekLabel})`, pwHigh, pwLow, 'Weekly Leg')
  };
  const activePd = pdRanges[pdAnchor] || pdRanges.monthly;

  // 7. Directional Bias Scoring Engine (-100 to +100)
  // 配点総枠固定 (DECISIONS.md OPEN-2): Liquidity ±35 / FVG・IR ±30 / P/D ±25 / HTF ±10

  // Component 1: Liquidity Sweep & Magnet (-35 to +35)
  let liqScore = 0;
  const liqNotes = [];
  const sweptRecentBslSwing = swings.filter(s => s.type === 'BSL' && s.swept && s.sweepIdx >= n - 3).slice(-1)[0] || null;
  const sweptRecentSslSwing = swings.filter(s => s.type === 'SSL' && s.swept && s.sweepIdx >= n - 3).slice(-1)[0] || null;
  const sweptRecentBsl = Boolean(sweptRecentBslSwing);
  const sweptRecentSsl = Boolean(sweptRecentSslSwing);

  if (sweptRecentBsl && curPrice < pdHigh) {
    liqScore -= 22;
    liqNotes.push('直近BSLスイープ後の反落（Sell側へシフト）。');
  }
  if (sweptRecentSsl && curPrice > pdLow) {
    liqScore += 22;
    liqNotes.push('直近SSLスイープ後の反発（Buy側へシフト）。');
  }

  const distToPwLowPct = curPrice > 0 ? ((curPrice - pwLow) / curPrice) * 100 : 0;
  if (!keyLevels.pwLow.swept && distToPwLowPct > 0 && distToPwLowPct < 2.2) {
    liqScore -= 13;
    liqNotes.push(`未消化pwLow(${fmtNum(pwLow)})が直下で強力吸引。`);
  } else if (keyLevels.pwLow.swept && curPrice < pwLow && curPrice > pmLow) {
    liqScore += 12;
    liqNotes.push(`pwLow(${fmtNum(pwLow)})をスイープ済（下値狩り完了→反発余地）。`);
  }

  const distToPwHighPct = curPrice > 0 ? ((pwHigh - curPrice) / curPrice) * 100 : 0;
  if (!keyLevels.pwHigh.swept && distToPwHighPct > 0 && distToPwHighPct < 2.2) {
    liqScore += 13;
    liqNotes.push(`未消化pwHigh(${fmtNum(pwHigh)})が直上で強力吸引。`);
  } else if (keyLevels.pwHigh.swept && curPrice > pwHigh && curPrice < pmHigh) {
    liqScore -= 12;
    liqNotes.push(`pwHigh(${fmtNum(pwHigh)})をスイープ済（上値狩り完了→反落余地）。`);
  }

  if (keyLevels.pdLow.swept && curPrice > pwLow) {
    liqScore += 5;
    liqNotes.push('pdLowスイープ済。');
  }
  if (keyLevels.pdHigh.swept && curPrice < pwHigh) {
    liqScore -= 5;
    liqNotes.push('pdHighスイープ済。');
  }

  if (curPrice > pdHigh) {
    liqScore += 28;
    liqNotes.push('pdHighを上抜け、上位pwHigh/pmHighへ向かうBuy Program。');
  } else if (curPrice < pdLow) {
    liqScore -= 28;
    liqNotes.push('pdLowを下抜け、下位pwLow/pmLowへ向かうSell Program。');
  }

  if (curPrice > pmHigh) {
    liqScore += 25;
    liqNotes.push('前月高値(pmHigh)・EQHを突破。上値探索モード。');
  } else if (curPrice < pmLow) {
    liqScore -= 25;
    liqNotes.push('前月安値(pmLow)・EQLを一掃。下値探索モード。');
  }

  const liqNote = liqNotes.length ? liqNotes.join(' ') : '主要Liquidity（pd/pw/pm・BSL/SSL）は中立圏で次のスイープ待ち。';
  liqScore = clamp(Math.round(liqScore), -35, 35);

  // Component 2: FVG & Immediate Rebalance (-30 to +30)
  let fvgIrScore = 0;
  const fvgIrNotes = [];
  if (recentBearIr) {
    if (!recentBearIr.broken && curPrice <= recentBearIr.price) {
      fvgIrScore -= 18;
      fvgIrNotes.push(`日足Bearish IR(${fmtNum(recentBearIr.price)})がレジスタンスとして有効。`);
    } else if (curPrice > recentBearIr.price) {
      fvgIrScore += 18;
      fvgIrNotes.push(`日足Bearish IR(${fmtNum(recentBearIr.price)})を上抜け無効化（強気転換）。`);
    }
  }
  if (recentBullIr) {
    if (!recentBullIr.broken && curPrice >= recentBullIr.price) {
      fvgIrScore += 18;
      fvgIrNotes.push(`日足Bullish IR(${fmtNum(recentBullIr.price)})がサポートとして有効。`);
    } else if (curPrice < recentBullIr.price) {
      fvgIrScore -= 18;
      fvgIrNotes.push(`日足Bullish IR(${fmtNum(recentBullIr.price)})を下抜け無効化（弱気転換）。`);
    }
  }
  if (activeUnfilledBullFvg) {
    if (curPrice > activeUnfilledBullFvg.bottom && curPrice <= activeUnfilledBullFvg.top * 1.015) {
      if (curPrice > activeUnfilledBullFvg.ce) {
        fvgIrScore -= 8;
        fvgIrNotes.push(`日足Bullish FVG(${fmtNum(activeUnfilledBullFvg.bottom)}〜${fmtNum(activeUnfilledBullFvg.top)})のCE(${fmtNum(activeUnfilledBullFvg.ce)})へ吸引中。`);
      } else {
        fvgIrScore += 12;
        fvgIrNotes.push('日足Bullish FVGのCE以下まで均衡完了（サポート反発帯）。');
      }
    } else if (curPrice <= activeUnfilledBullFvg.bottom) {
      fvgIrScore += 10;
      fvgIrNotes.push('日足Bullish FVG全埋め完了。');
    }
  }
  if (activeUnfilledBearFvg) {
    if (curPrice < activeUnfilledBearFvg.top && curPrice >= activeUnfilledBearFvg.bottom * 0.985) {
      if (curPrice < activeUnfilledBearFvg.ce) {
        fvgIrScore += 8;
        fvgIrNotes.push(`日足Bearish FVG(${fmtNum(activeUnfilledBearFvg.bottom)}〜${fmtNum(activeUnfilledBearFvg.top)})のCE(${fmtNum(activeUnfilledBearFvg.ce)})へ吸引中。`);
      } else {
        fvgIrScore -= 12;
        fvgIrNotes.push('日足Bearish FVGのCE以上まで均衡完了（レジスタンス反落帯）。');
      }
    } else if (curPrice >= activeUnfilledBearFvg.top) {
      fvgIrScore -= 10;
      fvgIrNotes.push('日足Bearish FVG全埋め完了。');
    }
  }
  const fvgIrNote = fvgIrNotes.length ? fvgIrNotes.join(' ') : '直近の主要FVG/IRは均衡済。次の上位足不均衡待ち。';
  fvgIrScore = clamp(Math.round(fvgIrScore), -30, 30);

  // Component 3: Premium / Discount & OTE (-25 to +25)
  let pdScore = 0;
  let pdNote = '';
  const swingPd = pdRanges.swing;
  if (activePd.pct >= 62 && activePd.pct <= 79) {
    pdScore = -22;
    pdNote = `${activePd.name}のBearish OTE(Deep Premium ${fmtNum(activePd.pct, 1)}%)＝ショート積み増し帯。`;
  } else if (activePd.pct >= 21 && activePd.pct <= 38) {
    pdScore = 22;
    pdNote = `${activePd.name}のBullish OTE(Deep Discount ${fmtNum(activePd.pct, 1)}%)＝ロング蓄積帯。`;
  } else if (activePd.pct > 50) {
    if (activePd.pct < 62 && swingPd.pct < 50) {
      pdScore = 4;
      pdNote = `${activePd.name}は浅いPremium(${fmtNum(activePd.pct, 1)}%)だが、短期スイングではまだDiscount(${fmtNum(swingPd.pct, 1)}%)。`;
    } else {
      pdScore = -14;
      pdNote = `${activePd.name}のPremium帯(${fmtNum(activePd.pct, 1)}%)＝アルゴリズム売り優位。`;
    }
  } else if (activePd.pct < 50) {
    if (activePd.pct > 38 && swingPd.pct > 50) {
      pdScore = -4;
      pdNote = `${activePd.name}は浅いDiscount(${fmtNum(activePd.pct, 1)}%)だが、短期スイングではまだPremium(${fmtNum(swingPd.pct, 1)}%)。`;
    } else {
      pdScore = 14;
      pdNote = `${activePd.name}のDiscount帯(${fmtNum(activePd.pct, 1)}%)＝買い蓄積ゾーン。`;
    }
  } else {
    pdScore = 0;
    pdNote = `${activePd.name}のEquilibrium(50.0%)＝上下均衡点。`;
  }
  pdScore = clamp(Math.round(pdScore), -25, 25);

  // Component 4: HTF Structure & Order Flow (-10 to +10)
  // 日足ベース構造（従来ロジック）＋ Phase 2 上位足（月足・週足）FVG/IR 支配補正を ±10 枠の内側で統合
  const pmEq = pdRanges.monthly.eq;
  let baseHtfScore = 0;
  let baseHtfNote = '';
  if (recentBearIr && curPrice >= recentBearIr.price) {
    baseHtfScore = 8;
    baseHtfNote = `日足Bearish IR(${fmtNum(recentBearIr.price)})上抜けにより短期MSがBullishへシフト。`;
  } else if (recentBullIr && curPrice <= recentBullIr.price) {
    baseHtfScore = -8;
    baseHtfNote = `日足Bullish IR(${fmtNum(recentBullIr.price)})下抜けにより短期MSがBearishへシフト。`;
  } else if (curPrice < prev.c && curPrice < pmEq) {
    baseHtfScore = -6;
    baseHtfNote = `前月均衡(${fmtNum(pmEq, 0)})割れ＋前日終値(${fmtNum(prev.c, 0)})下回りの弱気オーダーフロー継続。`;
  } else if (curPrice > prev.c && curPrice > pmEq) {
    baseHtfScore = 6;
    baseHtfNote = `前月均衡(${fmtNum(pmEq, 0)})上抜け＋前日終値(${fmtNum(prev.c, 0)})上回りの強気オーダーフロー継続。`;
  } else if (curPrice > prev.c) {
    baseHtfScore = 2;
    baseHtfNote = `前月均衡(${fmtNum(pmEq, 0)})近辺での攻防。前日終値比上振れで反応観察中。`;
  } else if (curPrice < prev.c) {
    baseHtfScore = -2;
    baseHtfNote = `前月均衡(${fmtNum(pmEq, 0)})近辺での攻防。前日終値比下押しで反応観察中。`;
  } else {
    baseHtfScore = 0;
    baseHtfNote = `前月均衡(${fmtNum(pmEq, 0)})近辺で均衡中。`;
  }

  const mtfAdj = evaluateHtfMtfAdjustment(weeklyStruct, monthlyStruct, curPrice);
  const htfScore = clamp(Math.round(baseHtfScore + mtfAdj.delta), -10, 10);
  const htfNote = mtfAdj.notes.length > 0
    ? `${baseHtfNote} 【上位足支配】${mtfAdj.notes.join(' ')}`
    : baseHtfNote;

  const totalScore = clamp(liqScore + fvgIrScore + pdScore + htfScore, -100, 100);
  let biasLabel = 'Neutral';
  let program = '観察モード (転換監視)';
  if (totalScore <= -16) {
    biasLabel = totalScore <= -45 ? 'Strong Bearish' : 'Bearish';
    program = 'Sell Program 優位';
  } else if (totalScore >= 16) {
    biasLabel = totalScore >= 45 ? 'Strong Bullish' : 'Bullish';
    program = 'Buy Program 優位';
  }

  // Primary & Secondary Draw on Liquidity (DOL)
  let dolPrimary = { name: 'pwLow (前週安値) / 日足FVG CE', price: pwLow };
  let dolSecondary = { name: 'pdHigh / pwHigh', price: pdHigh };
  if (totalScore < -15) {
    if (curPrice > pwLow + 20) {
      dolPrimary = { name: 'pwLow (前週安値) & 日足FVG CE', price: pwLow };
    } else if (activeUnfilledBullFvg && curPrice > activeUnfilledBullFvg.bottom + 20) {
      dolPrimary = { name: '日足Bullish FVG 下限', price: activeUnfilledBullFvg.bottom };
    } else {
      dolPrimary = { name: 'Equal Low / pmLow (前月安値)', price: pmLow };
    }
    dolSecondary = recentBearIr
      ? { name: `Bearish IR (${fmtNum(recentBearIr.price)})`, price: recentBearIr.price }
      : { name: 'pdHigh / pwHigh', price: pdHigh };
  } else if (totalScore > 15) {
    if (curPrice < pwHigh - 20) {
      dolPrimary = { name: 'pwHigh (前週高値) & 日足FVG CE', price: pwHigh };
    } else if (activeUnfilledBearFvg && curPrice < activeUnfilledBearFvg.top - 20) {
      dolPrimary = { name: '日足Bearish FVG 上限', price: activeUnfilledBearFvg.top };
    } else {
      dolPrimary = { name: 'Equal High / pmHigh (前月高値)', price: pmHigh };
    }
    dolSecondary = recentBullIr
      ? { name: `Bullish IR (${fmtNum(recentBullIr.price)})`, price: recentBullIr.price }
      : { name: 'pdLow / pwLow', price: pdLow };
  } else {
    const fvgCandidates = [activeUnfilledBullFvg, activeUnfilledBearFvg].filter(Boolean);
    const nearestFvg = fvgCandidates.sort((a, b) => Math.abs(a.ce - curPrice) - Math.abs(b.ce - curPrice))[0] || null;
    dolPrimary = nearestFvg
      ? { name: `日足${nearestFvg.type} CE (均衡点)`, price: nearestFvg.ce }
      : { name: '前月均衡 (Eq 50%)', price: pmEq };
    if (recentBearIr) {
      dolSecondary = { name: `Bearish IR (${fmtNum(recentBearIr.price)})`, price: recentBearIr.price };
    } else if (recentBullIr) {
      dolSecondary = { name: `Bullish IR (${fmtNum(recentBullIr.price)})`, price: recentBullIr.price };
    } else {
      dolSecondary = { name: 'pdHigh (前日高値)', price: pdHigh };
    }
  }

  // Scenarios
  const bearAnchorLabel = recentBearIr
    ? `日足Bearish IR(${fmtNum(recentBearIr.price)})`
    : `pdHigh(${fmtNum(pdHigh)})`;
  const bearInvalidLabel = recentBearIr
    ? `日足Bearish IR ${fmtNum(recentBearIr.price)}`
    : `pdHigh ${fmtNum(pdHigh)}`;
  const bullAnchorLabel = recentBullIr
    ? `日足Bullish IR(${fmtNum(recentBullIr.price)})`
    : `pwLow(${fmtNum(pwLow)})`;
  const bullInvalidLabel = recentBullIr
    ? `日足Bullish IR ${fmtNum(recentBullIr.price)}`
    : `${keyLevels.pmLow.date} pmLow ${fmtNum(pmLow)}`;

  const bullFvgClause = activeUnfilledBullFvg
    ? `および日足Bullish FVG(${fmtNum(activeUnfilledBullFvg.bottom)}〜${fmtNum(activeUnfilledBullFvg.top)})の全埋め`
    : '';
  const bearFvgClause = activeUnfilledBearFvg
    ? `および日足Bearish FVG(${fmtNum(activeUnfilledBearFvg.bottom)}〜${fmtNum(activeUnfilledBearFvg.top)})の全埋め`
    : '';
  const bullFvgSupportClause = activeUnfilledBullFvg
    ? `または日足Bullish FVG下限(${fmtNum(activeUnfilledBullFvg.bottom)})`
    : '';
  const latestEql = eqPools.filter(e => e.type === 'EQL' && !e.swept).slice(-1)[0]
    || eqPools.filter(e => e.type === 'EQL').slice(-1)[0]
    || null;
  const latestEqh = eqPools.filter(e => e.type === 'EQH' && !e.swept).slice(-1)[0]
    || eqPools.filter(e => e.type === 'EQH').slice(-1)[0]
    || null;
  const lowerPoolClause = latestEql
    ? `Equal Low(${latestEql.dates} / ${fmtNum(latestEql.price)})やpmLow(${fmtNum(pmLow)})`
    : `前月安値pmLow(${fmtNum(pmLow)})`;
  const upperPoolClause = latestEqh
    ? `Equal High(${latestEqh.dates} / ${fmtNum(latestEqh.price)})やpmHigh(${fmtNum(pmHigh)})`
    : `前月高値pmHigh(${fmtNum(pmHigh)})`;

  const scenarios = {
    bearish: {
      tag: totalScore <= -16 ? 'メイン想定' : (totalScore < 16 ? '拮抗' : 'サブ想定'),
      body: `${bearAnchorLabel}を背に、まず直下のpwLow(${fmtNum(pwLow)})${bullFvgClause}を試す展開。サポート帯を実体で割り込む場合は${lowerPoolClause}が次の強力磁石となる。`,
      invalidation: `無効化ライン: ${bearInvalidLabel} を実体上抜け`
    },
    bullish: {
      tag: totalScore >= 16 ? 'メイン想定' : (totalScore > -16 ? '反発監視' : '条件付転換'),
      body: `${bullAnchorLabel}${bullFvgSupportClause}〜短期OTE(${fmtNum(pdRanges.swing.bullOteHigh)})で下値流動性を吸収(Discount蓄積)した後、Killzone内のMSシフトを合図にpwHigh(${fmtNum(pwHigh)})${bearFvgClause}→${upperPoolClause}を目指すBuy Programへ転換。`,
      invalidation: `無効化ライン: ${bullInvalidLabel} の明確な下抜け`
    }
  };

  // "一石三鳥" 厳密判定（DECISIONS.md Phase 3 決定準拠・方向別評価 / 旧緩い confluences.ok は廃止）
  const confluenceStrict = evaluateConfluenceStrict(bars, {
    evalPrice: isSimulating ? curPrice : undefined,
    isSimulating
  });

  return {
    swings, fvgs, irs, eqPools, keyLevels, pdRanges, activePd,
    bias: {
      score: totalScore,
      label: biasLabel,
      program,
      components: [
        { name: '1. Liquidity 吸引 & スイープ', score: liqScore, max: 35, note: liqNote },
        { name: '2. FVG & Immediate Rebalance', score: fvgIrScore, max: 30, note: fvgIrNote },
        { name: '3. Premium / Discount & OTE', score: pdScore, max: 25, note: pdNote },
        { name: '4. 上位足構造 & オーダーフロー', score: htfScore, max: 10, note: htfNote }
      ]
    },
    dol: { primary: dolPrimary, secondary: dolSecondary },
    scenarios,
    confluenceStrict,
    curPrice,
    recentBearIr,
    recentBullIr,
    activeUnfilledBullFvg,
    activeUnfilledBearFvg,
    confirmedCount: n,
    hasProvisional,
    latestConfirmedDate: last.date,
    mtf: {
      weekly: weeklyStruct,
      monthly: monthlyStruct,
      dataQuality: mtfBars.dataQuality,
      htfAdjustment: {
        baseScore: baseHtfScore,
        delta: mtfAdj.delta,
        finalScore: htfScore,
        notes: mtfAdj.notes
      }
    }
  };
}

/**
 * What-If シミュレーター用のプリセット価格・ラベルとスライダー範囲を
 * 検出済み SMC 構造から動的生成する（PART-1: ハードコード価格撤去）。
 */
export function computeWhatIfPresets(smc, rawBars, livePrice) {
  const safeLive = Number.isFinite(livePrice) ? livePrice : (smc?.curPrice ?? 0);
  if (!smc || !smc.keyLevels || !smc.keyLevels.pwLow) {
    return {
      presets: {
        live: { price: safeLive, label: `現在値 (${fmtNum(safeLive, 0)})` },
        pwLow: { price: safeLive, label: 'pwLow割 (—)' },
        fvgBottom: { price: safeLive, label: 'FVG全埋 (—)' },
        irBreak: { price: safeLive, label: 'IR突破 (—)' }
      },
      slider: {
        min: Math.max(0, Math.floor((safeLive * 0.95) / 100) * 100),
        max: Math.ceil((safeLive * 1.05) / 100) * 100,
        ticks: ['—', '—', '—', '—']
      }
    };
  }

  const round10 = (v) => Math.round(v / 10) * 10;
  const { pwLow, pwHigh, pmLow, pmHigh } = smc.keyLevels;

  const pwLowTarget = round10(pwLow.price * 0.998);
  let fvgPreset;
  if (smc.activeUnfilledBullFvg) {
    const p = round10(smc.activeUnfilledBullFvg.bottom * 0.997);
    fvgPreset = { price: p, label: `Bull FVG全埋 (${fmtNum(p, 0)})` };
  } else if (smc.activeUnfilledBearFvg) {
    const p = round10(smc.activeUnfilledBearFvg.top * 1.003);
    fvgPreset = { price: p, label: `Bear FVG全埋 (${fmtNum(p, 0)})` };
  } else if (smc.activePd) {
    const p = round10(smc.activePd.bullOteSweet);
    fvgPreset = { price: p, label: `Bull OTE (${fmtNum(p, 0)})` };
  } else {
    fvgPreset = { price: pwLowTarget, label: `pwLow割 (${fmtNum(pwLowTarget, 0)})` };
  }

  let irPreset;
  if (smc.recentBearIr) {
    const p = round10(smc.recentBearIr.price * 1.0025);
    irPreset = { price: p, label: `Bear IR上抜 (${fmtNum(p, 0)})` };
  } else if (smc.recentBullIr) {
    const p = round10(smc.recentBullIr.price * 0.9975);
    irPreset = { price: p, label: `Bull IR下抜 (${fmtNum(p, 0)})` };
  } else {
    const p = round10(pwHigh.price * 1.002);
    irPreset = { price: p, label: `pwHigh超 (${fmtNum(p, 0)})` };
  }

  const presets = {
    live: { price: safeLive, label: `現在値 (${fmtNum(safeLive, 0)})` },
    pwLow: { price: pwLowTarget, label: `pwLow割 (${fmtNum(pwLowTarget, 0)})` },
    fvgBottom: fvgPreset,
    irBreak: irPreset
  };

  const recent = (rawBars || []).slice(-60);
  const lowCandidates = [
    ...recent.map(b => b.l),
    pmLow.price,
    pwLow.price,
    presets.live.price,
    presets.pwLow.price,
    presets.fvgBottom.price,
    presets.irBreak.price
  ].filter(Number.isFinite);
  const highCandidates = [
    ...recent.map(b => b.h),
    pmHigh.price,
    pwHigh.price,
    presets.live.price,
    presets.pwLow.price,
    presets.fvgBottom.price,
    presets.irBreak.price
  ].filter(Number.isFinite);

  const minVal = Math.floor((Math.min(...lowCandidates) * 0.985) / 100) * 100;
  const maxVal = Math.ceil((Math.max(...highCandidates) * 1.015) / 100) * 100;

  const lowTick = smc.activeUnfilledBullFvg
    ? `${fmtNum(smc.activeUnfilledBullFvg.bottom, 0)} (Bull FVG下限)`
    : `${fmtNum(pwLow.price, 0)} (pwLow)`;
  const highTick = smc.recentBearIr
    ? `${fmtNum(smc.recentBearIr.price, 0)} (Bearish IR)`
    : (smc.recentBullIr
      ? `${fmtNum(smc.recentBullIr.price, 0)} (Bullish IR)`
      : `${fmtNum(pwHigh.price, 0)} (pwHigh)`);

  return {
    presets,
    slider: {
      min: minVal,
      max: Math.max(maxVal, minVal + 100),
      ticks: [
        `${fmtNum(minVal, 0)} (下限)`,
        lowTick,
        highTick,
        `${fmtNum(maxVal, 0)} (上限)`
      ]
    }
  };
}

// ==================== STRICT "一石三鳥" CONFLUENCE ENGINE (DECISIONS.md Phase 3) ====================

/**
 * インデックス k 時点における直前の暦週（前週）の高値・安値を後方走査 O(1) で取得する。
 * 前暦週が存在しない場合は null を返す（先読みなし）。
 */
function getPrevCalendarWeekAt(bars, k) {
  const curWs = getCalendarWeekStart(bars[k].date);
  if (!curWs) return null;
  let targetWs = null;
  let hi = -Infinity;
  let lo = Infinity;
  let firstDate = null;
  let lastDate = null;
  for (let i = k - 1; i >= 0; i--) {
    const ws = getCalendarWeekStart(bars[i].date);
    if (!ws) continue;
    if (ws === curWs) continue;
    if (targetWs === null) {
      if (ws < curWs) {
        targetWs = ws;
      } else {
        continue;
      }
    }
    if (ws === targetWs) {
      if (bars[i].h > hi) hi = bars[i].h;
      if (bars[i].l < lo) lo = bars[i].l;
      firstDate = bars[i].date;
      if (!lastDate) lastDate = bars[i].date;
    } else if (ws < targetWs) {
      break;
    }
  }
  if (targetWs === null) return null;
  const label = firstDate === lastDate ? firstDate : `${firstDate}〜${lastDate.slice(5)}`;
  return { hi, lo, label, period: targetWs };
}

/**
 * 配列末尾時点における直前の暦月（前月）の高値・安値を後方走査で取得する。
 * 前暦月が存在しない場合は null を返す（先読みなし）。
 */
function getPrevCalendarMonthAt(bars) {
  const n = bars.length;
  if (n < 2) return null;
  const lastYM = String(bars[n - 1].date || '').slice(0, 7);
  if (!lastYM) return null;
  let targetYM = null;
  let hi = -Infinity;
  let lo = Infinity;
  let barCount = 0;
  for (let i = n - 2; i >= 0; i--) {
    const ym = String(bars[i].date || '').slice(0, 7);
    if (!ym || ym === lastYM) continue;
    if (targetYM === null) {
      if (ym < lastYM) {
        targetYM = ym;
      } else {
        continue;
      }
    }
    if (ym === targetYM) {
      if (bars[i].h > hi) hi = bars[i].h;
      if (bars[i].l < lo) lo = bars[i].l;
      barCount += 1;
    } else if (ym < targetYM) {
      break;
    }
  }
  if (targetYM === null || barCount === 0) return null;
  return { month: targetYM, hi, lo, eq: (hi + lo) / 2, barCount };
}

function createEmptyStrictDirection(direction) {
  const isBear = direction === 'Bearish';
  return {
    direction,
    ok: false,
    metCount: 0,
    principles: {
      liquidity: {
        ok: false,
        title: isBear
          ? '原則1: BSLスイープ＋反落確定（直近3営業日以内）'
          : '原則1: SSLスイープ＋反発確定（直近3営業日以内）',
        kind: null,
        level: null,
        levelDate: null,
        sweepDate: null,
        reason: '確定足不足（最低3営業日必要）'
      },
      fvgIr: {
        ok: false,
        title: isBear
          ? '原則2: 有効Bearish IR反応 / 未埋めBearish FVG滞在（直近3営業日以内）'
          : '原則2: 有効Bullish IR反応 / 未埋めBullish FVG滞在（直近3営業日以内）',
        kind: null,
        level: null,
        zone: null,
        formDate: null,
        touchDate: null,
        reason: '確定足不足（最低3営業日必要）'
      },
      pd: {
        ok: false,
        title: isBear
          ? '原則3: 前月レンジ Premium 側（50%以上）'
          : '原則3: 前月レンジ Discount 側（50%以下）',
        month: null,
        high: null,
        low: null,
        eq: null,
        pct: null,
        zone: null,
        reason: '前月レンジデータ不足'
      }
    }
  };
}

/**
 * 「一石三鳥」厳密判定（DECISIONS.md Phase 3 決定準拠）。
 * 入力された確定足のみから方向別（Bearish / Bullish）に3原則を機械判定する（先読み一切なし）。
 *
 * Bearish 成立条件:
 *   ① BSL（前日高値 pdHigh / 前週高値 pwHigh / 未消化スイングハイ BSL）のスイープ＋反落確定
 *      （終値がスイープ水準未満、かつ最新確定足まで反落を維持）が直近3営業日以内
 *   ② 有効な Bearish IR（3本目保持・未突破）へのタッチ反応（直近3営業日以内）、
 *      または未埋め Bearish FVG（全埋め未満）ゾーン内に価格が滞在（直近3営業日以内）
 *   ③ 前月レンジで現在地が Premium 側（50%以上）
 *
 * Bullish 成立条件はその厳密な鏡像:
 *   ① SSL（前日安値 pdLow / 前週安値 pwLow / 未消化スイングロー SSL）のスイープ＋反発確定
 *      （終値がスイープ水準超、かつ最新確定足まで反発を維持）が直近3営業日以内
 *   ② 有効な Bullish IR（3本目保持・未突破）へのタッチ反応（直近3営業日以内）、
 *      または未埋め Bullish FVG（全埋め未満）ゾーン内に価格が滞在（直近3営業日以内）
 *   ③ 前月レンジで現在地が Discount 側（50%以下）
 */
export function evaluateConfluenceStrict(rawBars, options = {}) {
  const { evalPrice, isSimulating = false } = options;
  const { confirmed: bars, hasProvisional } = filterConfirmedBars(rawBars);
  const n = bars.length;

  if (n < 3) {
    return {
      date: bars[n - 1]?.date || '',
      price: Number.isFinite(evalPrice) && isSimulating ? evalPrice : (bars[n - 1]?.c ?? 0),
      confirmedCount: n,
      hasProvisional,
      bearish: createEmptyStrictDirection('Bearish'),
      bullish: createEmptyStrictDirection('Bullish'),
      signals: [],
      hasSignal: false,
      primaryDirection: 'None'
    };
  }

  const last = bars[n - 1];
  const confirmedClose = last.c;
  const pdPrice = isSimulating && Number.isFinite(evalPrice) ? evalPrice : confirmedClose;
  const winStart = Math.max(1, n - 3);

  // 確定足のみから Swing / FVG / IR を検出（先読みなし）
  const swings = detectSwings(bars, confirmedClose, { bodyOnly: false, timeframe: 'daily' });
  const fvgs = detectFvgs(bars, confirmedClose, { isSimulating: false, timeframe: 'daily' });
  const irs = detectImmediateRebalances(bars, confirmedClose, { timeframe: 'daily' });

  // ----- 原則1: Liquidity スイープ＋反落/反発確定（直近3営業日以内） -----
  const bearRejectionIntact = (k, level) => {
    for (let m = k; m < n; m++) {
      if (!(bars[m].c < level)) return false;
    }
    return true;
  };
  const bullBounceIntact = (k, level) => {
    for (let m = k; m < n; m++) {
      if (!(bars[m].c > level)) return false;
    }
    return true;
  };

  let bearLiqMatch = null;
  let bullLiqMatch = null;

  for (let k = n - 1; k >= winStart; k--) {
    const bk = bars[k];
    const pw = getPrevCalendarWeekAt(bars, k);
    const pdHigh = bars[k - 1].h;
    const pdLow = bars[k - 1].l;
    const pdDate = bars[k - 1].date;

    if (!bearLiqMatch) {
      const bslSwing = swings.filter(s => s.type === 'BSL' && s.swept && s.sweepIdx === k).slice(-1)[0] || null;
      if (pw && bk.h > pw.hi && bearRejectionIntact(k, pw.hi)) {
        bearLiqMatch = { kind: 'pwHigh', label: '前週高値(pwHigh)', level: pw.hi, levelDate: pw.label, sweepDate: bk.date };
      } else if (bslSwing && bk.h > bslSwing.price && bearRejectionIntact(k, bslSwing.price)) {
        bearLiqMatch = { kind: 'BSL', label: 'スイングハイ(BSL)', level: bslSwing.price, levelDate: bslSwing.date, sweepDate: bk.date };
      } else if (bk.h > pdHigh && bearRejectionIntact(k, pdHigh)) {
        bearLiqMatch = { kind: 'pdHigh', label: '前日高値(pdHigh)', level: pdHigh, levelDate: pdDate, sweepDate: bk.date };
      }
    }

    if (!bullLiqMatch) {
      const sslSwing = swings.filter(s => s.type === 'SSL' && s.swept && s.sweepIdx === k).slice(-1)[0] || null;
      if (pw && bk.l < pw.lo && bullBounceIntact(k, pw.lo)) {
        bullLiqMatch = { kind: 'pwLow', label: '前週安値(pwLow)', level: pw.lo, levelDate: pw.label, sweepDate: bk.date };
      } else if (sslSwing && bk.l < sslSwing.price && bullBounceIntact(k, sslSwing.price)) {
        bullLiqMatch = { kind: 'SSL', label: 'スイングロー(SSL)', level: sslSwing.price, levelDate: sslSwing.date, sweepDate: bk.date };
      } else if (bk.l < pdLow && bullBounceIntact(k, pdLow)) {
        bullLiqMatch = { kind: 'pdLow', label: '前日安値(pdLow)', level: pdLow, levelDate: pdDate, sweepDate: bk.date };
      }
    }

    if (bearLiqMatch && bullLiqMatch) break;
  }

  const bearLiq = {
    ok: Boolean(bearLiqMatch),
    title: '原則1: BSLスイープ＋反落確定（直近3営業日以内）',
    kind: bearLiqMatch?.kind || null,
    level: bearLiqMatch?.level ?? null,
    levelDate: bearLiqMatch?.levelDate || null,
    sweepDate: bearLiqMatch?.sweepDate || null,
    reason: bearLiqMatch
      ? `${bearLiqMatch.sweepDate}に${bearLiqMatch.label} ${fmtNum(bearLiqMatch.level)} (${bearLiqMatch.levelDate})をスイープ後、水準未満で反落確定`
      : '直近3営業日以内にBSL（pdHigh/pwHigh/スイングハイ）のスイープ＋反落確定なし'
  };

  const bullLiq = {
    ok: Boolean(bullLiqMatch),
    title: '原則1: SSLスイープ＋反発確定（直近3営業日以内）',
    kind: bullLiqMatch?.kind || null,
    level: bullLiqMatch?.level ?? null,
    levelDate: bullLiqMatch?.levelDate || null,
    sweepDate: bullLiqMatch?.sweepDate || null,
    reason: bullLiqMatch
      ? `${bullLiqMatch.sweepDate}に${bullLiqMatch.label} ${fmtNum(bullLiqMatch.level)} (${bullLiqMatch.levelDate})をスイープ後、水準超で反発確定`
      : '直近3営業日以内にSSL（pdLow/pwLow/スイングロー）のスイープ＋反発確定なし'
  };

  // ----- 原則2: 有効な IR へのタッチ反応 OR 未埋め FVG ゾーン内滞在（直近3営業日以内） -----
  const p2WinStart = Math.max(0, n - 3);
  let bearFvgIrMatch = null;
  let bullFvgIrMatch = null;

  // 2-A: 有効な IR（3本目保持 && 以後終値で未突破）への直近3営業日以内タッチ反応
  for (let i = irs.length - 1; i >= 0; i--) {
    const r = irs[i];
    const testIdx = r.idx + 1;
    if (r.type === 'Bearish IR' && !bearFvgIrMatch && r.held) {
      let unbroken = true;
      for (let m = testIdx; m < n; m++) {
        if (bars[m].c > r.price) {
          unbroken = false;
          break;
        }
      }
      if (unbroken) {
        const startCheck = Math.max(testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].h >= r.price * 0.999 && bars[k].c < r.price) {
            bearFvgIrMatch = {
              kind: 'Bearish IR',
              level: r.price,
              zone: null,
              formDate: r.date,
              touchDate: bars[k].date,
              reason: `${bars[k].date}に有効Bearish IR ${fmtNum(r.price)} (${r.date}形成)へタッチ後に反落反応`
            };
            break;
          }
        }
      }
    }

    if (r.type === 'Bullish IR' && !bullFvgIrMatch && r.held) {
      let unbroken = true;
      for (let m = testIdx; m < n; m++) {
        if (bars[m].c < r.price) {
          unbroken = false;
          break;
        }
      }
      if (unbroken) {
        const startCheck = Math.max(testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].l <= r.price * 1.001 && bars[k].c > r.price) {
            bullFvgIrMatch = {
              kind: 'Bullish IR',
              level: r.price,
              zone: null,
              formDate: r.date,
              touchDate: bars[k].date,
              reason: `${bars[k].date}に有効Bullish IR ${fmtNum(r.price)} (${r.date}形成)へタッチ後に反発反応`
            };
            break;
          }
        }
      }
    }

    if (bearFvgIrMatch && bullFvgIrMatch) break;
  }

  // 2-B: 未埋め FVG（全埋め未満）ゾーン内への直近3営業日以内滞在
  if (!bearFvgIrMatch) {
    for (let i = fvgs.length - 1; i >= 0; i--) {
      const f = fvgs[i];
      if (f.type !== 'Bearish FVG' || f.status === '全埋め') continue;
      const startCheck = Math.max(f.idx + 2, p2WinStart);
      for (let k = n - 1; k >= startCheck; k--) {
        if (bars[k].h >= f.bottom && bars[k].l <= f.top) {
          bearFvgIrMatch = {
            kind: 'Bearish FVG',
            level: f.ce,
            zone: { bottom: f.bottom, top: f.top },
            formDate: f.date,
            touchDate: bars[k].date,
            reason: `${bars[k].date}に未埋めBearish FVG ${fmtNum(f.bottom)}〜${fmtNum(f.top)} (${f.date}形成)ゾーン内へ滞在`
          };
          break;
        }
      }
      if (bearFvgIrMatch) break;
    }
  }

  if (!bullFvgIrMatch) {
    for (let i = fvgs.length - 1; i >= 0; i--) {
      const f = fvgs[i];
      if (f.type !== 'Bullish FVG' || f.status === '全埋め') continue;
      const startCheck = Math.max(f.idx + 2, p2WinStart);
      for (let k = n - 1; k >= startCheck; k--) {
        if (bars[k].l <= f.top && bars[k].h >= f.bottom) {
          bullFvgIrMatch = {
            kind: 'Bullish FVG',
            level: f.ce,
            zone: { bottom: f.bottom, top: f.top },
            formDate: f.date,
            touchDate: bars[k].date,
            reason: `${bars[k].date}に未埋めBullish FVG ${fmtNum(f.bottom)}〜${fmtNum(f.top)} (${f.date}形成)ゾーン内へ滞在`
          };
          break;
        }
      }
      if (bullFvgIrMatch) break;
    }
  }

  const bearFvgIr = {
    ok: Boolean(bearFvgIrMatch),
    title: '原則2: 有効Bearish IR反応 / 未埋めBearish FVG滞在（直近3営業日以内）',
    kind: bearFvgIrMatch?.kind || null,
    level: bearFvgIrMatch?.level ?? null,
    zone: bearFvgIrMatch?.zone || null,
    formDate: bearFvgIrMatch?.formDate || null,
    touchDate: bearFvgIrMatch?.touchDate || null,
    reason: bearFvgIrMatch
      ? bearFvgIrMatch.reason
      : '直近3営業日以内に有効なBearish IR反応または未埋めBearish FVGゾーン内滞在なし'
  };

  const bullFvgIr = {
    ok: Boolean(bullFvgIrMatch),
    title: '原則2: 有効Bullish IR反応 / 未埋めBullish FVG滞在（直近3営業日以内）',
    kind: bullFvgIrMatch?.kind || null,
    level: bullFvgIrMatch?.level ?? null,
    zone: bullFvgIrMatch?.zone || null,
    formDate: bullFvgIrMatch?.formDate || null,
    touchDate: bullFvgIrMatch?.touchDate || null,
    reason: bullFvgIrMatch
      ? bullFvgIrMatch.reason
      : '直近3営業日以内に有効なBullish IR反応または未埋めBullish FVGゾーン内滞在なし'
  };

  // ----- 原則3: 前月レンジ Premium (50%以上) / Discount (50%以下) -----
  const pm = getPrevCalendarMonthAt(bars);
  let pmPct = null;
  let pmZone = null;
  if (pm && pm.hi > pm.lo) {
    pmPct = ((pdPrice - pm.lo) / (pm.hi - pm.lo)) * 100;
    pmZone = pmPct >= 50 ? 'Premium' : 'Discount';
  }

  const bearPdOk = pmPct !== null && pmPct >= 50;
  const bullPdOk = pmPct !== null && pmPct <= 50;

  const bearPd = {
    ok: bearPdOk,
    title: '原則3: 前月レンジ Premium 側（50%以上）',
    month: pm?.month || null,
    high: pm?.hi ?? null,
    low: pm?.lo ?? null,
    eq: pm?.eq ?? null,
    pct: pmPct,
    zone: pmZone,
    reason: pmPct !== null
      ? `${pm.month}レンジ (${fmtNum(pm.lo)}〜${fmtNum(pm.hi)}, Eq ${fmtNum(pm.eq)}) の ${fmtNum(pmPct, 1)}% (${bearPdOk ? 'Premium 50%以上・成立' : 'Discount 50%未満・不成立'})`
      : '前月レンジデータ不足のため判定不可'
  };

  const bullPd = {
    ok: bullPdOk,
    title: '原則3: 前月レンジ Discount 側（50%以下）',
    month: pm?.month || null,
    high: pm?.hi ?? null,
    low: pm?.lo ?? null,
    eq: pm?.eq ?? null,
    pct: pmPct,
    zone: pmZone,
    reason: pmPct !== null
      ? `${pm.month}レンジ (${fmtNum(pm.lo)}〜${fmtNum(pm.hi)}, Eq ${fmtNum(pm.eq)}) の ${fmtNum(pmPct, 1)}% (${bullPdOk ? 'Discount 50%以下・成立' : 'Premium 50%超・不成立'})`
      : '前月レンジデータ不足のため判定不可'
  };

  const bearish = {
    direction: 'Bearish',
    ok: bearLiq.ok && bearFvgIr.ok && bearPd.ok,
    metCount: Number(bearLiq.ok) + Number(bearFvgIr.ok) + Number(bearPd.ok),
    principles: {
      liquidity: bearLiq,
      fvgIr: bearFvgIr,
      pd: bearPd
    }
  };

  const bullish = {
    direction: 'Bullish',
    ok: bullLiq.ok && bullFvgIr.ok && bullPd.ok,
    metCount: Number(bullLiq.ok) + Number(bullFvgIr.ok) + Number(bullPd.ok),
    principles: {
      liquidity: bullLiq,
      fvgIr: bullFvgIr,
      pd: bullPd
    }
  };

  const signals = [];
  if (bullish.ok) signals.push('Bullish');
  if (bearish.ok) signals.push('Bearish');
  const primaryDirection = signals.length === 2
    ? 'Both'
    : (signals.length === 1 ? signals[0] : 'None');

  return {
    date: last.date,
    price: pdPrice,
    confirmedCount: n,
    hasProvisional,
    bearish,
    bullish,
    signals,
    hasSignal: signals.length > 0,
    primaryDirection
  };
}

/**
 * インデックス k 時点における直前の暦週（前週）の高値・安値を、
 * 事前計算済み weekStarts 配列を用いて取得する（先読みなし）。
 */
function getPrevCalendarWeekAtCached(bars, weekStarts, k) {
  const curWs = weekStarts[k];
  if (!curWs) return null;
  let targetWs = null;
  let hi = -Infinity;
  let lo = Infinity;
  let firstDate = null;
  let lastDate = null;
  for (let i = k - 1; i >= 0; i--) {
    const ws = weekStarts[i];
    if (!ws || ws === curWs) continue;
    if (targetWs === null) {
      if (ws < curWs) {
        targetWs = ws;
      } else {
        continue;
      }
    }
    if (ws === targetWs) {
      if (bars[i].h > hi) hi = bars[i].h;
      if (bars[i].l < lo) lo = bars[i].l;
      firstDate = bars[i].date;
      if (!lastDate) lastDate = bars[i].date;
    } else if (ws < targetWs) {
      break;
    }
  }
  if (targetWs === null) return null;
  const label = firstDate === lastDate ? firstDate : `${firstDate}〜${lastDate.slice(5)}`;
  return { hi, lo, label, period: targetWs };
}

/**
 * インデックス endIdx 時点における直前の暦月（前月）の高値・安値を後方走査で取得する（先読みなし）。
 */
function getPrevCalendarMonthUpTo(bars, endIdx) {
  if (endIdx < 1) return null;
  const lastYM = String(bars[endIdx].date || '').slice(0, 7);
  if (!lastYM) return null;
  let targetYM = null;
  let hi = -Infinity;
  let lo = Infinity;
  let barCount = 0;
  for (let i = endIdx - 1; i >= 0; i--) {
    const ym = String(bars[i].date || '').slice(0, 7);
    if (!ym || ym === lastYM) continue;
    if (targetYM === null) {
      if (ym < lastYM) {
        targetYM = ym;
      } else {
        continue;
      }
    }
    if (ym === targetYM) {
      if (bars[i].h > hi) hi = bars[i].h;
      if (bars[i].l < lo) lo = bars[i].l;
      barCount += 1;
    } else if (ym < targetYM) {
      break;
    }
  }
  if (targetYM === null || barCount === 0) return null;
  return { month: targetYM, hi, lo, eq: (hi + lo) / 2, barCount };
}

/**
 * 確定足配列の全時点 t = 0..n-1 について、evaluateConfluenceStrict(confirmed.slice(0, t + 1)) と
 * 数学的に厳密等価な判定をインクリメンタル状態更新で実行する（先読みなし・O(N^3) -> 実質 O(N)）。
 *
 * - 未スイープ Swing(BSL/SSL)、未突破の held IR、未全埋め FVG のみ増分維持する。
 *   いずれも一度スイープ／突破／全埋めになると以降の全時点で二度と復活しない単調性を利用するため、
 *   分析窓の切り捨て等は一切行わず evaluateConfluenceStrict と 100% 同一の結果を返す。
 * - 成立日のみコールバック onSignal(t, strictResult) を呼び出す。
 */
export function scanConfluenceStrictIncremental(confirmedBars, onSignal) {
  const bars = Array.isArray(confirmedBars) ? confirmedBars : [];
  const total = bars.length;
  if (total < 3) return;

  const weekStarts = new Array(total);
  const lastBslSweptAt = new Array(total).fill(null);
  const lastSslSweptAt = new Array(total).fill(null);

  let unsweptBsls = [];
  let unsweptSsls = [];
  let activeBearIrs = [];
  let activeBullIrs = [];
  let activeBearFvgs = [];
  let activeBullFvgs = [];

  for (let t = 0; t < total; t++) {
    const bt = bars[t];
    weekStarts[t] = getCalendarWeekStart(bt.date);

    // 1) 既存未スイープ Swing のスイープ更新 (j = t >= i + 2)
    if (unsweptBsls.length > 0) {
      const nextBsls = [];
      let sweptLast = null;
      for (let i = 0; i < unsweptBsls.length; i++) {
        const s = unsweptBsls[i];
        if (bt.h > s.price) {
          sweptLast = s;
        } else {
          nextBsls.push(s);
        }
      }
      unsweptBsls = nextBsls;
      if (sweptLast) lastBslSweptAt[t] = sweptLast;
    }

    if (unsweptSsls.length > 0) {
      const nextSsls = [];
      let sweptLast = null;
      for (let i = 0; i < unsweptSsls.length; i++) {
        const s = unsweptSsls[i];
        if (bt.l < s.price) {
          sweptLast = s;
        } else {
          nextSsls.push(s);
        }
      }
      unsweptSsls = nextSsls;
      if (sweptLast) lastSslSweptAt[t] = sweptLast;
    }

    // 2) 既存有効 IR の終値突破チェック (一度突破されたら以後永久に無効)
    if (activeBearIrs.length > 0) {
      const nextBearIrs = [];
      for (let i = 0; i < activeBearIrs.length; i++) {
        const r = activeBearIrs[i];
        if (!(bt.c > r.price)) nextBearIrs.push(r);
      }
      activeBearIrs = nextBearIrs;
    }
    if (activeBullIrs.length > 0) {
      const nextBullIrs = [];
      for (let i = 0; i < activeBullIrs.length; i++) {
        const r = activeBullIrs[i];
        if (!(bt.c < r.price)) nextBullIrs.push(r);
      }
      activeBullIrs = nextBullIrs;
    }

    // 3) 既存未全埋め FVG の埋め率更新 (j = t >= i + 2; 全埋め>=99.5%は以後永久に全埋め)
    if (activeBullFvgs.length > 0) {
      const nextBullFvgs = [];
      for (let i = 0; i < activeBullFvgs.length; i++) {
        const f = activeBullFvgs[i];
        if (bt.l < f.minTouch) f.minTouch = bt.l;
        const fillPct = clamp(((f.top - f.minTouch) / (f.top - f.bottom)) * 100, 0, 100);
        if (fillPct < 99.5) nextBullFvgs.push(f);
      }
      activeBullFvgs = nextBullFvgs;
    }
    if (activeBearFvgs.length > 0) {
      const nextBearFvgs = [];
      for (let i = 0; i < activeBearFvgs.length; i++) {
        const f = activeBearFvgs[i];
        if (bt.h > f.maxTouch) f.maxTouch = bt.h;
        const fillPct = clamp(((f.maxTouch - f.bottom) / (f.top - f.bottom)) * 100, 0, 100);
        if (fillPct < 99.5) nextBearFvgs.push(f);
      }
      activeBearFvgs = nextBearFvgs;
    }

    if (t < 2) continue;

    // 4) 時点 t で新たに確定した 3本足 Swing / FVG / IR を追加
    const bPrev2 = bars[t - 2];
    const bPrev1 = bars[t - 1];

    // 新規 Swing (中央足 idx = t - 1)
    if (bPrev1.h > bPrev2.h && bPrev1.h > bt.h) {
      unsweptBsls.push({ idx: t - 1, date: bPrev1.date, price: bPrev1.h });
    }
    if (bPrev1.l < bPrev2.l && bPrev1.l < bt.l) {
      unsweptSsls.push({ idx: t - 1, date: bPrev1.date, price: bPrev1.l });
    }

    // 新規 FVG (中央足 idx = t - 1)
    if (bPrev2.h < bt.l) {
      const bottom = bPrev2.h;
      const top = bt.l;
      activeBullFvgs.push({
        idx: t - 1,
        date: bPrev1.date,
        bottom,
        top,
        ce: (top + bottom) / 2,
        minTouch: top
      });
    }
    if (bPrev2.l > bt.h) {
      const top = bPrev2.l;
      const bottom = bt.h;
      activeBearFvgs.push({
        idx: t - 1,
        date: bPrev1.date,
        bottom,
        top,
        ce: (top + bottom) / 2,
        maxTouch: bottom
      });
    }

    // 新規 IR (i = t - 2, 中央足 idx = t - 1, 検証足 testIdx = t)
    if (bPrev1.c > bPrev2.h) {
      const line = bPrev2.h;
      const tested = bt.l <= line * 1.001;
      const held = tested && bt.c > line;
      if (held) {
        activeBullIrs.push({ idx: t - 1, testIdx: t, date: bPrev1.date, price: line });
      }
    }
    if (bPrev1.c < bPrev2.l) {
      const line = bPrev2.l;
      const tested = bt.h >= line * 0.999;
      const held = tested && bt.c < line;
      if (held) {
        activeBearIrs.push({ idx: t - 1, testIdx: t, date: bPrev1.date, price: line });
      }
    }

    // 5) 原則3 (前月レンジ P/D) を先に評価し、成立余地のある方向のみ原則1・2を評価
    const pm = getPrevCalendarMonthUpTo(bars, t);
    if (!pm || !(pm.hi > pm.lo)) continue;

    const confirmedClose = bt.c;
    const pmPct = ((confirmedClose - pm.lo) / (pm.hi - pm.lo)) * 100;
    const pmZone = pmPct >= 50 ? 'Premium' : 'Discount';
    const bearPdOk = pmPct >= 50;
    const bullPdOk = pmPct <= 50;

    const n = t + 1;
    const winStart = Math.max(1, n - 3);
    const p2WinStart = Math.max(0, n - 3);

    const bearRejectionIntact = (k, level) => {
      for (let m = k; m < n; m++) {
        if (!(bars[m].c < level)) return false;
      }
      return true;
    };
    const bullBounceIntact = (k, level) => {
      for (let m = k; m < n; m++) {
        if (!(bars[m].c > level)) return false;
      }
      return true;
    };

    let bearLiqMatch = null;
    let bullLiqMatch = null;

    if (bearPdOk || bullPdOk) {
      for (let k = n - 1; k >= winStart; k--) {
        const bk = bars[k];
        const pw = getPrevCalendarWeekAtCached(bars, weekStarts, k);
        const pdHigh = bars[k - 1].h;
        const pdLow = bars[k - 1].l;
        const pdDate = bars[k - 1].date;

        if (bearPdOk && !bearLiqMatch) {
          const bslSwing = lastBslSweptAt[k];
          if (pw && bk.h > pw.hi && bearRejectionIntact(k, pw.hi)) {
            bearLiqMatch = { kind: 'pwHigh', label: '前週高値(pwHigh)', level: pw.hi, levelDate: pw.label, sweepDate: bk.date };
          } else if (bslSwing && bk.h > bslSwing.price && bearRejectionIntact(k, bslSwing.price)) {
            bearLiqMatch = { kind: 'BSL', label: 'スイングハイ(BSL)', level: bslSwing.price, levelDate: bslSwing.date, sweepDate: bk.date };
          } else if (bk.h > pdHigh && bearRejectionIntact(k, pdHigh)) {
            bearLiqMatch = { kind: 'pdHigh', label: '前日高値(pdHigh)', level: pdHigh, levelDate: pdDate, sweepDate: bk.date };
          }
        }

        if (bullPdOk && !bullLiqMatch) {
          const sslSwing = lastSslSweptAt[k];
          if (pw && bk.l < pw.lo && bullBounceIntact(k, pw.lo)) {
            bullLiqMatch = { kind: 'pwLow', label: '前週安値(pwLow)', level: pw.lo, levelDate: pw.label, sweepDate: bk.date };
          } else if (sslSwing && bk.l < sslSwing.price && bullBounceIntact(k, sslSwing.price)) {
            bullLiqMatch = { kind: 'SSL', label: 'スイングロー(SSL)', level: sslSwing.price, levelDate: sslSwing.date, sweepDate: bk.date };
          } else if (bk.l < pdLow && bullBounceIntact(k, pdLow)) {
            bullLiqMatch = { kind: 'pdLow', label: '前日安値(pdLow)', level: pdLow, levelDate: pdDate, sweepDate: bk.date };
          }
        }

        if ((!bearPdOk || bearLiqMatch) && (!bullPdOk || bullLiqMatch)) break;
      }
    }

    let bearFvgIrMatch = null;
    if (bearPdOk && bearLiqMatch) {
      for (let i = activeBearIrs.length - 1; i >= 0; i--) {
        const r = activeBearIrs[i];
        const startCheck = Math.max(r.testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].h >= r.price * 0.999 && bars[k].c < r.price) {
            bearFvgIrMatch = {
              kind: 'Bearish IR',
              level: r.price,
              zone: null,
              formDate: r.date,
              touchDate: bars[k].date,
              reason: `${bars[k].date}に有効Bearish IR ${fmtNum(r.price)} (${r.date}形成)へタッチ後に反落反応`
            };
            break;
          }
        }
        if (bearFvgIrMatch) break;
      }
      if (!bearFvgIrMatch) {
        for (let i = activeBearFvgs.length - 1; i >= 0; i--) {
          const f = activeBearFvgs[i];
          const startCheck = Math.max(f.idx + 2, p2WinStart);
          for (let k = n - 1; k >= startCheck; k--) {
            if (bars[k].h >= f.bottom && bars[k].l <= f.top) {
              bearFvgIrMatch = {
                kind: 'Bearish FVG',
                level: f.ce,
                zone: { bottom: f.bottom, top: f.top },
                formDate: f.date,
                touchDate: bars[k].date,
                reason: `${bars[k].date}に未埋めBearish FVG ${fmtNum(f.bottom)}〜${fmtNum(f.top)} (${f.date}形成)ゾーン内へ滞在`
              };
              break;
            }
          }
          if (bearFvgIrMatch) break;
        }
      }
    }

    let bullFvgIrMatch = null;
    if (bullPdOk && bullLiqMatch) {
      for (let i = activeBullIrs.length - 1; i >= 0; i--) {
        const r = activeBullIrs[i];
        const startCheck = Math.max(r.testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].l <= r.price * 1.001 && bars[k].c > r.price) {
            bullFvgIrMatch = {
              kind: 'Bullish IR',
              level: r.price,
              zone: null,
              formDate: r.date,
              touchDate: bars[k].date,
              reason: `${bars[k].date}に有効Bullish IR ${fmtNum(r.price)} (${r.date}形成)へタッチ後に反発反応`
            };
            break;
          }
        }
        if (bullFvgIrMatch) break;
      }
      if (!bullFvgIrMatch) {
        for (let i = activeBullFvgs.length - 1; i >= 0; i--) {
          const f = activeBullFvgs[i];
          const startCheck = Math.max(f.idx + 2, p2WinStart);
          for (let k = n - 1; k >= startCheck; k--) {
            if (bars[k].l <= f.top && bars[k].h >= f.bottom) {
              bullFvgIrMatch = {
                kind: 'Bullish FVG',
                level: f.ce,
                zone: { bottom: f.bottom, top: f.top },
                formDate: f.date,
                touchDate: bars[k].date,
                reason: `${bars[k].date}に未埋めBullish FVG ${fmtNum(f.bottom)}〜${fmtNum(f.top)} (${f.date}形成)ゾーン内へ滞在`
              };
              break;
            }
          }
          if (bullFvgIrMatch) break;
        }
      }
    }

    const bullOk = bullPdOk && Boolean(bullLiqMatch) && Boolean(bullFvgIrMatch);
    const bearOk = bearPdOk && Boolean(bearLiqMatch) && Boolean(bearFvgIrMatch);
    if (!bullOk && !bearOk) continue;

    const signals = [];
    if (bullOk) signals.push('Bullish');
    if (bearOk) signals.push('Bearish');

    const result = { signals };
    if (bullOk) {
      result.bullish = {
        direction: 'Bullish',
        ok: true,
        metCount: 3,
        principles: {
          liquidity: {
            ok: true,
            title: '原則1: SSLスイープ＋反発確定（直近3営業日以内）',
            kind: bullLiqMatch.kind,
            level: bullLiqMatch.level,
            levelDate: bullLiqMatch.levelDate,
            sweepDate: bullLiqMatch.sweepDate,
            reason: `${bullLiqMatch.sweepDate}に${bullLiqMatch.label} ${fmtNum(bullLiqMatch.level)} (${bullLiqMatch.levelDate})をスイープ後、水準超で反発確定`
          },
          fvgIr: {
            ok: true,
            title: '原則2: 有効Bullish IR反応 / 未埋めBullish FVG滞在（直近3営業日以内）',
            kind: bullFvgIrMatch.kind,
            level: bullFvgIrMatch.level,
            zone: bullFvgIrMatch.zone,
            formDate: bullFvgIrMatch.formDate,
            touchDate: bullFvgIrMatch.touchDate,
            reason: bullFvgIrMatch.reason
          },
          pd: {
            ok: true,
            title: '原則3: 前月レンジ Discount 側（50%以下）',
            month: pm.month,
            high: pm.hi,
            low: pm.lo,
            eq: pm.eq,
            pct: pmPct,
            zone: pmZone,
            reason: `${pm.month}レンジ (${fmtNum(pm.lo)}〜${fmtNum(pm.hi)}, Eq ${fmtNum(pm.eq)}) の ${fmtNum(pmPct, 1)}% (Discount 50%以下・成立)`
          }
        }
      };
    }
    if (bearOk) {
      result.bearish = {
        direction: 'Bearish',
        ok: true,
        metCount: 3,
        principles: {
          liquidity: {
            ok: true,
            title: '原則1: BSLスイープ＋反落確定（直近3営業日以内）',
            kind: bearLiqMatch.kind,
            level: bearLiqMatch.level,
            levelDate: bearLiqMatch.levelDate,
            sweepDate: bearLiqMatch.sweepDate,
            reason: `${bearLiqMatch.sweepDate}に${bearLiqMatch.label} ${fmtNum(bearLiqMatch.level)} (${bearLiqMatch.levelDate})をスイープ後、水準未満で反落確定`
          },
          fvgIr: {
            ok: true,
            title: '原則2: 有効Bearish IR反応 / 未埋めBearish FVG滞在（直近3営業日以内）',
            kind: bearFvgIrMatch.kind,
            level: bearFvgIrMatch.level,
            zone: bearFvgIrMatch.zone,
            formDate: bearFvgIrMatch.formDate,
            touchDate: bearFvgIrMatch.touchDate,
            reason: bearFvgIrMatch.reason
          },
          pd: {
            ok: true,
            title: '原則3: 前月レンジ Premium 側（50%以上）',
            month: pm.month,
            high: pm.hi,
            low: pm.lo,
            eq: pm.eq,
            pct: pmPct,
            zone: pmZone,
            reason: `${pm.month}レンジ (${fmtNum(pm.lo)}〜${fmtNum(pm.hi)}, Eq ${fmtNum(pm.eq)}) の ${fmtNum(pmPct, 1)}% (Premium 50%以上・成立)`
          }
        }
      };
    }

    onSignal(t, result);
  }
}
