import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  filterConfirmedBars,
  detectFvgs,
  analyzeTimeframeStructure
} from '../js/smc_engine.js';
import {
  buildMultiTimeframeBars,
  getCalendarWeekStart,
  getCalendarWeekEndWeekday,
  getCalendarMonthEndWeekday
} from '../js/mtf.js';
import {
  classifyRegimes,
  BACKTEST_HORIZONS
} from '../js/backtest.js';
import { clamp } from '../js/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT_DIR, 'nikkei225.json');

export const EXPLORE_START = '2016-12-08';
export const EXPLORE_END = '2021-12-31';
export const VALIDATE_START = '2022-01-01';
export const VALIDATE_END = '2026-12-07';
export const MIN_SAMPLE_N = 30;
export const DEFAULT_OBS_WINDOW = 60; // 事前固定: 形成後 60 営業日上限

export const EVENT_KEYS = ['E1', 'C25', 'E2', 'C75', 'E3'];
export const EVENT_LABELS = {
  E1: 'E1: 初回タッチ (0%端)',
  C25: '対照 25% 到達',
  E2: 'E2: CE 到達 (50%)',
  C75: '対照 75% 到達',
  E3: 'E3: 全埋め (99.5%+)'
};

export function classifyPeriod(date) {
  if (date >= EXPLORE_START && date <= EXPLORE_END) return 'explore';
  if (date >= VALIDATE_START && date <= VALIDATE_END) return 'validate';
  return 'other';
}

export function mean(values) {
  if (!values || values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 期間別・方向別・レジーム別の市場ベースライン（1/3/5日 一致率・平均・中央値）
 * 先行分析 analysis/a3_a4_analysis.mjs と完全同一定義。
 */
export function computeMarketBaselines(confirmed, regimes, horizons = BACKTEST_HORIZONS) {
  const n = confirmed.length;
  const periods = ['all', 'explore', 'validate'];
  const regimeKeys = ['all', 'uptrend', 'downtrend', 'unclassified'];
  const out = {};

  for (const p of periods) {
    out[p] = {};
    for (const rk of regimeKeys) {
      const idxs = [];
      for (let t = 0; t < n; t++) {
        if (p !== 'all' && classifyPeriod(confirmed[t].date) !== p) continue;
        if (rk !== 'all' && regimes[t].regime !== rk) continue;
        idxs.push(t);
      }

      const bull = {};
      const bear = {};
      for (const h of horizons) {
        const bullVals = [];
        const bearVals = [];
        let bullHits = 0;
        let bearHits = 0;
        for (const t of idxs) {
          if (t + h >= n) continue;
          const r = ((confirmed[t + h].c - confirmed[t].c) / confirmed[t].c) * 100;
          bullVals.push(r);
          bearVals.push(-r);
          if (r > 0) bullHits++;
          if (-r > 0) bearHits++;
        }
        bull[h] = {
          n: bullVals.length,
          hits: bullHits,
          hitRate: bullVals.length > 0 ? (bullHits / bullVals.length) * 100 : null,
          mean: mean(bullVals),
          median: median(bullVals),
          lowN: bullVals.length < MIN_SAMPLE_N
        };
        bear[h] = {
          n: bearVals.length,
          hits: bearHits,
          hitRate: bearVals.length > 0 ? (bearHits / bearVals.length) * 100 : null,
          mean: mean(bearVals),
          median: median(bearVals),
          lowN: bearVals.length < MIN_SAMPLE_N
        };
      }
      out[p][rk] = { days: idxs.length, bull, bear };
    }
  }
  return out;
}

/**
 * 現行 detectFvgs の定義と 100% 一致する FVG イベント追跡器（任意時間足バー列対応）。
 * - 3本足 [i-1, i, i+1] から Bullish / Bearish FVG を検出（confirmIdx = i + 1）。
 * - 形成後 j = i + 2 .. n - 1 を先読みなしで逐次走査し、
 *   最終 fillPct / status および各イベントの初回到達インデックス・当日到達深さを記録する。
 */
export function trackFvgsOnBars(bars, options = {}) {
  const { timeframe = 'daily' } = options;
  const n = (bars || []).length;
  if (n < 3) return [];

  const tracked = [];
  for (let i = 1; i < n - 1; i++) {
    const startDate = bars[i - 1].startDate || bars[i - 1].date;
    const endDate = bars[i].endDate || bars[i].date;
    const confirmDate = bars[i + 1].date;
    const confirmIdx = i + 1;

    const specs = [];
    if (bars[i - 1].h < bars[i + 1].l) {
      specs.push({
        type: 'Bullish FVG',
        dir: 'bull',
        bottom: bars[i - 1].h,
        top: bars[i + 1].l
      });
    }
    if (bars[i - 1].l > bars[i + 1].h) {
      specs.push({
        type: 'Bearish FVG',
        dir: 'bear',
        top: bars[i - 1].l,
        bottom: bars[i + 1].h
      });
    }

    for (const sp of specs) {
      const { type, dir, top, bottom } = sp;
      const isBull = dir === 'bull';
      const width = top - bottom;
      const ce = (top + bottom) / 2;
      const level25 = isBull ? (top - width * 0.25) : (bottom + width * 0.25);
      const level75 = isBull ? (top - width * 0.75) : (bottom + width * 0.75);

      let extremeTouch = isBull ? top : bottom;
      const firstHit = { E1: null, E1_strict: null, C25: null, E2: null, C75: null, E3: null };

      for (let j = i + 2; j < n; j++) {
        const b = bars[j];
        const barTouch = isBull ? b.l : b.h;
        if (isBull) {
          extremeTouch = Math.min(extremeTouch, barTouch);
        } else {
          extremeTouch = Math.max(extremeTouch, barTouch);
        }

        const cumFillPct = isBull
          ? clamp(((top - extremeTouch) / width) * 100, 0, 100)
          : clamp(((extremeTouch - bottom) / width) * 100, 0, 100);
        const dayFillPct = isBull
          ? clamp(((top - barTouch) / width) * 100, 0, 100)
          : clamp(((barTouch - bottom) / width) * 100, 0, 100);
        const closeFillPct = isBull
          ? ((top - b.c) / width) * 100
          : ((b.c - bottom) / width) * 100;

        const makeHit = () => ({
          idx: j,
          date: b.date,
          daysFromConfirm: j - confirmIdx,
          dayFillPct,
          cumFillPct,
          closeFillPct,
          closedInsideZone: isBull ? (b.c >= bottom && b.c <= top) : (b.c >= bottom && b.c <= top),
          closedBeyondZone: isBull ? (b.c < bottom) : (b.c > top),
          closedHeldReversalSide: isBull ? (b.c >= ce) : (b.c <= ce),
          fullFilledSameDay: cumFillPct >= 99.5
        });

        const touchedEdge = isBull ? (b.l <= top) : (b.h >= bottom);
        if (firstHit.E1 === null && touchedEdge) firstHit.E1 = makeHit();
        if (firstHit.E1_strict === null && cumFillPct > 0) firstHit.E1_strict = makeHit();
        if (firstHit.C25 === null && cumFillPct >= 25.0) firstHit.C25 = makeHit();
        if (firstHit.E2 === null && cumFillPct >= 50.0) firstHit.E2 = makeHit();
        if (firstHit.C75 === null && cumFillPct >= 75.0) firstHit.C75 = makeHit();
        if (firstHit.E3 === null && cumFillPct >= 99.5) firstHit.E3 = makeHit();
      }

      const finalFillPct = isBull
        ? clamp(((top - extremeTouch) / width) * 100, 0, 100)
        : clamp(((extremeTouch - bottom) / width) * 100, 0, 100);
      const status = finalFillPct >= 99.5 ? '全埋め' : (finalFillPct > 0 ? '一部埋め' : '未埋め');

      tracked.push({
        type,
        dir,
        timeframe,
        idx: i,
        confirmIdx,
        date: bars[i].date,
        startDate,
        endDate,
        confirmDate,
        top,
        bottom,
        ce,
        width,
        widthPct: (width / ((top + bottom) / 2)) * 100,
        level25,
        level75,
        fillPct: finalFillPct,
        status,
        firstHit
      });
    }
  }
  return tracked;
}

/**
 * 前提再現照合:
 * 1) 日足全期間 (2,440本) で trackFvgsOnBars と現行 detectFvgs の全件 (fillPct, status, top, bottom, ce, date, confirmDate) が完全一致
 * 2) 探索期末 (2021-12-30) スライスで完全一致
 * 3) 40 時点の途中スライスで全 FVG の累積 fillPct / status が完全一致（先読みなし検証）
 * 4) 週足・月足（完成バー）でも現行 analyzeTimeframeStructure と完全一致
 */
export function verifyFvgEquivalence(rawBars, confirmed) {
  const n = confirmed.length;
  const lastClose = confirmed[n - 1].c;

  const compareLists = (prod, tracked, label) => {
    if (prod.length !== tracked.length) {
      throw new Error(`[${label}] FVG count mismatch: prod=${prod.length}, tracked=${tracked.length}`);
    }
    for (let k = 0; k < prod.length; k++) {
      const a = prod[k];
      const b = tracked[k];
      if (
        a.type !== b.type ||
        a.idx !== b.idx ||
        a.date !== b.date ||
        a.confirmDate !== b.confirmDate ||
        Math.abs(a.top - b.top) > 1e-12 ||
        Math.abs(a.bottom - b.bottom) > 1e-12 ||
        Math.abs(a.ce - b.ce) > 1e-12 ||
        Math.abs(a.fillPct - b.fillPct) > 1e-12 ||
        a.status !== b.status
      ) {
        throw new Error(`[${label}] FVG mismatch at #${k}: prod=${JSON.stringify(a)}, tracked=${JSON.stringify(b)}`);
      }
    }
  };

  // 1. 日足全期間
  const prodDaily = detectFvgs(confirmed, lastClose, { timeframe: 'daily' });
  const trackedDaily = trackFvgsOnBars(confirmed, { timeframe: 'daily' });
  compareLists(prodDaily, trackedDaily, 'daily-full');

  // 2. 探索期末スライス
  const cutIdx = confirmed.findIndex(b => b.date > EXPLORE_END);
  const expBars = confirmed.slice(0, cutIdx);
  const prodExp = detectFvgs(expBars, expBars[expBars.length - 1].c, { timeframe: 'daily' });
  const trackedExp = trackFvgsOnBars(expBars, { timeframe: 'daily' });
  compareLists(prodExp, trackedExp, 'daily-explore-end');

  // 3. 途中スライス 40 時点での逐次一致チェック（先読みなし）
  const step = Math.max(1, Math.floor((n - 20) / 40));
  let checkedSlices = 0;
  for (let t = 20; t < n; t += step) {
    const sub = confirmed.slice(0, t + 1);
    const pSub = detectFvgs(sub, sub[t].c, { timeframe: 'daily' });
    const tSub = trackFvgsOnBars(sub, { timeframe: 'daily' });
    compareLists(pSub, tSub, `daily-slice-${t}`);
    checkedSlices++;
  }

  // 4. 週足・月足（完成バー）照合
  const mtf = buildMultiTimeframeBars(rawBars);
  const prodWeeklyStruct = analyzeTimeframeStructure(mtf.weekly.bars, lastClose, { timeframe: 'weekly' });
  const trackedWeekly = trackFvgsOnBars(prodWeeklyStruct.completedBars, { timeframe: 'weekly' });
  compareLists(prodWeeklyStruct.fvgs, trackedWeekly, 'weekly-full');

  const prodMonthlyStruct = analyzeTimeframeStructure(mtf.monthly.bars, lastClose, { timeframe: 'monthly' });
  const trackedMonthly = trackFvgsOnBars(prodMonthlyStruct.completedBars, { timeframe: 'monthly' });
  compareLists(prodMonthlyStruct.fvgs, trackedMonthly, 'monthly-full');

  // E1 の `<=` vs `<` 境界差分件数確認
  const edgeExactOnly = trackedDaily.filter(f => {
    const a = f.firstHit.E1?.idx ?? null;
    const b = f.firstHit.E1_strict?.idx ?? null;
    return a !== b;
  }).length;

  return {
    confirmedCount: n,
    startDate: confirmed[0].date,
    endDate: confirmed[n - 1].date,
    exploreBars: cutIdx,
    validateBars: n - cutIdx,
    dailyCount: prodDaily.length,
    dailyBull: prodDaily.filter(f => f.type === 'Bullish FVG').length,
    dailyBear: prodDaily.filter(f => f.type === 'Bearish FVG').length,
    dailyStatusCounts: {
      full: prodDaily.filter(f => f.status === '全埋め').length,
      partial: prodDaily.filter(f => f.status === '一部埋め').length,
      unfilled: prodDaily.filter(f => f.status === '未埋め').length
    },
    exploreEndDailyCount: prodExp.length,
    checkedSlices,
    edgeExactOnly,
    weeklyCompletedBars: prodWeeklyStruct.completedCount,
    weeklyCount: prodWeeklyStruct.fvgs.length,
    weeklyBull: prodWeeklyStruct.fvgs.filter(f => f.type === 'Bullish FVG').length,
    weeklyBear: prodWeeklyStruct.fvgs.filter(f => f.type === 'Bearish FVG').length,
    monthlyCompletedBars: prodMonthlyStruct.completedCount,
    monthlyCount: prodMonthlyStruct.fvgs.length,
    monthlyBull: prodMonthlyStruct.fvgs.filter(f => f.type === 'Bullish FVG').length,
    monthlyBear: prodMonthlyStruct.fvgs.filter(f => f.type === 'Bearish FVG').length
  };
}

/**
 * 日足 FVG イベント抽出（観察窓 obsWindow 上限: 60 営業日 or Infinity）。
 * - 各イベント (E1, C25, E2, C75, E3) の初回到達日が confirmIdx + obsWindow 以内なら採用。
 * - 反転方向リターン: Bullish FVG = 上昇方向 (+rawRet)、Bearish FVG = 下落方向 (-rawRet)。
 */
export function buildDailyFvgEvents(confirmed, regimes, trackedFvgs, options = {}) {
  const { obsWindow = DEFAULT_OBS_WINDOW } = options;
  const n = confirmed.length;
  const finiteWindow = Number.isFinite(obsWindow);

  const byEvent = { E1: [], C25: [], E2: [], C75: [], E3: [] };
  const fvgCensorStats = {
    totalFvgs: trackedFvgs.length,
    completeWindowFvgs: 0,
    endCensoredFvgs: 0,
    reachedWithinWindow: { E1: 0, C25: 0, E2: 0, C75: 0, E3: 0 },
    reachedCompleteWindow: { E1: 0, C25: 0, E2: 0, C75: 0, E3: 0 },
    crossPeriodBoundaryEvents: { E1: 0, C25: 0, E2: 0, C75: 0, E3: 0 }
  };

  for (const f of trackedFvgs) {
    const hasCompleteWindow = finiteWindow ? (f.confirmIdx + obsWindow < n) : true;
    if (hasCompleteWindow) fvgCensorStats.completeWindowFvgs++;
    else fvgCensorStats.endCensoredFvgs++;

    const formPeriod = classifyPeriod(f.confirmDate);
    const e1Idx = f.firstHit.E1 && (!finiteWindow || f.firstHit.E1.daysFromConfirm <= obsWindow)
      ? f.firstHit.E1.idx
      : null;

    for (const ek of EVENT_KEYS) {
      const hit = f.firstHit[ek];
      if (!hit) continue;
      if (finiteWindow && hit.daysFromConfirm > obsWindow) continue;

      fvgCensorStats.reachedWithinWindow[ek]++;
      if (hasCompleteWindow) fvgCensorStats.reachedCompleteWindow[ek]++;

      const t = hit.idx;
      const evDate = confirmed[t].date;
      const evPeriod = classifyPeriod(evDate);
      if (formPeriod !== evPeriod) {
        fvgCensorStats.crossPeriodBoundaryEvents[ek]++;
      }

      const revReturns = {};
      for (const h of BACKTEST_HORIZONS) {
        if (t + h < n) {
          const rawRet = ((confirmed[t + h].c - confirmed[t].c) / confirmed[t].c) * 100;
          revReturns[h] = f.dir === 'bull' ? rawRet : -rawRet;
        } else {
          revReturns[h] = null;
        }
      }

      byEvent[ek].push({
        eventKey: ek,
        fvgType: f.type,
        dir: f.dir, // 'bull' | 'bear'
        fvgIdx: f.idx,
        confirmIdx: f.confirmIdx,
        confirmDate: f.confirmDate,
        formPeriod,
        eventIdx: t,
        eventDate: evDate,
        period: evPeriod,
        regime: regimes[t].regime,
        daysFromConfirm: hit.daysFromConfirm,
        dayFillPct: hit.dayFillPct,
        cumFillPct: hit.cumFillPct,
        closeFillPct: hit.closeFillPct,
        closedInsideZone: hit.closedInsideZone,
        closedBeyondZone: hit.closedBeyondZone,
        closedHeldReversalSide: hit.closedHeldReversalSide,
        fullFilledSameDay: hit.fullFilledSameDay,
        sameDayAsE1: e1Idx !== null && t === e1Idx,
        widthPct: f.widthPct,
        revReturns
      });
    }
  }

  return { byEvent, fvgCensorStats };
}

/**
 * 同日・同方向・同イベントの重複排除（直近形成 FVG 1件のみ採用）
 */
export function deduplicateEventsByDay(events) {
  const map = new Map();
  for (const ev of events) {
    const key = `${ev.eventKey}:${ev.dir}:${ev.eventIdx}`;
    const prev = map.get(key);
    if (!prev || ev.confirmIdx > prev.confirmIdx) {
      map.set(key, ev);
    }
  }
  return Array.from(map.values());
}

/**
 * イベント集合の集計（1/3/5日 一致率・平均・中央値＋無条件加重・同レジーム加重ベースライン）
 */
export function summarizeEvents(events, periodBaselines, horizons = BACKTEST_HORIZONS) {
  const totalEvents = events.length;
  const daysArr = events.map(e => e.daysFromConfirm).filter(Number.isFinite);
  const fullFillSameDayCnt = events.filter(e => e.fullFilledSameDay).length;
  const sameDayAsE1Cnt = events.filter(e => e.sameDayAsE1).length;
  const closedBeyondCnt = events.filter(e => e.closedBeyondZone).length;

  const hStats = {};
  const uncondBase = {};
  const regimeBase = {};

  for (const h of horizons) {
    const vals = [];
    let hits = 0;
    let sumUncondHit = 0, sumUncondMean = 0, sumUncondMed = 0, cntUncond = 0;
    let sumRegHit = 0, sumRegMean = 0, sumRegMed = 0, cntReg = 0;

    for (const ev of events) {
      const r = ev.revReturns[h];
      if (!Number.isFinite(r)) continue;
      vals.push(r);
      if (r > 0) hits++;

      const ub = periodBaselines?.all?.[ev.dir]?.[h];
      if (ub && Number.isFinite(ub.hitRate)) {
        sumUncondHit += ub.hitRate;
        sumUncondMean += ub.mean;
        sumUncondMed += ub.median;
        cntUncond++;
      }

      const rb = periodBaselines?.[ev.regime]?.[ev.dir]?.[h];
      if (rb && Number.isFinite(rb.hitRate)) {
        sumRegHit += rb.hitRate;
        sumRegMean += rb.mean;
        sumRegMed += rb.median;
        cntReg++;
      }
    }

    const n = vals.length;
    const hitRate = n > 0 ? (hits / n) * 100 : null;
    const avg = mean(vals);
    const med = median(vals);
    const ubHit = cntUncond > 0 ? sumUncondHit / cntUncond : null;
    const ubMean = cntUncond > 0 ? sumUncondMean / cntUncond : null;
    const ubMed = cntUncond > 0 ? sumUncondMed / cntUncond : null;
    const rbHit = cntReg > 0 ? sumRegHit / cntReg : null;
    const rbMean = cntReg > 0 ? sumRegMean / cntReg : null;
    const rbMed = cntReg > 0 ? sumRegMed / cntReg : null;

    hStats[h] = {
      n,
      hits,
      hitRate,
      mean: avg,
      median: med,
      lowN: n < MIN_SAMPLE_N,
      vsUncondHit: (hitRate !== null && ubHit !== null) ? hitRate - ubHit : null,
      vsUncondMean: (avg !== null && ubMean !== null) ? avg - ubMean : null,
      vsUncondMed: (med !== null && ubMed !== null) ? med - ubMed : null,
      vsRegHit: (hitRate !== null && rbHit !== null) ? hitRate - rbHit : null,
      vsRegMean: (avg !== null && rbMean !== null) ? avg - rbMean : null,
      vsRegMed: (med !== null && rbMed !== null) ? med - rbMed : null
    };
    uncondBase[h] = { hitRate: ubHit, mean: ubMean, median: ubMed, n: cntUncond };
    regimeBase[h] = { hitRate: rbHit, mean: rbMean, median: rbMed, n: cntReg };
  }

  return {
    totalEvents,
    avgDays: mean(daysArr),
    medDays: median(daysArr),
    fullFillSameDayRate: totalEvents > 0 ? (fullFillSameDayCnt / totalEvents) * 100 : null,
    sameDayAsE1Rate: totalEvents > 0 ? (sameDayAsE1Cnt / totalEvents) * 100 : null,
    closedBeyondRate: totalEvents > 0 ? (closedBeyondCnt / totalEvents) * 100 : null,
    horizons: hStats,
    uncondBase,
    regimeBase
  };
}

/**
 * 構造分解: 初回タッチ日 (E1) の当日最大到達深さ帯域別（互いに排他）
 * - band0_25:   0% <= dayFill < 25%
 * - band25_50: 25% <= dayFill < 50%
 * - band50_75: 50% <= dayFill < 75%
 * - band75_99: 75% <= dayFill < 99.5%
 * - bandFull:  dayFill >= 99.5%
 */
export function buildTouchDepthBandSummary(e1Events, periodBaselines) {
  const bands = [
    { key: '0-25%', label: '0〜25%（浅いタッチ止まり）', fn: e => e.dayFillPct < 25 },
    { key: '25-50%', label: '25〜50%（CE手前止まり）', fn: e => e.dayFillPct >= 25 && e.dayFillPct < 50 },
    { key: '50-75%', label: '50〜75%（CE到達・反発帯）', fn: e => e.dayFillPct >= 50 && e.dayFillPct < 75 },
    { key: '75-99.5%', label: '75〜99.5%（深い押し・未全埋）', fn: e => e.dayFillPct >= 75 && e.dayFillPct < 99.5 },
    { key: '99.5%+', label: '99.5%+（当日全埋め貫通）', fn: e => e.dayFillPct >= 99.5 }
  ];
  const out = {};
  for (const b of bands) {
    out[b.key] = {
      label: b.label,
      all: summarizeEvents(e1Events.filter(b.fn), periodBaselines),
      bull: summarizeEvents(e1Events.filter(e => e.dir === 'bull' && b.fn(e)), periodBaselines),
      bear: summarizeEvents(e1Events.filter(e => e.dir === 'bear' && b.fn(e)), periodBaselines)
    };
  }
  return out;
}

/**
 * 現行スコア（日足 Component 2）の「CE を境に吸引／反発を切り替える」ロジックを
 * 先読みなし営業日ベースで直接点検する。
 *
 * 現行 js/smc_engine.js L780-807 の条件そのまま:
 * - activeUnfilledBullFvg = 時点 t で status !== '全埋め' の直近 Bullish FVG
 *   - 吸引帯 (score -8): ce < c <= top * 1.015  （内訳: 純ゾーン上半分 ce < c <= top / ゾーン上マージン top < c <= top*1.015）
 *   - 反発帯 (score +12): bottom < c <= ce
 *   - 全埋め (score +10): c <= bottom （注: 終値<=bottom の時点で当日 fillPct=100% なので実際には unfilledFvgs から落ちることも確認！）
 * - activeUnfilledBearFvg = 時点 t で status !== '全埋め' の直近 Bearish FVG
 *   - 吸引帯 (score +8): bottom * 0.985 <= c < ce
 *   - 反落帯 (score -12): ce <= c < top
 *   - 全埋め (score -10): c >= top
 *
 * さらに純ゾーン内（bottom < c < top）を 4 分割（0-25% / 25-50% / 50-75% / 75-100%）し、
 * 「CE=50% を境に本当にリターンの符号が逆転するか（吸引→反発になるか）」を直接検証する。
 */
export function evaluateComponent2DailyZoneCut(confirmed, regimes) {
  const n = confirmed.length;
  // 各日 t で先読みなし incremental FVG 管理（detectFvgs と 100% 等価）
  const activeFvgs = []; // { type, dir, idx, confirmIdx, top, bottom, ce, width, minTouch, maxTouch, fillPct, status }
  const records = [];

  for (let t = 0; t < n; t++) {
    const b = confirmed[t];
    // 1. 既存 FVG の埋め率を当日の足で更新（j = t >= i + 2）
    for (const f of activeFvgs) {
      if (f.dir === 'bull') {
        if (b.l < f.minTouch) f.minTouch = b.l;
        f.fillPct = clamp(((f.top - f.minTouch) / f.width) * 100, 0, 100);
      } else {
        if (b.h > f.maxTouch) f.maxTouch = b.h;
        f.fillPct = clamp(((f.maxTouch - f.bottom) / f.width) * 100, 0, 100);
      }
      f.status = f.fillPct >= 99.5 ? '全埋め' : (f.fillPct > 0 ? '一部埋め' : '未埋め');
    }

    // 2. 当日 t が 3本目 (i + 1 = t => i = t - 1) となる新規 FVG を追加
    if (t >= 2) {
      const i = t - 1;
      if (confirmed[i - 1].h < confirmed[i + 1].l) {
        const bottom = confirmed[i - 1].h;
        const top = confirmed[i + 1].l;
        activeFvgs.push({
          type: 'Bullish FVG',
          dir: 'bull',
          idx: i,
          confirmIdx: t,
          top,
          bottom,
          ce: (top + bottom) / 2,
          width: top - bottom,
          minTouch: top,
          maxTouch: bottom,
          fillPct: 0,
          status: '未埋め'
        });
      }
      if (confirmed[i - 1].l > confirmed[i + 1].h) {
        const top = confirmed[i - 1].l;
        const bottom = confirmed[i + 1].h;
        activeFvgs.push({
          type: 'Bearish FVG',
          dir: 'bear',
          idx: i,
          confirmIdx: t,
          top,
          bottom,
          ce: (top + bottom) / 2,
          width: top - bottom,
          minTouch: top,
          maxTouch: bottom,
          fillPct: 0,
          status: '未埋め'
        });
      }
    }

    // 3. 現行 analyzeTimeframeStructure と完全同一の activeUnfilledBullFvg / activeUnfilledBearFvg を抽出
    let latestBull = null;
    let latestBear = null;
    for (let k = activeFvgs.length - 1; k >= 0; k--) {
      const f = activeFvgs[k];
      if (f.status === '全埋め') continue;
      if (!latestBull && f.dir === 'bull') latestBull = f;
      if (!latestBear && f.dir === 'bear') latestBear = f;
      if (latestBull && latestBear) break;
    }

    const c = b.c;
    const evalActive = (f) => {
      if (!f) return;
      const isBull = f.dir === 'bull';
      let comp2Band = null;
      let pureQuarter = null;

      if (isBull) {
        if (c > f.bottom && c <= f.top * 1.015) {
          if (c > f.ce) {
            comp2Band = c <= f.top ? 'magnet_inside' : 'magnet_margin';
          } else {
            comp2Band = 'react_ce';
          }
        } else if (c <= f.bottom) {
          comp2Band = 'full_below';
        }
        if (c > f.bottom && c <= f.top) {
          const depthPct = ((f.top - c) / f.width) * 100;
          if (depthPct < 25) pureQuarter = 'q0_25';
          else if (depthPct < 50) pureQuarter = 'q25_50';
          else if (depthPct < 75) pureQuarter = 'q50_75';
          else pureQuarter = 'q75_100';
        }
      } else {
        if (c < f.top && c >= f.bottom * 0.985) {
          if (c < f.ce) {
            comp2Band = c >= f.bottom ? 'magnet_inside' : 'magnet_margin';
          } else {
            comp2Band = 'react_ce';
          }
        } else if (c >= f.top) {
          comp2Band = 'full_above';
        }
        if (c >= f.bottom && c < f.top) {
          const depthPct = ((c - f.bottom) / f.width) * 100;
          if (depthPct < 25) pureQuarter = 'q0_25';
          else if (depthPct < 50) pureQuarter = 'q25_50';
          else if (depthPct < 75) pureQuarter = 'q50_75';
          else pureQuarter = 'q75_100';
        }
      }

      if (!comp2Band) return;
      const revReturns = {};
      for (const h of BACKTEST_HORIZONS) {
        if (t + h < n) {
          const rawRet = ((confirmed[t + h].c - c) / c) * 100;
          // FVG 反転方向: Bullish FVG = 上昇 (+rawRet), Bearish FVG = 下落 (-rawRet)
          revReturns[h] = isBull ? rawRet : -rawRet;
        } else {
          revReturns[h] = null;
        }
      }
      records.push({
        t,
        date: b.date,
        period: classifyPeriod(b.date),
        regime: regimes[t].regime,
        dir: f.dir,
        comp2Band,
        pureQuarter,
        daysFromConfirm: t - f.confirmIdx,
        fullFilledSameDay: false,
        sameDayAsE1: false,
        closedBeyondZone: false,
        revReturns
      });
    };

    evalActive(latestBull);
    evalActive(latestBear);
  }

  return records;
}

/**
 * 現行 HTF 補正（evaluateHtfMtfAdjustment の週足・月足 FVG ゾーン内 CE 切替）を
 * 先読みなし営業日ベースで直接点検する。
 * - 各確定日 t において完成済み週足/月足バーのみから未埋め FVG を抽出し、
 *   bottom <= c <= top となる営業日を「CE手前（吸引）」と「CE超（反発/反落帯）」に分けて集計。
 */
export function evaluateHtfZoneCut(rawBars, confirmed, regimes, timeframe) {
  const n = confirmed.length;
  const mtfFull = buildMultiTimeframeBars(rawBars);
  const fullHtfBars = timeframe === 'weekly' ? mtfFull.weekly.completedBars : mtfFull.monthly.completedBars;

  // 各完成 HTF バーが初めて「完成（incomplete === false）」となる日足インデックスを事前算出
  const barAvailIdx = fullHtfBars.map(hb => {
    const endWd = timeframe === 'weekly'
      ? getCalendarWeekEndWeekday(hb.period)
      : getCalendarMonthEndWeekday(hb.period);
    if (hb.endDate >= endWd) {
      return confirmed.findIndex(b => b.date === hb.endDate);
    }
    return confirmed.findIndex(b => b.date > endWd);
  });

  const records = [];
  let completedCount = 0;

  for (let t = 0; t < n; t++) {
    while (completedCount < fullHtfBars.length && barAvailIdx[completedCount] >= 0 && barAvailIdx[completedCount] <= t) {
      completedCount++;
    }
    if (completedCount < 3) continue;

    // 時点 t で利用可能な完成済み HTF バー列（先読みなし）
    const curHtfBars = fullHtfBars.slice(0, completedCount);
    const curFvgs = detectFvgs(curHtfBars, confirmed[t].c, { timeframe });
    const unfilled = curFvgs.filter(f => f.status !== '全埋め');
    const c = confirmed[t].c;

    const evalDir = (type, dir) => {
      const inFvg = unfilled
        .filter(f => f.type === type && c >= f.bottom && c <= f.top)
        .slice(-1)[0] || null;
      if (!inFvg) return;
      const isBull = dir === 'bull';
      const band = isBull
        ? (c <= inFvg.ce ? 'react_ce' : 'magnet_inside')
        : (c >= inFvg.ce ? 'react_ce' : 'magnet_inside');
      const revReturns = {};
      for (const h of BACKTEST_HORIZONS) {
        if (t + h < n) {
          const rawRet = ((confirmed[t + h].c - c) / c) * 100;
          revReturns[h] = isBull ? rawRet : -rawRet;
        } else {
          revReturns[h] = null;
        }
      }
      records.push({
        t,
        date: confirmed[t].date,
        period: classifyPeriod(confirmed[t].date),
        regime: regimes[t].regime,
        dir,
        band,
        daysFromConfirm: 0,
        fullFilledSameDay: false,
        sameDayAsE1: false,
        closedBeyondZone: false,
        revReturns
      });
    };

    evalDir('Bullish FVG', 'bull');
    evalDir('Bearish FVG', 'bear');
  }

  return records;
}

/**
 * 週足・月足 FVG の日足ベース先読みなしイベント追跡（参考集計）
 * - 週足/月足バーの 3本足 FVG [H[i-1], H[i], H[i+1]] が確定・利用可能になる最初の日足インデックス availDailyIdx を特定:
 *   H[i+1] が incomplete === false となる最初の日足（その週/月の最終平日以降、または次の週/月の最初の営業日）
 * - 翌日以降 (j > availDailyIdx) の日足高安で E1/C25/E2/C75/E3 の初回到達日を特定（窓なし全期間 & 60営業日窓）。
 */
export function buildHtfFvgDailyEvents(rawBars, confirmed, regimes, timeframe, options = {}) {
  const { obsWindow = Infinity } = options;
  const mtf = buildMultiTimeframeBars(rawBars);
  const htfBars = timeframe === 'weekly' ? mtf.weekly.completedBars : mtf.monthly.completedBars;
  const htfFvgs = detectFvgs(htfBars, confirmed[confirmed.length - 1].c, { timeframe });

  const n = confirmed.length;
  const finiteWindow = Number.isFinite(obsWindow);
  const byEvent = { E1: [], C25: [], E2: [], C75: [], E3: [] };
  let totalValidFvgs = 0;
  let alreadyFullAtAvail = 0;

  for (const f of htfFvgs) {
    const confirmBar = htfBars[f.idx + 1];
    const periodEndWeekday = timeframe === 'weekly'
      ? getCalendarWeekEndWeekday(confirmBar.period)
      : getCalendarMonthEndWeekday(confirmBar.period);

    // 初めて confirmBar が incomplete === false になる日足インデックスを特定
    // 1) confirmBar.endDate === periodEndWeekday なら、その日足の終値確定時点で完成
    // 2) 祝日等で confirmBar.endDate < periodEndWeekday なら、periodEndWeekday より後の最初の営業日（翌週/翌月の初日）に確定
    let availDailyIdx = -1;
    if (confirmBar.endDate >= periodEndWeekday) {
      availDailyIdx = confirmed.findIndex(b => b.date === confirmBar.endDate);
    } else {
      availDailyIdx = confirmed.findIndex(b => b.date > periodEndWeekday);
    }
    if (availDailyIdx < 0 || availDailyIdx >= n - 1) continue;

    // ただし 2) のケースでは翌週/翌月の初日 (availDailyIdx) 自体に既にゾーンへ入っている可能性があるため、
    // 走査開始は confirmBar.endDate の翌営業日（availDailyIdx と同一またはそれ以降）とし、
    // availDailyIdx より前の日にはイベントを絶対に置かない（先読み完全排除）
    totalValidFvgs++;
    const isBull = f.type === 'Bullish FVG';
    const dir = isBull ? 'bull' : 'bear';
    const width = f.top - f.bottom;
    let extremeTouch = isBull ? f.top : f.bottom;

    // もし confirmBar.endDate と availDailyIdx の間に日足は無いはず（confirmBar.endDate がその期間の最終営業日なので、
    // 次の営業日が即座に翌期間の初日 = availDailyIdx）。念のためチェック。
    const firstAfterConfirmIdx = confirmed.findIndex(b => b.date > confirmBar.endDate);
    const startScanIdx = Math.max(availDailyIdx, firstAfterConfirmIdx);
    // availDailyIdx が confirmBar.endDate 自身（金曜/月末平日が営業日だった場合）なら翌日 availDailyIdx + 1 から走査
    const scanStart = confirmBar.endDate >= periodEndWeekday ? (availDailyIdx + 1) : startScanIdx;

    const firstHit = { E1: null, C25: null, E2: null, C75: null, E3: null };
    const scanEnd = finiteWindow ? Math.min(n - 1, availDailyIdx + obsWindow) : (n - 1);

    for (let j = scanStart; j <= scanEnd; j++) {
      const b = confirmed[j];
      const barTouch = isBull ? b.l : b.h;
      extremeTouch = isBull ? Math.min(extremeTouch, barTouch) : Math.max(extremeTouch, barTouch);
      const cumFillPct = isBull
        ? clamp(((f.top - extremeTouch) / width) * 100, 0, 100)
        : clamp(((extremeTouch - f.bottom) / width) * 100, 0, 100);
      const dayFillPct = isBull
        ? clamp(((f.top - barTouch) / width) * 100, 0, 100)
        : clamp(((barTouch - f.bottom) / width) * 100, 0, 100);

      const makeHit = () => ({
        idx: j,
        date: b.date,
        daysFromConfirm: j - availDailyIdx,
        dayFillPct,
        cumFillPct,
        closedBeyondZone: isBull ? (b.c < f.bottom) : (b.c > f.top),
        fullFilledSameDay: cumFillPct >= 99.5
      });

      const touchedEdge = isBull ? (b.l <= f.top) : (b.h >= f.bottom);
      if (firstHit.E1 === null && touchedEdge) firstHit.E1 = makeHit();
      if (firstHit.C25 === null && cumFillPct >= 25.0) firstHit.C25 = makeHit();
      if (firstHit.E2 === null && cumFillPct >= 50.0) firstHit.E2 = makeHit();
      if (firstHit.C75 === null && cumFillPct >= 75.0) firstHit.C75 = makeHit();
      if (firstHit.E3 === null && cumFillPct >= 99.5) firstHit.E3 = makeHit();
    }

    for (const ek of EVENT_KEYS) {
      const hit = firstHit[ek];
      if (!hit) continue;
      const t = hit.idx;
      const revReturns = {};
      for (const h of BACKTEST_HORIZONS) {
        if (t + h < n) {
          const rawRet = ((confirmed[t + h].c - confirmed[t].c) / confirmed[t].c) * 100;
          revReturns[h] = isBull ? rawRet : -rawRet;
        } else {
          revReturns[h] = null;
        }
      }
      byEvent[ek].push({
        eventKey: ek,
        fvgType: f.type,
        dir,
        confirmIdx: availDailyIdx,
        confirmDate: confirmed[availDailyIdx].date,
        eventIdx: t,
        eventDate: confirmed[t].date,
        period: classifyPeriod(confirmed[t].date),
        regime: regimes[t].regime,
        daysFromConfirm: hit.daysFromConfirm,
        dayFillPct: hit.dayFillPct,
        cumFillPct: hit.cumFillPct,
        closedBeyondZone: hit.closedBeyondZone,
        fullFilledSameDay: hit.fullFilledSameDay,
        sameDayAsE1: firstHit.E1 !== null && t === firstHit.E1.idx,
        revReturns
      });
    }
  }

  return { totalValidFvgs, alreadyFullAtAvail, byEvent };
}

/**
 * 先読み防止検証:
 * データを探索期末 (2021-12-30) で切断してイベント抽出と Component 2 判定を実行し、
 * 全期間データから抽出した探索期イベントと 100% 一致することを検証する。
 */
export function verifyNoLookahead(confirmed, fullEvents60, fullComp2) {
  const cutIdx = confirmed.findIndex(b => b.date > EXPLORE_END);
  const sub = confirmed.slice(0, cutIdx);
  const subRegimes = classifyRegimes(sub, 200);
  const subTracked = trackFvgsOnBars(sub, { timeframe: 'daily' });
  const subEv60 = buildDailyFvgEvents(sub, subRegimes, subTracked, { obsWindow: DEFAULT_OBS_WINDOW });

  const checkedCounts = {};
  for (const ek of EVENT_KEYS) {
    const fullExp = fullEvents60.byEvent[ek].filter(e => e.period === 'explore');
    const subExp = subEv60.byEvent[ek].filter(e => e.period === 'explore');
    if (fullExp.length !== subExp.length) {
      throw new Error(`Lookahead mismatch on ${ek}: full=${fullExp.length}, cut=${subExp.length}`);
    }
    for (let i = 0; i < fullExp.length; i++) {
      const a = fullExp[i];
      const b = subExp[i];
      if (
        a.fvgIdx !== b.fvgIdx ||
        a.eventIdx !== b.eventIdx ||
        a.eventDate !== b.eventDate ||
        a.dir !== b.dir ||
        a.regime !== b.regime ||
        Math.abs(a.dayFillPct - b.dayFillPct) > 1e-12 ||
        Math.abs(a.cumFillPct - b.cumFillPct) > 1e-12 ||
        a.fullFilledSameDay !== b.fullFilledSameDay
      ) {
        throw new Error(`Lookahead event detail mismatch on ${ek}[${i}]`);
      }
    }
    checkedCounts[ek] = fullExp.length;
  }

  // Component 2 営業日判定の先読み防止チェック
  const subComp2 = evaluateComponent2DailyZoneCut(sub, subRegimes);
  const fullComp2Exp = fullComp2.filter(r => r.period === 'explore');
  const subComp2Exp = subComp2.filter(r => r.period === 'explore');
  if (fullComp2Exp.length !== subComp2Exp.length) {
    throw new Error(`Lookahead mismatch on Comp2: full=${fullComp2Exp.length}, cut=${subComp2Exp.length}`);
  }
  for (let i = 0; i < fullComp2Exp.length; i++) {
    const a = fullComp2Exp[i];
    const b = subComp2Exp[i];
    if (a.t !== b.t || a.dir !== b.dir || a.comp2Band !== b.comp2Band || a.pureQuarter !== b.pureQuarter) {
      throw new Error(`Lookahead Comp2 mismatch at #${i}`);
    }
  }

  return {
    cutDate: sub[sub.length - 1].date,
    checkedCounts,
    comp2CheckedCount: fullComp2Exp.length
  };
}

// ==================== メイン実行 ====================

const fmtPct = (v, digits = 1) => (Number.isFinite(v) ? `${v.toFixed(digits)}%` : '—');
const fmtRet = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}%` : '—');
const fmtDiffPt = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}pt` : '—');

function printEventTable(title, byEvent, period, dirFilter, periodBaselines) {
  console.log(`\n### ${title} [${period} / ${dirFilter}]`);
  console.log('| イベント | n(5d) | 同日全埋 | 1日 一致率(平均/中央) | 3日 一致率(平均/中央) | 5日 一致率(平均/中央) | 5日 無条件Base | 5日 同RegBase |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const ek of EVENT_KEYS) {
    const list = byEvent[ek].filter(e =>
      (period === 'all' || e.period === period) &&
      (dirFilter === 'all' || e.dir === dirFilter)
    );
    const s = summarizeEvents(list, periodBaselines);
    const h1 = s.horizons[1], h3 = s.horizons[3], h5 = s.horizons[5];
    const ub5 = s.uncondBase[5], rb5 = s.regimeBase[5];
    const lowTag = h5.lowN ? '*' : '';
    console.log(
      `| ${EVENT_LABELS[ek]} | ${h5.n}${lowTag} | ${fmtPct(s.fullFillSameDayRate)} | ` +
      `${fmtPct(h1.hitRate)} (${fmtRet(h1.mean)}/${fmtRet(h1.median)}) | ` +
      `${fmtPct(h3.hitRate)} (${fmtRet(h3.mean)}/${fmtRet(h3.median)}) | ` +
      `${fmtPct(h5.hitRate)} (${fmtRet(h5.mean)}/${fmtRet(h5.median)}) | ` +
      `${fmtPct(ub5.hitRate)} (${fmtRet(ub5.mean)}/${fmtRet(ub5.median)}) | ` +
      `${fmtPct(rb5.hitRate)} (${fmtRet(rb5.mean)}/${fmtRet(rb5.median)}) |`
    );
  }
}

export function runA5Analysis() {
  const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const rawBars = raw.data || [];
  const { confirmed } = filterConfirmedBars(rawBars);
  const regimes = classifyRegimes(confirmed, 200);
  const baselines = computeMarketBaselines(confirmed, regimes);

  // 1. 前提再現照合
  const equiv = verifyFvgEquivalence(rawBars, confirmed);

  // 2. 日足 FVG 追跡 & イベント抽出（本命: 60営業日窓 / 感度: 窓なし全期間）
  const trackedDaily = trackFvgsOnBars(confirmed, { timeframe: 'daily' });
  const daily60 = buildDailyFvgEvents(confirmed, regimes, trackedDaily, { obsWindow: DEFAULT_OBS_WINDOW });
  const dailyAll = buildDailyFvgEvents(confirmed, regimes, trackedDaily, { obsWindow: Infinity });

  // 3. 現行 Component 2（CE 切替）直接検証
  const comp2Records = evaluateComponent2DailyZoneCut(confirmed, regimes);

  // 4. 先読み防止テスト（2021-12-30 切断比較）
  const noLookahead = verifyNoLookahead(confirmed, daily60, comp2Records);

  // 5. 同日重複排除版（60営業日窓）
  const daily60Dedup = { E1: [], C25: [], E2: [], C75: [], E3: [] };
  for (const ek of EVENT_KEYS) {
    daily60Dedup[ek] = deduplicateEventsByDay(daily60.byEvent[ek]);
  }

  // 6. 非同日全埋め（当日全埋めしていない E1/C25/E2/C75）と、E1 別日進行 E2
  const daily60NotFullSameDay = { E1: [], C25: [], E2: [], C75: [], E3: [] };
  const daily60LaterDayOnly = { E1: [], C25: [], E2: [], C75: [], E3: [] };
  for (const ek of EVENT_KEYS) {
    daily60NotFullSameDay[ek] = daily60.byEvent[ek].filter(e => !e.fullFilledSameDay);
    daily60LaterDayOnly[ek] = daily60.byEvent[ek].filter(e => !e.sameDayAsE1);
  }

  // 7. 週足・月足 FVG（日足ベース先読みなし、窓なし全期間 & 60営業日窓）
  const weeklyAll = buildHtfFvgDailyEvents(rawBars, confirmed, regimes, 'weekly', { obsWindow: Infinity });
  const weekly60 = buildHtfFvgDailyEvents(rawBars, confirmed, regimes, 'weekly', { obsWindow: DEFAULT_OBS_WINDOW });
  const monthlyAll = buildHtfFvgDailyEvents(rawBars, confirmed, regimes, 'monthly', { obsWindow: Infinity });

  // 8. 現行 HTF 補正（週足・月足 FVG の CE 切替）営業日ベース直接検証
  const weeklyZoneCut = evaluateHtfZoneCut(rawBars, confirmed, regimes, 'weekly');
  const monthlyZoneCut = evaluateHtfZoneCut(rawBars, confirmed, regimes, 'monthly');

  return {
    equiv,
    noLookahead,
    baselines,
    daily60,
    dailyAll,
    daily60Dedup,
    daily60NotFullSameDay,
    daily60LaterDayOnly,
    comp2Records,
    weeklyAll,
    weekly60,
    monthlyAll,
    weeklyZoneCut,
    monthlyZoneCut
  };
}

if (process.argv[1] === __filename) {
  const res = runA5Analysis();
  console.log('=== 1. 前提再現照合 ===');
  console.log(JSON.stringify(res.equiv, null, 2));
  console.log('\n=== 2. 先読み防止テスト ===');
  console.log(JSON.stringify(res.noLookahead, null, 2));
  console.log('\n=== 3. 日足 FVG 観察窓 60日 打ち切り統計 ===');
  console.log(JSON.stringify(res.daily60.fvgCensorStats, null, 2));
  console.log('\n=== 3b. 日足 FVG 60日窓 到達中央日数・平均日数・同日E1率 ===');
  for (const ek of EVENT_KEYS) {
    const s = summarizeEvents(res.daily60.byEvent[ek], res.baselines.all);
    const rateComp = (res.daily60.fvgCensorStats.reachedCompleteWindow[ek] / res.daily60.fvgCensorStats.completeWindowFvgs) * 100;
    console.log(
      `${ek}: 到達=${s.totalEvents}, 完全60日窓到達率=${fmtPct(rateComp)}, ` +
      `到達中央日=${s.medDays}日 (平均${s.avgDays?.toFixed(1)}日), 同日E1率=${fmtPct(s.sameDayAsE1Rate)}, 同日全埋率=${fmtPct(s.fullFillSameDayRate)}`
    );
  }
  console.log('\n=== 4. 日足 FVG 窓なし全期間 打ち切り統計 ===');
  console.log(JSON.stringify(res.dailyAll.fvgCensorStats, null, 2));

  // 窓なし検証期 E2 の上位外れ値確認（平均と中央値の乖離要因）
  const valAllE2 = res.dailyAll.byEvent.E2
    .filter(e => e.period === 'validate' && Number.isFinite(e.revReturns[5]))
    .slice()
    .sort((a, b) => b.revReturns[5] - a.revReturns[5]);
  console.log('\n=== 4b. 窓なし全期間 検証期 E2 の5日リターン上位5件（外れ値確認） ===');
  for (const ev of valAllE2.slice(0, 5)) {
    console.log(`  eventDate=${ev.eventDate}, confirmDate=${ev.confirmDate}, days=${ev.daysFromConfirm}, dir=${ev.dir}, ret5=${fmtRet(ev.revReturns[5])}`);
  }
  const deadBranchCount = res.comp2Records.filter(r => r.comp2Band === 'full_below' || r.comp2Band === 'full_above').length;
  console.log(`Component 2 full_below/full_above 発火件数（確定足）: ${deadBranchCount}`);

  // 本命集計: 日足 FVG (60日窓) 合算 / Bull / Bear × 探索期 / 検証期
  for (const period of ['explore', 'validate']) {
    printEventTable('日足 FVG（本命・60営業日窓）', res.daily60.byEvent, period, 'all', res.baselines[period]);
    printEventTable('日足 Bullish FVG（本命・60営業日窓）', res.daily60.byEvent, period, 'bull', res.baselines[period]);
    printEventTable('日足 Bearish FVG（本命・60営業日窓）', res.daily60.byEvent, period, 'bear', res.baselines[period]);
  }

  // 感度 1: 窓なし全期間版
  for (const period of ['explore', 'validate']) {
    printEventTable('感度: 日足 FVG（窓なし全期間）', res.dailyAll.byEvent, period, 'all', res.baselines[period]);
  }

  // 感度 2: 同日重複排除版（60日窓）
  for (const period of ['explore', 'validate']) {
    printEventTable('感度: 日足 FVG（60日窓・同日重複排除）', res.daily60Dedup, period, 'all', res.baselines[period]);
  }

  // 構造分解 1: 当日全埋めを除外した E1/C25/E2/C75（60日窓）
  for (const period of ['explore', 'validate']) {
    printEventTable('分解: 当日全埋め除外（未全埋め維持で引けたイベント）', res.daily60NotFullSameDay, period, 'all', res.baselines[period]);
    printEventTable('分解: E1 と別日に到達した段階進行イベント', res.daily60LaterDayOnly, period, 'all', res.baselines[period]);
  }

  // 構造分解 2: 初回タッチ (E1) の当日最大到達深さ帯域別（互いに排他）
  for (const period of ['explore', 'validate']) {
    const e1List = res.daily60.byEvent.E1.filter(e => e.period === period);
    const depthSummary = buildTouchDepthBandSummary(e1List, res.baselines[period]);
    console.log(`\n### 分解: 初回タッチ(E1) 当日最大到達深さ帯域別（排他） [${period}]`);
    console.log('| 到達深さ帯域 | n(5d) | 1日 一致率(平均/中央) | 3日 一致率(平均/中央) | 5日 一致率(平均/中央) | 5日 同RegBase | Bull 5日(n) | Bear 5日(n) |');
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const [k, v] of Object.entries(depthSummary)) {
      const a = v.all, h1 = a.horizons[1], h3 = a.horizons[3], h5 = a.horizons[5], rb5 = a.regimeBase[5];
      const b5 = v.bull.horizons[5], r5 = v.bear.horizons[5];
      console.log(
        `| ${v.label} | ${h5.n}${h5.lowN ? '*' : ''} | ` +
        `${fmtPct(h1.hitRate)} (${fmtRet(h1.mean)}/${fmtRet(h1.median)}) | ` +
        `${fmtPct(h3.hitRate)} (${fmtRet(h3.mean)}/${fmtRet(h3.median)}) | ` +
        `${fmtPct(h5.hitRate)} (${fmtRet(h5.mean)}/${fmtRet(h5.median)}) | ` +
        `${fmtPct(rb5.hitRate)} (${fmtRet(rb5.mean)}) | ` +
        `${fmtPct(b5.hitRate)}/${fmtRet(b5.mean)} (${b5.n}${b5.lowN ? '*' : ''}) | ` +
        `${fmtPct(r5.hitRate)}/${fmtRet(r5.mean)} (${r5.n}${r5.lowN ? '*' : ''}) |`
      );
    }
  }

  // 構造分解 3: レジーム別（uptrend / downtrend）の E1 / C25 / E2 / C75 / E3（60日窓）
  for (const period of ['explore', 'validate']) {
    for (const rk of ['uptrend', 'downtrend']) {
      console.log(`\n### レジーム別 日足 FVG (60日窓) [${period} / ${rk}]`);
      console.log('| イベント | 合算 n(5d) | 合算 5日(平均/中央) | 同Reg Base | Bull 5日(平均/中央, n) | Bear 5日(平均/中央, n) |');
      console.log('|---|---:|---:|---:|---:|---:|');
      for (const ek of EVENT_KEYS) {
        const sub = res.daily60.byEvent[ek].filter(e => e.period === period && e.regime === rk);
        const sAll = summarizeEvents(sub, res.baselines[period]);
        const sBull = summarizeEvents(sub.filter(e => e.dir === 'bull'), res.baselines[period]);
        const sBear = summarizeEvents(sub.filter(e => e.dir === 'bear'), res.baselines[period]);
        const a5 = sAll.horizons[5], rb5 = sAll.regimeBase[5];
        const b5 = sBull.horizons[5], r5 = sBear.horizons[5];
        console.log(
          `| ${EVENT_LABELS[ek]} | ${a5.n}${a5.lowN ? '*' : ''} | ` +
          `${fmtPct(a5.hitRate)} (${fmtRet(a5.mean)}/${fmtRet(a5.median)}) | ` +
          `${fmtPct(rb5.hitRate)} (${fmtRet(rb5.mean)}) | ` +
          `${fmtPct(b5.hitRate)} (${fmtRet(b5.mean)}/${fmtRet(b5.median)}, ${b5.n}${b5.lowN ? '*' : ''}) | ` +
          `${fmtPct(r5.hitRate)} (${fmtRet(r5.mean)}/${fmtRet(r5.median)}, ${r5.n}${r5.lowN ? '*' : ''}) |`
        );
      }
    }
  }

  // 構造分解 4: 現行スコア Component 2（CE 切替）営業日ベース直接点検
  console.log('\n=== 5. 現行スコア Component 2（CE を境にした吸引 vs 反発切替）直接検証 ===');
  for (const period of ['explore', 'validate']) {
    const pRecs = res.comp2Records.filter(r => r.period === period);
    const groups = [
      { key: 'magnet_all', label: '吸引帯 全体（現行 -8/+8：CE手前＋1.5%マージン）', fn: r => r.comp2Band === 'magnet_inside' || r.comp2Band === 'magnet_margin' },
      { key: 'magnet_margin', label: '  うち ゾーン外マージン（1.5%手前）', fn: r => r.comp2Band === 'magnet_margin' },
      { key: 'magnet_inside', label: '  うち 純ゾーン浅側（0〜50%：CE手前）', fn: r => r.comp2Band === 'magnet_inside' },
      { key: 'react_ce', label: '反発/反落帯（現行 +12/-12：50〜100% CE超）', fn: r => r.comp2Band === 'react_ce' },
      { key: 'q0_25', label: '純ゾーン4分割: 0〜25%', fn: r => r.pureQuarter === 'q0_25' },
      { key: 'q25_50', label: '純ゾーン4分割: 25〜50%', fn: r => r.pureQuarter === 'q25_50' },
      { key: 'q50_75', label: '純ゾーン4分割: 50〜75%', fn: r => r.pureQuarter === 'q50_75' },
      { key: 'q75_100', label: '純ゾーン4分割: 75〜100%', fn: r => r.pureQuarter === 'q75_100' }
    ];
    console.log(`\n### Component 2 ゾーン帯域別（FVG反転方向リターン） [${period}]`);
    console.log('| 帯域 | n(5d) | 1日 反転(平均/中央) | 3日 反転(平均/中央) | 5日 反転(平均/中央) | 5日 同RegBase | Bull 5日(平均, n) | Bear 5日(平均, n) |');
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const g of groups) {
      const sub = pRecs.filter(g.fn);
      const s = summarizeEvents(sub, res.baselines[period]);
      const sb = summarizeEvents(sub.filter(r => r.dir === 'bull'), res.baselines[period]);
      const sr = summarizeEvents(sub.filter(r => r.dir === 'bear'), res.baselines[period]);
      const h1 = s.horizons[1], h3 = s.horizons[3], h5 = s.horizons[5], rb5 = s.regimeBase[5];
      const b5 = sb.horizons[5], r5 = sr.horizons[5];
      console.log(
        `| ${g.label} | ${h5.n}${h5.lowN ? '*' : ''} | ` +
        `${fmtPct(h1.hitRate)} (${fmtRet(h1.mean)}/${fmtRet(h1.median)}) | ` +
        `${fmtPct(h3.hitRate)} (${fmtRet(h3.mean)}/${fmtRet(h3.median)}) | ` +
        `${fmtPct(h5.hitRate)} (${fmtRet(h5.mean)}/${fmtRet(h5.median)}) | ` +
        `${fmtPct(rb5.hitRate)} (${fmtRet(rb5.mean)}) | ` +
        `${fmtPct(b5.hitRate)} (${fmtRet(b5.mean)}, ${b5.n}${b5.lowN ? '*' : ''}) | ` +
        `${fmtPct(r5.hitRate)} (${fmtRet(r5.mean)}, ${r5.n}${r5.lowN ? '*' : ''}) |`
      );
    }
  }

  // 8. 週足・月足 FVG 参考集計
  console.log('\n=== 6. 上位足（週足・月足）FVG 参考集計 ===');
  console.log(`週足有効FVG数: ${res.weeklyAll.totalValidFvgs} / 月足有効FVG数: ${res.monthlyAll.totalValidFvgs}`);
  for (const period of ['explore', 'validate', 'all']) {
    printEventTable('参考: 週足 FVG（日足到達・窓なし全期間）', res.weeklyAll.byEvent, period, 'all', res.baselines[period]);
    if (period !== 'all') {
      printEventTable('参考: 週足 Bullish FVG（窓なし全期間）', res.weeklyAll.byEvent, period, 'bull', res.baselines[period]);
      printEventTable('参考: 週足 Bearish FVG（窓なし全期間）', res.weeklyAll.byEvent, period, 'bear', res.baselines[period]);
    }
  }
  for (const period of ['explore', 'validate']) {
    printEventTable('参考: 週足 FVG（日足到達・60営業日窓）', res.weekly60.byEvent, period, 'all', res.baselines[period]);
  }
  printEventTable('参考: 月足 FVG（日足到達・全期間合算）', res.monthlyAll.byEvent, 'all', 'all', res.baselines.all);

  console.log('\n=== 7. 現行 HTF 補正（週足・月足 FVG ゾーン内 CE 切替）直接検証 ===');
  for (const [label, recs] of [['週足 FVG ゾーン内', res.weeklyZoneCut], ['月足 FVG ゾーン内', res.monthlyZoneCut]]) {
    for (const period of ['explore', 'validate']) {
      const pRecs = recs.filter(r => r.period === period);
      console.log(`\n### ${label} [${period}]`);
      console.log('| 帯域 | n(5d) | 1日 反転(平均/中央) | 3日 反転(平均/中央) | 5日 反転(平均/中央) | 5日 同RegBase |');
      console.log('|---|---:|---:|---:|---:|---:|');
      for (const [bKey, bLabel] of [['magnet_inside', 'CE手前（吸引 -1/-2・+1/+2）'], ['react_ce', 'CE超（反発/反落 +3/+4・-3/-4）']]) {
        const sub = pRecs.filter(r => r.band === bKey);
        const s = summarizeEvents(sub, res.baselines[period]);
        const h1 = s.horizons[1], h3 = s.horizons[3], h5 = s.horizons[5], rb5 = s.regimeBase[5];
        console.log(
          `| ${bLabel} | ${h5.n}${h5.lowN ? '*' : ''} | ` +
          `${fmtPct(h1.hitRate)} (${fmtRet(h1.mean)}/${fmtRet(h1.median)}) | ` +
          `${fmtPct(h3.hitRate)} (${fmtRet(h3.mean)}/${fmtRet(h3.median)}) | ` +
          `${fmtPct(h5.hitRate)} (${fmtRet(h5.mean)}/${fmtRet(h5.median)}) | ` +
          `${fmtPct(rb5.hitRate)} (${fmtRet(rb5.mean)}) |`
        );
      }
    }
  }
}
