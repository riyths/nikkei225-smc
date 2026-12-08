import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectFvgs,
  evaluateConfluenceStrict,
  filterConfirmedBars,
  getCalendarWeekStart
} from '../js/smc_engine.js';
import {
  BACKTEST_HORIZONS,
  REGIME_KEYS,
  REGIME_LABELS,
  classifyRegimes,
  evaluateForwardOutcomes,
  runBacktest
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
export const BW2_FRESH_MAX_DAYS = 10; // 事前固定（感度分析なし）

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

// ---------------------------------------------------------------------------
// 補助関数（js/smc_engine.js のインクリメンタル厳密判定と等価）
// ---------------------------------------------------------------------------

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

export function computeExcursion5d(bars, signalIdx, direction) {
  const n = bars.length;
  const horizon = 5;
  if (signalIdx + horizon >= n) return null;
  const entryClose = bars[signalIdx].c;
  const isBear = direction === 'Bearish';
  let mfePct = 0;
  let maePct = 0;
  for (let d = 1; d <= horizon; d++) {
    const b = bars[signalIdx + d];
    const favIntra = isBear
      ? ((entryClose - b.l) / entryClose) * 100
      : ((b.h - entryClose) / entryClose) * 100;
    const advIntra = isBear
      ? ((b.h - entryClose) / entryClose) * 100
      : ((entryClose - b.l) / entryClose) * 100;
    if (favIntra > mfePct) mfePct = favIntra;
    if (advIntra > maePct) maePct = advIntra;
  }
  return { mfePct, maePct };
}

// ---------------------------------------------------------------------------
// B-W2 / V3 厳密判定スキャナ（分析専用・先読みなし）
// ---------------------------------------------------------------------------

/**
 * 候補 B-W2（非対称定義）および現行 V3 のインクリメンタル厳密スキャナ。
 *
 * mode:
 * - 'V3'  : Bullish / Bearish とも原則2は有効 IR タッチのみ（現行本番と 100% 等価）
 * - 'B-W2': Bullish 原則2 = 有効 Bullish IR タッチ OR 未埋め Bullish FVG 滞在（鮮度 t - formIdx <= 10、formIdx = f.idx + 1）
 *           Bearish 原則2 = 現行 V3 のまま有効 Bearish IR タッチのみ
 */
export function scanConfluenceBW2(confirmedBars, options = {}) {
  const {
    mode = 'B-W2',
    bullFvgMaxAgeDays = BW2_FRESH_MAX_DAYS,
    regimes: precomputedRegimes = null
  } = options;

  if (mode !== 'V3' && mode !== 'B-W2') {
    throw new Error(`Unsupported mode: ${mode}`);
  }

  const bars = Array.isArray(confirmedBars) ? confirmedBars : [];
  const total = bars.length;
  const regimes = precomputedRegimes || classifyRegimes(bars);
  const signals = [];
  if (total < 3) return signals;

  const weekStarts = new Array(total);
  const lastBslSweptAt = new Array(total).fill(null);
  const lastSslSweptAt = new Array(total).fill(null);

  let unsweptBsls = [];
  let unsweptSsls = [];
  let activeBearIrs = [];
  let activeBullIrs = [];
  let activeBullFvgs = [];

  for (let t = 0; t < total; t++) {
    const bt = bars[t];
    weekStarts[t] = getCalendarWeekStart(bt.date);

    // 1) 未スイープ Swing 更新
    if (unsweptBsls.length > 0) {
      const nextBsls = [];
      let sweptLast = null;
      for (let i = 0; i < unsweptBsls.length; i++) {
        const s = unsweptBsls[i];
        if (bt.h > s.price) sweptLast = s;
        else nextBsls.push(s);
      }
      unsweptBsls = nextBsls;
      if (sweptLast) lastBslSweptAt[t] = sweptLast;
    }
    if (unsweptSsls.length > 0) {
      const nextSsls = [];
      let sweptLast = null;
      for (let i = 0; i < unsweptSsls.length; i++) {
        const s = unsweptSsls[i];
        if (bt.l < s.price) sweptLast = s;
        else nextSsls.push(s);
      }
      unsweptSsls = nextSsls;
      if (sweptLast) lastSslSweptAt[t] = sweptLast;
    }

    // 2) 有効 IR 突破チェック（終値突破で永久無効）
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

    // 3) 未全埋め Bullish FVG 更新（B-W2 の Bullish 側のみ使用）
    if (mode === 'B-W2' && activeBullFvgs.length > 0) {
      const nextBullFvgs = [];
      for (let i = 0; i < activeBullFvgs.length; i++) {
        const f = activeBullFvgs[i];
        if (bt.l < f.minTouch) f.minTouch = bt.l;
        const fillPct = clamp(((f.top - f.minTouch) / (f.top - f.bottom)) * 100, 0, 100);
        if (fillPct < 99.5) nextBullFvgs.push(f);
      }
      activeBullFvgs = nextBullFvgs;
    }

    if (t < 2) continue;

    // 4) 新規 3本足 Swing / IR / Bullish FVG 追加
    const bPrev2 = bars[t - 2];
    const bPrev1 = bars[t - 1];

    if (bPrev1.h > bPrev2.h && bPrev1.h > bt.h) {
      unsweptBsls.push({ idx: t - 1, date: bPrev1.date, price: bPrev1.h });
    }
    if (bPrev1.l < bPrev2.l && bPrev1.l < bt.l) {
      unsweptSsls.push({ idx: t - 1, date: bPrev1.date, price: bPrev1.l });
    }

    if (mode === 'B-W2' && bPrev2.h < bt.l) {
      const bottom = bPrev2.h;
      const top = bt.l;
      // 3本パターン: bar1 = t-2, bar2(中央) = t-1 (= idx), bar3(形成日) = t (= idx + 1 = formIdx)
      activeBullFvgs.push({
        idx: t - 1,
        formIdx: t,
        date: bPrev1.date,
        formDate: bt.date,
        bottom,
        top,
        ce: (top + bottom) / 2,
        minTouch: top
      });
    }

    if (bPrev1.c > bPrev2.h) {
      const line = bPrev2.h;
      if (bt.l <= line * 1.001 && bt.c > line) {
        activeBullIrs.push({ idx: t - 1, testIdx: t, date: bPrev1.date, price: line });
      }
    }
    if (bPrev1.c < bPrev2.l) {
      const line = bPrev2.l;
      if (bt.h >= line * 0.999 && bt.c < line) {
        activeBearIrs.push({ idx: t - 1, testIdx: t, date: bPrev1.date, price: line });
      }
    }

    // 5) 原則3（前月レンジ P/D）— 現行定義どおり
    const pm = getPrevCalendarMonthUpTo(bars, t);
    if (!pm || !(pm.hi > pm.lo)) continue;

    const confirmedClose = bt.c;
    const pmPct = ((confirmedClose - pm.lo) / (pm.hi - pm.lo)) * 100;
    const bearPdOk = pmPct >= 50;
    const bullPdOk = pmPct <= 50;
    if (!bearPdOk && !bullPdOk) continue;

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

    // 原則1（直近3営業日以内・維持条件つき）— 現行定義どおり
    let bearLiqMatch = null;
    let bullLiqMatch = null;
    for (let k = n - 1; k >= winStart; k--) {
      const bk = bars[k];
      const pw = getPrevCalendarWeekAtCached(bars, weekStarts, k);
      const pdHigh = bars[k - 1].h;
      const pdLow = bars[k - 1].l;

      if (bearPdOk && !bearLiqMatch) {
        const bslSwing = lastBslSweptAt[k];
        if (pw && bk.h > pw.hi && bearRejectionIntact(k, pw.hi)) {
          bearLiqMatch = { kind: 'pwHigh', level: pw.hi, sweepDate: bk.date };
        } else if (bslSwing && bk.h > bslSwing.price && bearRejectionIntact(k, bslSwing.price)) {
          bearLiqMatch = { kind: 'BSL', level: bslSwing.price, sweepDate: bk.date };
        } else if (bk.h > pdHigh && bearRejectionIntact(k, pdHigh)) {
          bearLiqMatch = { kind: 'pdHigh', level: pdHigh, sweepDate: bk.date };
        }
      }

      if (bullPdOk && !bullLiqMatch) {
        const sslSwing = lastSslSweptAt[k];
        if (pw && bk.l < pw.lo && bullBounceIntact(k, pw.lo)) {
          bullLiqMatch = { kind: 'pwLow', level: pw.lo, sweepDate: bk.date };
        } else if (sslSwing && bk.l < sslSwing.price && bullBounceIntact(k, sslSwing.price)) {
          bullLiqMatch = { kind: 'SSL', level: sslSwing.price, sweepDate: bk.date };
        } else if (bk.l < pdLow && bullBounceIntact(k, pdLow)) {
          bullLiqMatch = { kind: 'pdLow', level: pdLow, sweepDate: bk.date };
        }
      }

      if ((!bearPdOk || bearLiqMatch) && (!bullPdOk || bullLiqMatch)) break;
    }

    // 原則2（Bearish: V3 も B-W2 も IR タッチのみ）
    let bearIrMatch = null;
    if (bearPdOk && bearLiqMatch) {
      for (let i = activeBearIrs.length - 1; i >= 0; i--) {
        const r = activeBearIrs[i];
        const startCheck = Math.max(r.testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].h >= r.price * 0.999 && bars[k].c < r.price) {
            bearIrMatch = { kind: 'Bearish IR', level: r.price, formDate: r.date, touchDate: bars[k].date };
            break;
          }
        }
        if (bearIrMatch) break;
      }
    }

    // 原則2（Bullish: V3 = IRのみ / B-W2 = IR OR 鮮度10日以内未埋めBullish FVG滞在）
    let bullIrMatch = null;
    let bullFvgMatch = null;
    if (bullPdOk && bullLiqMatch) {
      for (let i = activeBullIrs.length - 1; i >= 0; i--) {
        const r = activeBullIrs[i];
        const startCheck = Math.max(r.testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].l <= r.price * 1.001 && bars[k].c > r.price) {
            bullIrMatch = { kind: 'Bullish IR', level: r.price, formDate: r.date, touchDate: bars[k].date };
            break;
          }
        }
        if (bullIrMatch) break;
      }

      if (mode === 'B-W2') {
        for (let i = activeBullFvgs.length - 1; i >= 0; i--) {
          const f = activeBullFvgs[i];
          // 鮮度条件: 形成日 formIdx = f.idx + 1 から判定日 t まで <= 10営業日
          if ((t - f.formIdx) > bullFvgMaxAgeDays) continue;
          const startCheck = Math.max(f.idx + 2, p2WinStart);
          for (let k = n - 1; k >= startCheck; k--) {
            if (bars[k].l <= f.top && bars[k].h >= f.bottom) {
              bullFvgMatch = {
                kind: 'Bullish FVG',
                level: f.ce,
                zone: { bottom: f.bottom, top: f.top },
                formIdx: f.formIdx,
                formDate: f.formDate,
                ageDays: t - f.formIdx,
                touchDate: bars[k].date
              };
              break;
            }
          }
          if (bullFvgMatch) break;
        }
      }
    }

    const bullP2 = mode === 'B-W2' ? (bullIrMatch || bullFvgMatch) : bullIrMatch;
    const bearP2 = bearIrMatch;

    const pushSignal = (direction, liqMatch, irMatch, fvgMatch, p2Match) => {
      const forward = evaluateForwardOutcomes(bars, t, direction, BACKTEST_HORIZONS);
      const excursion = computeExcursion5d(bars, t, direction);
      const regInfo = regimes[t];
      const p2Type = irMatch && fvgMatch ? 'both' : (irMatch ? 'ir_only' : 'fvg_only');
      signals.push({
        index: t,
        date: bt.date,
        period: classifyPeriod(bt.date),
        direction,
        close: bt.c,
        regime: regInfo.regime,
        regimeLabel: regInfo.label,
        pmPct,
        liqKind: liqMatch.kind,
        p2PrimaryKind: p2Match.kind,
        p2Type,
        hasIr: Boolean(irMatch),
        hasFvg: Boolean(fvgMatch),
        fvgAgeDays: fvgMatch ? fvgMatch.ageDays : null,
        fvgFormDate: fvgMatch ? fvgMatch.formDate : null,
        outcomes: forward.outcomes,
        excursion5d: excursion
      });
    };

    if (bullPdOk && bullLiqMatch && bullP2) {
      pushSignal('Bullish', bullLiqMatch, bullIrMatch, bullFvgMatch, bullP2);
    }
    if (bearPdOk && bearLiqMatch && bearP2) {
      pushSignal('Bearish', bearLiqMatch, bearIrMatch, null, bearP2);
    }
  }

  return signals;
}

/**
 * 任意の単一時点スライス confirmed.slice(0, t + 1) に対する純粋な点時点 B-W2 判定。
 * インクリメンタルスキャナとの厳密等価性（および先読みゼロ）のクロスチェックに使用する。
 */
export function evaluateBW2PointInTime(sliceBars, bullFvgMaxAgeDays = BW2_FRESH_MAX_DAYS) {
  const n = sliceBars.length;
  if (n < 3) return { bullOk: false, bearOk: false, bullFvgFreshOk: false };
  const t = n - 1;
  const strictV3 = evaluateConfluenceStrict(sliceBars);
  const bearOk = Boolean(strictV3.bearish.ok);
  const bullPdOk = Boolean(strictV3.bullish.principles.pd.ok);
  const bullLiqOk = Boolean(strictV3.bullish.principles.liquidity.ok);
  const bullIrOk = Boolean(strictV3.bullish.principles.fvgIr.ok);

  let bullFvgFreshOk = false;
  if (bullPdOk && bullLiqOk) {
    const fvgs = detectFvgs(sliceBars, sliceBars[t].c, { timeframe: 'daily' });
    const p2WinStart = Math.max(0, n - 3);
    for (let i = fvgs.length - 1; i >= 0; i--) {
      const f = fvgs[i];
      if (f.type !== 'Bullish FVG' || f.status === '全埋め') continue;
      const formIdx = f.idx + 1;
      if ((t - formIdx) > bullFvgMaxAgeDays) continue;
      const startCheck = Math.max(f.idx + 2, p2WinStart);
      for (let k = n - 1; k >= startCheck; k--) {
        if (sliceBars[k].l <= f.top && sliceBars[k].h >= f.bottom) {
          bullFvgFreshOk = true;
          break;
        }
      }
      if (bullFvgFreshOk) break;
    }
  }

  const bullOk = bullPdOk && bullLiqOk && (bullIrOk || bullFvgFreshOk);
  return { bullOk, bearOk, bullIrOk, bullFvgFreshOk };
}

// ---------------------------------------------------------------------------
// ベースライン & 集計ヘルパー（A2–A5 検証と完全同一定義）
// ---------------------------------------------------------------------------

/**
 * 期間別・レジーム別・方向別の市場ベースライン（1/3/5日 一致率・平均・中央値）
 * A2〜A5 分析（a2_analysis.mjs / a5_analysis.mjs）の computeMarketBaselines と完全同一。
 */
export function computeMarketBaselines(confirmed, regimes, horizons = BACKTEST_HORIZONS) {
  const n = confirmed.length;
  const periods = ['all', 'explore', 'validate'];
  const regimeKeys = ['all', ...REGIME_KEYS];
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
 * シグナル集合の集計（1/3/5日 一致率・平均・中央値、MFE/MAE、無条件・同レジーム加重ベースライン対比）
 */
export function summarizeSignalsWithBaselines(signals, periodBaselines, directionKey, horizons = BACKTEST_HORIZONS) {
  const count = signals.length;
  const regimeCounts = { uptrend: 0, downtrend: 0, unclassified: 0 };
  for (const s of signals) {
    const rk = REGIME_KEYS.includes(s.regime) ? s.regime : 'unclassified';
    regimeCounts[rk]++;
  }

  const hStats = {};
  const uncondBase = {};
  const regimeBase = {};

  for (const h of horizons) {
    const vals = [];
    let hits = 0;
    let sumUcHit = 0, sumUcMean = 0, sumUcMed = 0, cntUc = 0;
    let sumRgHit = 0, sumRgMean = 0, sumRgMed = 0, cntRg = 0;

    for (const s of signals) {
      const o = s.outcomes?.[h];
      if (!o || !Number.isFinite(o.returnPct)) continue;
      vals.push(o.returnPct);
      if (o.isHit) hits++;

      const dir = directionKey || (s.direction === 'Bullish' ? 'bull' : 'bear');
      const ub = periodBaselines?.all?.[dir]?.[h];
      if (ub && Number.isFinite(ub.hitRate)) {
        sumUcHit += ub.hitRate;
        sumUcMean += ub.mean;
        sumUcMed += ub.median;
        cntUc++;
      }
      const rb = periodBaselines?.[s.regime]?.[dir]?.[h];
      if (rb && Number.isFinite(rb.hitRate)) {
        sumRgHit += rb.hitRate;
        sumRgMean += rb.mean;
        sumRgMed += rb.median;
        cntRg++;
      }
    }

    const n = vals.length;
    const hitRate = n > 0 ? (hits / n) * 100 : null;
    const avg = mean(vals);
    const med = median(vals);
    const uc = cntUc > 0
      ? { hitRate: sumUcHit / cntUc, mean: sumUcMean / cntUc, median: sumUcMed / cntUc, n: cntUc }
      : { hitRate: null, mean: null, median: null, n: 0 };
    const rg = cntRg > 0
      ? { hitRate: sumRgHit / cntRg, mean: sumRgMean / cntRg, median: sumRgMed / cntRg, n: cntRg }
      : { hitRate: null, mean: null, median: null, n: 0 };

    hStats[h] = {
      n,
      hits,
      hitRate,
      mean: avg,
      median: med,
      lowN: n < MIN_SAMPLE_N,
      vsUcHit: hitRate !== null && uc.hitRate !== null ? hitRate - uc.hitRate : null,
      vsUcMean: avg !== null && uc.mean !== null ? avg - uc.mean : null,
      vsUcMed: med !== null && uc.median !== null ? med - uc.median : null,
      vsRgHit: hitRate !== null && rg.hitRate !== null ? hitRate - rg.hitRate : null,
      vsRgMean: avg !== null && rg.mean !== null ? avg - rg.mean : null,
      vsRgMed: med !== null && rg.median !== null ? med - rg.median : null
    };
    uncondBase[h] = uc;
    regimeBase[h] = rg;
  }

  const excs = signals.map(s => s.excursion5d).filter(Boolean);
  const avgMfe = excs.length > 0 ? mean(excs.map(e => e.mfePct)) : null;
  const avgMae = excs.length > 0 ? mean(excs.map(e => e.maePct)) : null;

  return {
    count,
    lowN: count < MIN_SAMPLE_N,
    regimeCounts,
    horizons: hStats,
    uncondBase,
    regimeBase,
    avgMfe,
    avgMae
  };
}

// ---------------------------------------------------------------------------
// フォーマットヘルパー
// ---------------------------------------------------------------------------

function fmtPct(v, d = 1) {
  if (!Number.isFinite(v)) return '—';
  return `${v.toFixed(d)}%`;
}

function fmtSignedPct(v, d = 2) {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
}

function fmtDelta(v, d = 1, unit = 'pt') {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}${unit}`;
}

function nTag(n) {
  return n < MIN_SAMPLE_N ? `${n} (参考値)` : `${n}`;
}

// ---------------------------------------------------------------------------
// メイン検証パイプライン
// ---------------------------------------------------------------------------

export function runBW2Verification() {
  const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const { confirmed, hasProvisional } = filterConfirmedBars(raw.data);
  const regimes = classifyRegimes(confirmed, 200);
  const baselines = computeMarketBaselines(confirmed, regimes, BACKTEST_HORIZONS);

  // -------------------------------------------------------------------------
  // 1. 前提再現（本番 runBacktest）
  // -------------------------------------------------------------------------
  const prod = runBacktest(raw.data);
  const prodBull5 = prod.summary.bullish.horizons[5];
  const prodBear5 = prod.summary.bearish.horizons[5];
  const prodDownBull = prod.regimeSummary.downtrend.bullish;
  const prodBull5Med = median(
    prod.signals.filter(s => s.direction === 'Bullish').map(s => s.outcomes[5]?.returnPct).filter(Number.isFinite)
  );
  const prodBear5Med = median(
    prod.signals.filter(s => s.direction === 'Bearish').map(s => s.outcomes[5]?.returnPct).filter(Number.isFinite)
  );

  const prereqChecks = {
    confirmedCount: prod.meta.confirmedCount === 2440,
    dateRange: prod.meta.startDate === '2016-12-08' && prod.meta.endDate === '2026-12-07',
    totalSignals: prod.summary.all.totalSignals === 176,
    bullCount: prod.summary.bullish.totalSignals === 56,
    bearCount: prod.summary.bearish.totalSignals === 120,
    bull5Hit: Math.abs(prodBull5.hitRatePct - 64.2857) < 0.05,
    bull5Avg: Math.abs(prodBull5.avgReturnPct - 0.54) < 0.01,
    bear5Hit: Math.abs(prodBear5.hitRatePct - 55.0) < 0.05,
    bear5Avg: Math.abs(prodBear5.avgReturnPct - 0.03) < 0.01,
    downBullCount: prodDownBull.totalSignals === 22,
    downBull5Hit: Math.abs(prodDownBull.horizons[5].hitRatePct - 77.2727) < 0.05,
    downBull5Avg: Math.abs(prodDownBull.horizons[5].avgReturnPct - 2.03) < 0.01
  };
  const prereqOk = Object.values(prereqChecks).every(Boolean);
  if (!prereqOk) {
    throw new Error(`前提再現に失敗しました: ${JSON.stringify(prereqChecks)}`);
  }

  // -------------------------------------------------------------------------
  // 2. スキャナ実行 & V3 本番一致確認 & 先読み防止・点時点等価テスト
  // -------------------------------------------------------------------------
  const v3Signals = scanConfluenceBW2(confirmed, { mode: 'V3', regimes });
  const bw2Signals = scanConfluenceBW2(confirmed, { mode: 'B-W2', regimes });

  // 2a. V3 モードと本番 runBacktest の全176件完全一致検証
  if (v3Signals.length !== prod.signals.length) {
    throw new Error(`V3 等価性エラー: 件数不一致 ${v3Signals.length} vs ${prod.signals.length}`);
  }
  for (let i = 0; i < v3Signals.length; i++) {
    const a = v3Signals[i];
    const b = prod.signals[i];
    if (
      a.index !== b.index ||
      a.date !== b.date ||
      a.direction !== b.direction ||
      a.regime !== b.regime ||
      a.liqKind !== b.principles.liquidity.kind ||
      a.p2PrimaryKind !== b.principles.fvgIr.kind
    ) {
      throw new Error(`V3 等価性エラー at #${i}: ${JSON.stringify(a)} vs ${b.date}/${b.direction}`);
    }
  }

  // 2b. 切断テスト（先読みなし検証）— 探索期末 2021-12-31 を含む複数カットポイント
  const cutDates = ['2018-12-28', '2020-06-30', EXPLORE_END, '2024-06-28'];
  const truncationChecks = [];
  for (const cutDate of cutDates) {
    const cutIdx = confirmed.findIndex(b => b.date > cutDate);
    const truncated = confirmed.slice(0, cutIdx);
    for (const mode of ['V3', 'B-W2']) {
      const fullSub = (mode === 'V3' ? v3Signals : bw2Signals).filter(s => s.index < cutIdx);
      const truncSig = scanConfluenceBW2(truncated, { mode });
      if (fullSub.length !== truncSig.length) {
        throw new Error(`先読み検出 (${mode} @ ${cutDate}): 件数不一致 ${fullSub.length} vs ${truncSig.length}`);
      }
      for (let i = 0; i < fullSub.length; i++) {
        if (
          fullSub[i].index !== truncSig[i].index ||
          fullSub[i].date !== truncSig[i].date ||
          fullSub[i].direction !== truncSig[i].direction ||
          fullSub[i].p2Type !== truncSig[i].p2Type ||
          fullSub[i].p2PrimaryKind !== truncSig[i].p2PrimaryKind ||
          fullSub[i].regime !== truncSig[i].regime
        ) {
          throw new Error(`先読み検出 (${mode} @ ${cutDate}) at #${i}`);
        }
      }
      truncationChecks.push({ cutDate, cutIdx, mode, matchedSignals: fullSub.length, ok: true });
    }
  }

  // 2c. 点時点 confirmed.slice(0, t+1) とのクロスチェック（全 B-W2 シグナル日 + 等間隔非シグナル日 150日）
  const bw2BullIdxSet = new Set(bw2Signals.filter(s => s.direction === 'Bullish').map(s => s.index));
  const bw2BearIdxSet = new Set(bw2Signals.filter(s => s.direction === 'Bearish').map(s => s.index));
  const checkIndices = new Set([...bw2BullIdxSet, ...bw2BearIdxSet]);
  const sampleStep = Math.max(1, Math.floor(confirmed.length / 150));
  for (let t = 0; t < confirmed.length; t += sampleStep) checkIndices.add(t);
  let pointInTimeChecked = 0;
  for (const t of checkIndices) {
    const pt = evaluateBW2PointInTime(confirmed.slice(0, t + 1));
    if (pt.bullOk !== bw2BullIdxSet.has(t) || pt.bearOk !== bw2BearIdxSet.has(t)) {
      throw new Error(
        `点時点スライス不一致 at t=${t} (${confirmed[t].date}): slice=${JSON.stringify(pt)}, inc={bull:${bw2BullIdxSet.has(t)}, bear:${bw2BearIdxSet.has(t)}}`
      );
    }
    pointInTimeChecked++;
  }

  // -------------------------------------------------------------------------
  // 3. シグナル集合の分離と全測定
  // -------------------------------------------------------------------------
  const v3Bull = v3Signals.filter(s => s.direction === 'Bullish');
  const v3Bear = v3Signals.filter(s => s.direction === 'Bearish');
  const bw2Bull = bw2Signals.filter(s => s.direction === 'Bullish');
  const bw2Bear = bw2Signals.filter(s => s.direction === 'Bearish');

  // Bearish 完全一致検証（条件4）
  const v3BearDates = v3Bear.map(s => s.date);
  const bw2BearDates = bw2Bear.map(s => s.date);
  const prodBearDates = prod.signals.filter(s => s.direction === 'Bearish').map(s => s.date);
  const bearishExactMatch =
    bw2Bear.length === 120 &&
    v3Bear.length === 120 &&
    bw2BearDates.length === prodBearDates.length &&
    bw2BearDates.every((d, i) => d === v3BearDates[i] && d === prodBearDates[i]) &&
    bw2Bear.every((s, i) => s.index === v3Bear[i].index && s.liqKind === v3Bear[i].liqKind && s.p2PrimaryKind === v3Bear[i].p2PrimaryKind);

  // 追加サブセット（B-W2 で新規成立した Bullish = V3 に存在しない = 鮮度FVGのみで原則2を満たしたもの）
  const v3BullDateSet = new Set(v3Bull.map(s => s.date));
  const addedBull = bw2Bull.filter(s => !v3BullDateSet.has(s.date));
  const bw2BullIrAlsoFvg = bw2Bull.filter(s => s.p2Type === 'both');
  const bw2BullIrOnly = bw2Bull.filter(s => s.p2Type === 'ir_only');

  // 整合確認: B-W2 Bullish は V3 Bullish の厳密上位集合であり、追加分はすべて p2Type === 'fvg_only'
  const bw2SupersetOfV3 =
    v3Bull.every(s => bw2BullIdxSet.has(s.index)) &&
    addedBull.every(s => s.p2Type === 'fvg_only') &&
    v3Bull.length + addedBull.length === bw2Bull.length;
  if (!bw2SupersetOfV3) {
    throw new Error('整合エラー: B-W2 Bullish が V3 Bullish の厳密上位集合ではありません');
  }

  const filterByPeriod = (arr, period) => (period === 'all' ? arr : arr.filter(s => s.period === period));
  const periods = ['all', 'explore', 'validate'];

  const addedSummary = {};
  const bw2BullSummary = {};
  const v3BullSummary = {};
  const v3BearSummary = {};
  const bw2BearSummary = {};

  for (const p of periods) {
    addedSummary[p] = summarizeSignalsWithBaselines(filterByPeriod(addedBull, p), baselines[p], 'bull');
    bw2BullSummary[p] = summarizeSignalsWithBaselines(filterByPeriod(bw2Bull, p), baselines[p], 'bull');
    v3BullSummary[p] = summarizeSignalsWithBaselines(filterByPeriod(v3Bull, p), baselines[p], 'bull');
    v3BearSummary[p] = summarizeSignalsWithBaselines(filterByPeriod(v3Bear, p), baselines[p], 'bear');
    bw2BearSummary[p] = summarizeSignalsWithBaselines(filterByPeriod(bw2Bear, p), baselines[p], 'bear');
  }

  // 3c. 地合い別（全セル: regime × direction × period, V3 & B-W2 & addedBull）
  const regimeMatrix = {};
  for (const p of periods) {
    regimeMatrix[p] = {};
    for (const rk of REGIME_KEYS) {
      regimeMatrix[p][rk] = {
        v3Bull: summarizeSignalsWithBaselines(filterByPeriod(v3Bull, p).filter(s => s.regime === rk), baselines[p], 'bull'),
        bw2Bull: summarizeSignalsWithBaselines(filterByPeriod(bw2Bull, p).filter(s => s.regime === rk), baselines[p], 'bull'),
        addedBull: summarizeSignalsWithBaselines(filterByPeriod(addedBull, p).filter(s => s.regime === rk), baselines[p], 'bull'),
        v3Bear: summarizeSignalsWithBaselines(filterByPeriod(v3Bear, p).filter(s => s.regime === rk), baselines[p], 'bear'),
        bw2Bear: summarizeSignalsWithBaselines(filterByPeriod(bw2Bear, p).filter(s => s.regime === rk), baselines[p], 'bear')
      };
    }
  }

  // 追加サブセットの診断情報（鮮度日数分布・外れ値上下5件・トリム平均）
  const added5dReturns = addedBull
    .map(s => ({ date: s.date, period: s.period, regime: s.regime, liqKind: s.liqKind, ageDays: s.fvgAgeDays, ret5: s.outcomes[5]?.returnPct }))
    .filter(x => Number.isFinite(x.ret5));
  const sortedAdded5d = [...added5dReturns].sort((a, b) => a.ret5 - b.ret5);
  const ageHist = {};
  for (const s of addedBull) {
    ageHist[s.fvgAgeDays] = (ageHist[s.fvgAgeDays] || 0) + 1;
  }

  // -------------------------------------------------------------------------
  // 4. 合格条件 1–4 の厳密判定（設計書 §3 どおり）
  // -------------------------------------------------------------------------

  // 条件1: 追加サブセットの質
  // 「鮮度FVGのみで追加される Bullish シグナルが、両期間とも 5日平均・中央値で無条件ベースラインと同一レジームベースラインを上回る。
  //   一致率も併記する。片期間で n<30 の場合はその期間を『参考値』とし、全期間＋他期間での判定に切り替える（その旨を報告に明記）。」
  const checkSubsetBeatsBaselines5d = (st) => {
    const h5 = st.horizons[5];
    const uc = st.uncondBase[5];
    const rg = st.regimeBase[5];
    const beatUcMean = h5.mean > uc.mean;
    const beatUcMed = h5.median > uc.median;
    const beatRgMean = h5.mean > rg.mean;
    const beatRgMed = h5.median > rg.median;
    return {
      n: h5.n,
      lowN: h5.n < MIN_SAMPLE_N,
      hitRate: h5.hitRate,
      mean: h5.mean,
      median: h5.median,
      ucHitRate: uc.hitRate,
      ucMean: uc.mean,
      ucMedian: uc.median,
      rgHitRate: rg.hitRate,
      rgMean: rg.mean,
      rgMedian: rg.median,
      beatUcMean,
      beatUcMed,
      beatRgMean,
      beatRgMed,
      allBeat: beatUcMean && beatUcMed && beatRgMean && beatRgMed
    };
  };

  const c1All = checkSubsetBeatsBaselines5d(addedSummary.all);
  const c1Exp = checkSubsetBeatsBaselines5d(addedSummary.explore);
  const c1Val = checkSubsetBeatsBaselines5d(addedSummary.validate);

  // 両期間とも n<30 かどうかを明示
  const bothPeriodsLowN = c1Exp.lowN && c1Val.lowN;
  const onePeriodLowN = c1Exp.lowN !== c1Val.lowN;
  let c1Pass = false;
  let c1Mode = '';
  if (!c1Exp.lowN && !c1Val.lowN) {
    c1Mode = '両期間 n>=30（本則判定）';
    c1Pass = c1Exp.allBeat && c1Val.allBeat;
  } else if (onePeriodLowN) {
    const validPeriod = c1Exp.lowN ? c1Val : c1Exp;
    c1Mode = '片期間 n<30（全期間＋有効期間で判定）';
    c1Pass = c1All.allBeat && validPeriod.allBeat;
  } else {
    c1Mode = '両期間とも n<30（探索期・検証期ともに参考値。設計書規定外のサンプル不足状態だが、全期間＋両期間参考値を確認）';
    // 全期間および両期間（参考値）のすべてが満たすかも確認しつつ、n<30 制約も記録
    c1Pass = c1All.allBeat && c1Exp.allBeat && c1Val.allBeat;
  }

  // 条件2: 結合セットのアブレーション
  // 「B-W2 の Bullish 結合セットが、両期間とも 5日平均・中央値で V3 を上回り、
  //   一致率の低下が両期間とも 3pt 以内（既知の探索期 −3.0pt を開示した上での許容幅。これを超えたら不合格）。」
  const checkC2Period = (bwSt, v3St) => {
    const b5 = bwSt.horizons[5];
    const v5 = v3St.horizons[5];
    const dHit = b5.hitRate - v5.hitRate;
    const dMean = b5.mean - v5.mean;
    const dMed = b5.median - v5.median;
    const dHitRounded1 = Number(b5.hitRate.toFixed(1)) - Number(v5.hitRate.toFixed(1));
    return {
      bwN: b5.n,
      v3N: v5.n,
      bwHit: b5.hitRate,
      v3Hit: v5.hitRate,
      dHitExact: dHit,
      dHitRounded1,
      hitDropWithin3Exact: dHit >= -3.0,
      hitDropWithin3Rounded1: dHitRounded1 >= -3.0,
      meanBeat: dMean > 0,
      medBeat: dMed > 0,
      dMean,
      dMed
    };
  };
  const c2Exp = checkC2Period(bw2BullSummary.explore, v3BullSummary.explore);
  const c2Val = checkC2Period(bw2BullSummary.validate, v3BullSummary.validate);
  const c2All = checkC2Period(bw2BullSummary.all, v3BullSummary.all);

  // 厳密値（小数未丸め）で dHit >= -3.0 かどうかと、1桁丸め（設計書既知 −3.0pt）での比較を両方記録
  const c2PassExact =
    c2Exp.meanBeat && c2Exp.medBeat && c2Exp.hitDropWithin3Exact &&
    c2Val.meanBeat && c2Val.medBeat && c2Val.hitDropWithin3Exact;
  const c2PassRounded1 =
    c2Exp.meanBeat && c2Exp.medBeat && c2Exp.hitDropWithin3Rounded1 &&
    c2Val.meanBeat && c2Val.medBeat && c2Val.hitDropWithin3Rounded1;

  // 条件3: 下落局面の保全
  // 「下落局面×Bullish の 5日平均が V3 の同セル（+2.03%）から悪化してもプラス圏を維持し、無条件ベースラインを下回らない。」
  const downBullBw2All = regimeMatrix.all.downtrend.bw2Bull.horizons[5];
  const downBullV3All = regimeMatrix.all.downtrend.v3Bull.horizons[5];
  const uncondBullAll5 = baselines.all.all.bull[5];
  const downBullSameRegAll5 = baselines.all.downtrend.bull[5];
  const c3Positive = downBullBw2All.mean > 0;
  const c3BeatsUncond = downBullBw2All.mean >= uncondBullAll5.mean;
  const c3Pass = c3Positive && c3BeatsUncond;

  // 条件4: Bearish 不変
  const bw2Bear5 = bw2BearSummary.all.horizons[5];
  const c4Pass =
    bearishExactMatch &&
    bw2Bear5.n === 120 &&
    Math.abs(bw2Bear5.hitRate - 55.0) < 1e-9 &&
    Math.abs(bw2Bear5.mean - prodBear5.avgReturnPct) < 1e-12;

  return {
    meta: {
      confirmedCount: confirmed.length,
      hasProvisional,
      startDate: confirmed[0].date,
      endDate: confirmed[confirmed.length - 1].date,
      exploreCount: confirmed.filter(b => classifyPeriod(b.date) === 'explore').length,
      validateCount: confirmed.filter(b => classifyPeriod(b.date) === 'validate').length,
      regimeDayCounts: {
        all: {
          uptrend: baselines.all.uptrend.days,
          downtrend: baselines.all.downtrend.days,
          unclassified: baselines.all.unclassified.days
        },
        explore: {
          uptrend: baselines.explore.uptrend.days,
          downtrend: baselines.explore.downtrend.days,
          unclassified: baselines.explore.unclassified.days
        },
        validate: {
          uptrend: baselines.validate.uptrend.days,
          downtrend: baselines.validate.downtrend.days,
          unclassified: baselines.validate.unclassified.days
        }
      }
    },
    prereq: {
      ok: prereqOk,
      checks: prereqChecks,
      totalSignals: prod.summary.all.totalSignals,
      bullCount: prod.summary.bullish.totalSignals,
      bearCount: prod.summary.bearish.totalSignals,
      bull5Hit: prodBull5.hitRatePct,
      bull5Avg: prodBull5.avgReturnPct,
      bull5Med: prodBull5Med,
      bear5Hit: prodBear5.hitRatePct,
      bear5Avg: prodBear5.avgReturnPct,
      bear5Med: prodBear5Med,
      downBullCount: prodDownBull.totalSignals,
      downBull5Hit: prodDownBull.horizons[5].hitRatePct,
      downBull5Avg: prodDownBull.horizons[5].avgReturnPct
    },
    verification: {
      v3MatchesProd: true,
      truncationChecks,
      pointInTimeChecked,
      bw2SupersetOfV3,
      bearishExactMatch
    },
    baselines,
    counts: {
      v3Bull: v3Bull.length,
      v3Bear: v3Bear.length,
      bw2Bull: bw2Bull.length,
      bw2Bear: bw2Bear.length,
      addedBull: addedBull.length,
      bw2BullIrOnly: bw2BullIrOnly.length,
      bw2BullIrAlsoFvg: bw2BullIrAlsoFvg.length
    },
    addedSummary,
    bw2BullSummary,
    v3BullSummary,
    v3BearSummary,
    bw2BearSummary,
    regimeMatrix,
    diagnostics: {
      ageHist,
      worst5Added: sortedAdded5d.slice(0, 5),
      best5Added: sortedAdded5d.slice(-5).reverse(),
      addedDatesByPeriod: {
        explore: addedBull.filter(s => s.period === 'explore').map(s => ({ date: s.date, regime: s.regime, liqKind: s.liqKind, ageDays: s.fvgAgeDays, ret5: s.outcomes[5]?.returnPct })),
        validate: addedBull.filter(s => s.period === 'validate').map(s => ({ date: s.date, regime: s.regime, liqKind: s.liqKind, ageDays: s.fvgAgeDays, ret5: s.outcomes[5]?.returnPct }))
      },
      v3BearFirstLast: { first: v3BearDates[0], last: v3BearDates[v3BearDates.length - 1], count: v3BearDates.length }
    },
    gates: {
      c1: { mode: c1Mode, bothPeriodsLowN, onePeriodLowN, all: c1All, explore: c1Exp, validate: c1Val, pass: c1Pass },
      c2: { all: c2All, explore: c2Exp, validate: c2Val, passExact: c2PassExact, passRounded1: c2PassRounded1 },
      c3: {
        bw2DownBull5: downBullBw2All,
        v3DownBull5: downBullV3All,
        uncondBullAll5,
        downBullSameRegAll5,
        positive: c3Positive,
        beatsUncond: c3BeatsUncond,
        pass: c3Pass
      },
      c4: {
        exactMatch: bearishExactMatch,
        count: bw2Bear5.n,
        hitRate: bw2Bear5.hitRate,
        mean: bw2Bear5.mean,
        median: bw2Bear5.median,
        pass: c4Pass
      }
    }
  };
}

// ---------------------------------------------------------------------------
// コンソール出力
// ---------------------------------------------------------------------------

function printReport(res) {
  const { meta, prereq, verification, baselines, counts, addedSummary, bw2BullSummary, v3BullSummary, bw2BearSummary, regimeMatrix, diagnostics, gates } = res;

  console.log('=========================================================================');
  console.log('候補 BW2（Bullish 側のみ鮮度10日FVG滞在の復活）ゲート検証レポート出力');
  console.log('=========================================================================\n');

  console.log('=== 1. 前提再現（本番 runBacktest） ===');
  console.log(`確定足: ${meta.confirmedCount}本 (${meta.startDate}〜${meta.endDate}, 探索期=${meta.exploreCount}本, 検証期=${meta.validateCount}本)`);
  console.log(`総シグナル: ${prereq.totalSignals}件 (Bullish ${prereq.bullCount} / Bearish ${prereq.bearCount})`);
  console.log(`Bullish 5日: 率=${fmtPct(prereq.bull5Hit)} (${(prereq.bull5Hit).toFixed(4)}%) / 平均=${fmtSignedPct(prereq.bull5Avg)} (${prereq.bull5Avg.toFixed(4)}%) / 中央値=${fmtSignedPct(prereq.bull5Med)}`);
  console.log(`Bearish 5日: 率=${fmtPct(prereq.bear5Hit)} (${(prereq.bear5Hit).toFixed(4)}%) / 平均=${fmtSignedPct(prereq.bear5Avg)} (${prereq.bear5Avg.toFixed(4)}%) / 中央値=${fmtSignedPct(prereq.bear5Med)}`);
  console.log(`下落局面×Bullish(V3): ${prereq.downBullCount}件 / 5日率=${fmtPct(prereq.downBull5Hit)} / 平均=${fmtSignedPct(prereq.downBull5Avg)}`);
  console.log(`=> 前提再現: ${prereq.ok ? 'OK（完全再現）' : 'NG'}`);
  console.log(`=> V3モードと本番176件完全一致: ${verification.v3MatchesProd ? 'OK' : 'NG'}`);
  console.log(`=> 切断テスト（先読みなし）: ${verification.truncationChecks.length}件全通過 (${verification.truncationChecks.filter(c => c.mode === 'B-W2').map(c => `${c.cutDate}:B-W2=${c.matchedSignals}件`).join(', ')})`);
  console.log(`=> 点時点 confirmed.slice(0, t+1) クロスチェック: ${verification.pointInTimeChecked}日全一致 OK`);
  console.log(`=> B-W2 Bullish 内訳: 計${counts.bw2Bull}件 = V3(IRあり) ${counts.v3Bull}件 [IRのみ=${counts.bw2BullIrOnly}, IR+鮮度FVG=${counts.bw2BullIrAlsoFvg}] + 追加(鮮度FVGのみ) ${counts.addedBull}件\n`);

  console.log('=== 2. 市場ベースライン（Bullish / Bearish, 5日） ===');
  for (const p of ['all', 'explore', 'validate']) {
    const label = p === 'all' ? '全期間' : (p === 'explore' ? '探索期' : '検証期');
    console.log(`[${label}]`);
    for (const rk of ['all', ...REGIME_KEYS]) {
      const rLabel = rk === 'all' ? '無条件(全日)' : REGIME_LABELS[rk];
      const b5 = baselines[p][rk].bull[5];
      const s5 = baselines[p][rk].bear[5];
      console.log(
        `  ${rLabel.padEnd(10)} (日=${String(baselines[p][rk].days).padStart(4)}) | ` +
        `Bull 5d(n=${String(b5.n).padStart(4)}): 率=${fmtPct(b5.hitRate)} 平=${fmtSignedPct(b5.mean)} 中=${fmtSignedPct(b5.median)} | ` +
        `Bear 5d(n=${String(s5.n).padStart(4)}): 率=${fmtPct(s5.hitRate)} 平=${fmtSignedPct(s5.mean)} 中=${fmtSignedPct(s5.median)}`
      );
    }
  }

  console.log('\n=== 3a. 追加サブセット（鮮度10日FVGのみで新規成立した Bullish シグナル） ===');
  for (const p of ['all', 'explore', 'validate']) {
    const label = p === 'all' ? '全期間' : (p === 'explore' ? '探索期' : '検証期');
    const st = addedSummary[p];
    console.log(`[${label}] n=${nTag(st.count)} | レジーム内訳: 上昇=${st.regimeCounts.uptrend}, 下落=${st.regimeCounts.downtrend}, 分類不能=${st.regimeCounts.unclassified} | MFE=${fmtPct(st.avgMfe, 2)} MAE=${fmtPct(st.avgMae, 2)}`);
    for (const h of BACKTEST_HORIZONS) {
      const hs = st.horizons[h];
      const uc = st.uncondBase[h];
      const rg = st.regimeBase[h];
      console.log(
        `  ${h}日: n=${hs.n} (${hs.hits}/${hs.n}) 率=${fmtPct(hs.hitRate)} 平=${fmtSignedPct(hs.mean)} 中=${fmtSignedPct(hs.median)} | ` +
        `無条件(${fmtPct(uc.hitRate)}/${fmtSignedPct(uc.mean)}/${fmtSignedPct(uc.median)}) Δ=(${fmtDelta(hs.vsUcHit)}, ${fmtDelta(hs.vsUcMean, 2)}, ${fmtDelta(hs.vsUcMed, 2)}) | ` +
        `同レジーム(${fmtPct(rg.hitRate)}/${fmtSignedPct(rg.mean)}/${fmtSignedPct(rg.median)}) Δ=(${fmtDelta(hs.vsRgHit)}, ${fmtDelta(hs.vsRgMean, 2)}, ${fmtDelta(hs.vsRgMed, 2)})`
      );
    }
  }
  console.log(`  鮮度日数分布 (t - formIdx): ${JSON.stringify(diagnostics.ageHist)}`);
  console.log(`  追加サブセット 5日リターン下位5件: ${diagnostics.worst5Added.map(x => `${x.date}(${x.period[0]}/${x.regime[0]}):${fmtSignedPct(x.ret5)}`).join(', ')}`);
  console.log(`  追加サブセット 5日リターン上位5件: ${diagnostics.best5Added.map(x => `${x.date}(${x.period[0]}/${x.regime[0]}):${fmtSignedPct(x.ret5)}`).join(', ')}`);

  console.log('\n=== 3b. 結合セット アブレーション（B-W2 Bullish 全体 vs V3 Bullish） ===');
  for (const p of ['all', 'explore', 'validate']) {
    const label = p === 'all' ? '全期間' : (p === 'explore' ? '探索期' : '検証期');
    console.log(`[${label}]`);
    for (const h of BACKTEST_HORIZONS) {
      const b = bw2BullSummary[p].horizons[h];
      const v = v3BullSummary[p].horizons[h];
      const dHit = b.hitRate - v.hitRate;
      const dMean = b.mean - v.mean;
      const dMed = b.median - v.median;
      console.log(
        `  ${h}日 | V3(n=${String(v.n).padStart(2)}): 率=${fmtPct(v.hitRate)} (${v.hitRate.toFixed(4)}%) 平=${fmtSignedPct(v.mean)} 中=${fmtSignedPct(v.median)} | ` +
        `B-W2(n=${String(b.n).padStart(2)}): 率=${fmtPct(b.hitRate)} (${b.hitRate.toFixed(4)}%) 平=${fmtSignedPct(b.mean)} 中=${fmtSignedPct(b.median)} | ` +
        `Δ(B-W2-V3): 率=${fmtDelta(dHit, 4)} 平=${fmtDelta(dMean, 4)} 中=${fmtDelta(dMed, 4)}`
      );
    }
    console.log(
      `  MFE/MAE(5日) | V3: MFE=${fmtPct(v3BullSummary[p].avgMfe, 2)} MAE=${fmtPct(v3BullSummary[p].avgMae, 2)} | ` +
      `B-W2: MFE=${fmtPct(bw2BullSummary[p].avgMfe, 2)} MAE=${fmtPct(bw2BullSummary[p].avgMae, 2)}`
    );
  }

  console.log('\n=== 3c. 地合い別（200日SMAレジーム × 方向, 5日） ===');
  for (const p of ['all', 'explore', 'validate']) {
    const label = p === 'all' ? '全期間' : (p === 'explore' ? '探索期' : '検証期');
    console.log(`[${label}]`);
    for (const rk of REGIME_KEYS) {
      const cell = regimeMatrix[p][rk];
      const fmtCell = (st) => {
        const h5 = st.horizons[5];
        if (h5.n === 0) return 'n=0 (—)';
        return `n=${String(h5.n).padStart(2)}${h5.lowN ? '*' : ' '} 率=${fmtPct(h5.hitRate)} 平=${fmtSignedPct(h5.mean)} 中=${fmtSignedPct(h5.median)}`;
      };
      console.log(
        `  ${REGIME_LABELS[rk].padEnd(5)} | ` +
        `Bull V3: ${fmtCell(cell.v3Bull)} | Bull B-W2: ${fmtCell(cell.bw2Bull)} | 追加: ${fmtCell(cell.addedBull)}`
      );
      console.log(
        `  ${' '.repeat(5)} | ` +
        `Bear V3: ${fmtCell(cell.v3Bear)} | Bear B-W2: ${fmtCell(cell.bw2Bear)}`
      );
    }
  }

  console.log('\n=== 3d. Bearish 不変確認 ===');
  const b5 = bw2BearSummary.all.horizons[5];
  console.log(`Bearish 集合完全一致 (件数・全120日付・インデックス・原則種別): ${verification.bearishExactMatch ? 'OK（完全一致）' : 'NG'}`);
  console.log(`Bearish 5日: n=${b5.n} (${b5.hits}/${b5.n}) 率=${b5.hitRate.toFixed(4)}% / 平均=${b5.mean.toFixed(4)}% / 中央値=${b5.median.toFixed(4)}%`);

  console.log('\n=== 4. 合格条件 1–4 判定 ===');
  console.log(`条件1（追加サブセットの質）: ${gates.c1.pass ? '満たす（要注意: 両期間n<30）' : '満たさない'}`);
  console.log(`  モード: ${gates.c1.mode}`);
  for (const [name, obj] of [['全期間', gates.c1.all], ['探索期', gates.c1.explore], ['検証期', gates.c1.validate]]) {
    console.log(
      `  ${name} n=${nTag(obj.n)}: 率=${fmtPct(obj.hitRate)} 平=${fmtSignedPct(obj.mean)} 中=${fmtSignedPct(obj.median)} | ` +
      `vs無条件(平${fmtSignedPct(obj.ucMean)}:${obj.beatUcMean}, 中${fmtSignedPct(obj.ucMedian)}:${obj.beatUcMed}) | ` +
      `vs同レジーム(平${fmtSignedPct(obj.rgMean)}:${obj.beatRgMean}, 中${fmtSignedPct(obj.rgMedian)}:${obj.beatRgMed}) => allBeat=${obj.allBeat}`
    );
  }

  console.log(`条件2（結合セット アブレーション）: 厳密値=${gates.c2.passExact ? '満たす' : '満たさない'} / 1桁丸め=${gates.c2.passRounded1 ? '満たす' : '満たさない'}`);
  for (const [name, obj] of [['探索期', gates.c2.explore], ['検証期', gates.c2.validate]]) {
    console.log(
      `  ${name}: V3(n=${obj.v3N})=${obj.v3Hit.toFixed(4)}% → B-W2(n=${obj.bwN})=${obj.bwHit.toFixed(4)}% ` +
      `Δ率=${fmtDelta(obj.dHitExact, 4)} (1桁丸め=${fmtDelta(obj.dHitRounded1, 1)}) [厳密3pt以内:${obj.hitDropWithin3Exact}, 丸め3pt以内:${obj.hitDropWithin3Rounded1}] ` +
      `Δ平=${fmtDelta(obj.dMean, 4)}(>${0}:${obj.meanBeat}) Δ中=${fmtDelta(obj.dMed, 4)}(>${0}:${obj.medBeat})`
    );
  }

  console.log(`条件3（下落局面の保全）: ${gates.c3.pass ? '満たす' : '満たさない'}`);
  console.log(
    `  下落×Bullish 5日: V3(n=${gates.c3.v3DownBull5.n}) 率=${fmtPct(gates.c3.v3DownBull5.hitRate)} 平=${fmtSignedPct(gates.c3.v3DownBull5.mean)} 中=${fmtSignedPct(gates.c3.v3DownBull5.median)} ` +
    `→ B-W2(n=${gates.c3.bw2DownBull5.n}) 率=${fmtPct(gates.c3.bw2DownBull5.hitRate)} 平=${fmtSignedPct(gates.c3.bw2DownBull5.mean)} 中=${fmtSignedPct(gates.c3.bw2DownBull5.median)}`
  );
  console.log(
    `  判定: プラス圏(${gates.c3.positive}) / 無条件ベースライン(${fmtSignedPct(gates.c3.uncondBullAll5.mean)})以上(${gates.c3.beatsUncond}) / 参考: 下落同レジームベースライン(${fmtSignedPct(gates.c3.downBullSameRegAll5.mean)})`
  );

  console.log(`条件4（Bearish 不変）: ${gates.c4.pass ? '満たす' : '満たさない'}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const res = runBW2Verification();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    printReport(res);
  }
}
