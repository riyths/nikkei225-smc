import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  filterConfirmedBars,
  detectSwings,
  detectEqualPools
} from '../js/smc_engine.js';
import {
  classifyRegimes,
  BACKTEST_HORIZONS
} from '../js/backtest.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT_DIR, 'nikkei225.json');

export const EXPLORE_START = '2016-12-08';
export const EXPLORE_END = '2021-12-31';
export const VALIDATE_START = '2022-01-01';
export const VALIDATE_END = '2026-12-07';

export const MIN_SAMPLE_N = 30;
export const A3_REACH_WINDOW = 20;
export const A4_REATTACK_WINDOW = 10;

export function classifyPeriod(date) {
  if (date >= EXPLORE_START && date <= EXPLORE_END) return 'explore';
  if (date >= VALIDATE_START && date <= VALIDATE_END) return 'validate';
  return 'other';
}

/**
 * ATR14 = True Range の14日単純移動平均（先読みなし: t 日までの足のみ使用）。
 * t < 13 は null。
 */
export function computeAtr14(bars) {
  const n = bars.length;
  const tr = new Array(n).fill(null);
  const atr14 = new Array(n).fill(null);
  for (let t = 0; t < n; t++) {
    const b = bars[t];
    if (t === 0) {
      tr[t] = b.h - b.l;
    } else {
      const pc = bars[t - 1].c;
      tr[t] = Math.max(
        b.h - b.l,
        Math.abs(b.h - pc),
        Math.abs(b.l - pc)
      );
    }
    if (t >= 13) {
      let sum = 0;
      for (let k = t - 13; k <= t; k++) sum += tr[k];
      atr14[t] = sum / 14;
    }
  }
  return { tr, atr14 };
}

/**
 * パラメータ化 detectSwings（Base: shallowThreshold = 0.0025 で現行 detectSwings と完全一致）
 */
export function detectSwingsParameterized(bars, evalPrice, options = {}) {
  const {
    bodyOnly = false,
    origIndices = null,
    timeframe = 'daily',
    shallowThreshold = 0.0025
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
      let swept = false;
      let sweepIdx = -1;
      let sweepDepth = 0;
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
      const isShallow = swept && (sweepDepth / hi) < shallowThreshold;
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
      let swept = false;
      let sweepIdx = -1;
      let sweepDepth = 0;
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
      const isShallow = swept && (sweepDepth / lo) < shallowThreshold;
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
 * パラメータ化 detectEqualPools（Base: eqThreshold = 0.0025 で現行 detectEqualPools と完全一致）
 */
export function detectEqualPoolsParameterized(swings, options = {}) {
  const {
    eqThreshold = 0.0025,
    matcher = null
  } = options;
  const isMatch = matcher || ((s1, s2) => Math.abs(s1.price - s2.price) / s1.price <= eqThreshold);
  const eqPools = [];

  const bsls = (swings || []).filter(s => s.type === 'BSL');
  for (let i = 0; i < bsls.length; i++) {
    for (let j = i + 1; j < bsls.length; j++) {
      const diff = Math.abs(bsls[i].price - bsls[j].price);
      if (isMatch(bsls[i], bsls[j], diff)) {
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
      if (isMatch(ssls[i], ssls[j], diff)) {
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
 * 前提再現照合:
 * 1) Base (0.25%) の detectSwingsParameterized / detectEqualPoolsParameterized が
 *    現行エンジン (detectSwings / detectEqualPools) と 100% 一致することを検証。
 * 2) 任意の時点 t での初回スイープ深さ・isShallow が detectSwings(bars.slice(0, t+1)) と一致することを検証。
 */
export function verifyBaseEquivalence(confirmed) {
  const n = confirmed.length;
  const lastClose = confirmed[n - 1].c;

  // 1. 全期間一括照合
  const prodSwings = detectSwings(confirmed, lastClose);
  const paramSwings = detectSwingsParameterized(confirmed, lastClose, { shallowThreshold: 0.0025 });
  if (prodSwings.length !== paramSwings.length) {
    throw new Error(`Swings count mismatch: prod=${prodSwings.length}, param=${paramSwings.length}`);
  }
  for (let i = 0; i < prodSwings.length; i++) {
    const a = prodSwings[i];
    const b = paramSwings[i];
    if (
      a.type !== b.type ||
      a.idx !== b.idx ||
      a.date !== b.date ||
      a.price !== b.price ||
      a.swept !== b.swept ||
      a.sweepIdx !== b.sweepIdx ||
      a.sweepDepth !== b.sweepDepth ||
      a.isShallow !== b.isShallow
    ) {
      throw new Error(`Swing mismatch at #${i}: prod=${JSON.stringify(a)}, param=${JSON.stringify(b)}`);
    }
  }

  const prodEq = detectEqualPools(prodSwings);
  const paramEq = detectEqualPoolsParameterized(paramSwings, { eqThreshold: 0.0025 });
  if (prodEq.length !== paramEq.length) {
    throw new Error(`EQ pools count mismatch: prod=${prodEq.length}, param=${paramEq.length}`);
  }
  for (let i = 0; i < prodEq.length; i++) {
    const a = prodEq[i];
    const b = paramEq[i];
    if (
      a.type !== b.type ||
      a.dates !== b.dates ||
      a.price !== b.price ||
      a.diff !== b.diff ||
      a.swept !== b.swept
    ) {
      throw new Error(`EQ pool mismatch at #${i}: prod=${JSON.stringify(a)}, param=${JSON.stringify(b)}`);
    }
  }

  // 2. 先読みなし逐次照合（探索期末 2021-12-31 時点 + サンプル初回スイープ日 30 件）
  const cutIdx = confirmed.findIndex(b => b.date > EXPLORE_END);
  const sliceExp = confirmed.slice(0, cutIdx);
  const prodExpSwings = detectSwings(sliceExp, sliceExp[sliceExp.length - 1].c);
  const paramExpSwings = detectSwingsParameterized(sliceExp, sliceExp[sliceExp.length - 1].c, { shallowThreshold: 0.0025 });
  const prodExpEq = detectEqualPools(prodExpSwings);
  const paramExpEq = detectEqualPoolsParameterized(paramExpSwings, { eqThreshold: 0.0025 });

  if (prodExpSwings.length !== paramExpSwings.length || prodExpEq.length !== paramExpEq.length) {
    throw new Error('Explore-end slice mismatch');
  }
  for (let i = 0; i < prodExpSwings.length; i++) {
    if (prodExpSwings[i].isShallow !== paramExpSwings[i].isShallow || prodExpSwings[i].sweepDepth !== paramExpSwings[i].sweepDepth) {
      throw new Error(`Explore-end swing mismatch at #${i}`);
    }
  }
  for (let i = 0; i < prodExpEq.length; i++) {
    if (prodExpEq[i].dates !== paramExpEq[i].dates || prodExpEq[i].price !== paramExpEq[i].price || prodExpEq[i].swept !== paramExpEq[i].swept) {
      throw new Error(`Explore-end EQ mismatch at #${i}`);
    }
  }

  // サンプル初回スイープ日での isShallow / sweepDepth 逐次一致チェック
  const sweptSwings = prodSwings.filter(s => s.swept && s.sweepIdx >= 0);
  const step = Math.max(1, Math.floor(sweptSwings.length / 40));
  let checkedSweepDays = 0;
  for (let k = 0; k < sweptSwings.length; k += step) {
    const s = sweptSwings[k];
    const t = s.sweepIdx;
    const sub = confirmed.slice(0, t + 1);
    const subProd = detectSwings(sub, sub[t].c);
    const matched = subProd.find(x => x.idx === s.idx && x.type === s.type);
    if (!matched || !matched.swept || matched.sweepIdx !== t) {
      throw new Error(`Incremental sweep mismatch at swing ${s.date} (${s.type}) on t=${t}`);
    }
    const expectedDepth = s.type === 'BSL' ? (confirmed[t].h - s.price) : (s.price - confirmed[t].l);
    const expectedShallow = (expectedDepth / s.price) < 0.0025;
    if (Math.abs(matched.sweepDepth - expectedDepth) > 1e-9 || matched.isShallow !== expectedShallow) {
      throw new Error(`Incremental depth/isShallow mismatch at swing ${s.date} on t=${t}: got=${matched.sweepDepth}/${matched.isShallow}, exp=${expectedDepth}/${expectedShallow}`);
    }
    checkedSweepDays++;
  }

  return {
    confirmedCount: n,
    startDate: confirmed[0].date,
    endDate: confirmed[n - 1].date,
    exploreBars: cutIdx,
    validateBars: n - cutIdx,
    fullSwings: prodSwings.length,
    fullBsl: prodSwings.filter(s => s.type === 'BSL').length,
    fullSsl: prodSwings.filter(s => s.type === 'SSL').length,
    fullSweptBsl: prodSwings.filter(s => s.type === 'BSL' && s.swept).length,
    fullSweptSsl: prodSwings.filter(s => s.type === 'SSL' && s.swept).length,
    fullShallowBsl: prodSwings.filter(s => s.type === 'BSL' && s.isShallow).length,
    fullShallowSsl: prodSwings.filter(s => s.type === 'SSL' && s.isShallow).length,
    fullEqPools: prodEq.length,
    fullEqh: prodEq.filter(e => e.type === 'EQH').length,
    fullEql: prodEq.filter(e => e.type === 'EQL').length,
    exploreEndSwings: prodExpSwings.length,
    exploreEndEqPools: prodExpEq.length,
    checkedSweepDays
  };
}

// ==================== 統計ユーティリティ ====================

export function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function mean(values) {
  if (!values || values.length === 0) return null;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

/**
 * イベント配列の1/3/5日方向調整済みリターン集計
 * getReturnFn(ev, h) -> number | null (方向調整済み %、正が一致)
 */
export function summarizeHorizonReturns(events, getReturnFn, horizons = BACKTEST_HORIZONS) {
  const out = {};
  for (const h of horizons) {
    const vals = [];
    let hits = 0;
    for (const ev of events) {
      const r = getReturnFn(ev, h);
      if (Number.isFinite(r)) {
        vals.push(r);
        if (r > 0) hits++;
      }
    }
    const n = vals.length;
    out[h] = {
      n,
      hits,
      hitRate: n > 0 ? (hits / n) * 100 : null,
      mean: mean(vals),
      median: median(vals),
      lowN: n < MIN_SAMPLE_N
    };
  }
  return out;
}

/**
 * 期間別・方向別・レジーム別の市場ベースライン（1/3/5日 一致率・平均・中央値）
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
 * イベント集合のレジーム構成に合わせた加重同レジーム・ベースラインを算出
 */
export function computeRegimeWeightedBaseline(events, periodBaselines, getDirectionFn, horizons = BACKTEST_HORIZONS) {
  // 各イベントの (regime, direction) に対応する同レジーム・ベースライン値を平均
  const out = {};
  for (const h of horizons) {
    let sumHit = 0;
    let sumMean = 0;
    let sumMed = 0;
    let cnt = 0;
    for (const ev of events) {
      const dir = getDirectionFn(ev); // 'bull' | 'bear'
      const reg = ev.regimeAtEval || ev.regime;
      const base = periodBaselines?.[reg]?.[dir]?.[h];
      if (base && Number.isFinite(base.hitRate)) {
        sumHit += base.hitRate;
        sumMean += base.mean;
        sumMed += base.median;
        cnt++;
      }
    }
    out[h] = cnt > 0
      ? { hitRate: sumHit / cnt, mean: sumMean / cnt, median: sumMed / cnt, n: cnt }
      : { hitRate: null, mean: null, median: null, n: 0 };
  }
  return out;
}

// ==================== A3: Equal High/Low 閾値分析 ====================

export const A3_VARIANTS = [
  {
    id: 'Base',
    label: '価格比 0.25%（現行）',
    match: (p1, p2) => Math.abs(p1 - p2) / p1 <= 0.0025,
    requiresAtr: false
  },
  {
    id: 'V-A3-1',
    label: '価格比 0.10%',
    match: (p1, p2) => Math.abs(p1 - p2) / p1 <= 0.0010,
    requiresAtr: false
  },
  {
    id: 'V-A3-2',
    label: '価格比 0.50%',
    match: (p1, p2) => Math.abs(p1 - p2) / p1 <= 0.0050,
    requiresAtr: false
  },
  {
    id: 'V-A3-3',
    label: 'ATR 基準（差 ≤ ATR14 × 0.25）',
    match: (p1, p2, atr) => Number.isFinite(atr) && Math.abs(p1 - p2) <= atr * 0.25,
    requiresAtr: true
  }
];

/**
 * A3 イベント抽出（先読みなし）
 * - 各確定スイング sj の確定日 tForm = sj.idx + 1（3本足パターンの3本目確定日）をイベント日とする。
 * - requireIntact = true（主評価）:
 *   先行同種スイング si (si.idx < sj.idx) のうち、バリアントの価格一致条件を満たし、
 *   かつ si.idx + 1 .. tForm（sj.idx 自身を除く）の間で poolPrice が一度も突破されていない（未消化）ものが
 *   1つ以上存在する場合に EQ プール形成と判定（同一 sj に対して複数一致時は未消化クラスタ極値を poolPrice とし 1イベント化）。
 * - requireIntact = false（参考: 現行 detectEqualPools そのまま）:
 *   未消化条件を課さず、過去の全同種スイングと照合（同一 sj について直近一致ペアを採用し 1イベント化）。
 */
export function buildA3Events(confirmed, atr14, regimes, variant, options = {}) {
  const { requireIntact = true, evalForward = true } = options;
  const n = confirmed.length;

  // スイング位置のみ抽出（3本足判定は bars[i-1..i+1] のみ使用＝tForm = i+1 で確定、先読みなし）
  const bsls = [];
  const ssls = [];
  for (let i = 1; i < n - 1; i++) {
    if (confirmed[i].h > confirmed[i - 1].h && confirmed[i].h > confirmed[i + 1].h) {
      bsls.push({ type: 'BSL', idx: i, formIdx: i + 1, date: confirmed[i].date, formDate: confirmed[i + 1].date, price: confirmed[i].h });
    }
    if (confirmed[i].l < confirmed[i - 1].l && confirmed[i].l < confirmed[i + 1].l) {
      ssls.push({ type: 'SSL', idx: i, formIdx: i + 1, date: confirmed[i].date, formDate: confirmed[i + 1].date, price: confirmed[i].l });
    }
  }

  const events = [];

  for (const list of [bsls, ssls]) {
    const isBsl = list === bsls;
    for (let j = 0; j < list.length; j++) {
      const sj = list[j];
      const formIdx = sj.formIdx;
      const atr = atr14[formIdx];
      if (variant.requiresAtr && !Number.isFinite(atr)) {
        // ATR14 未算出の冒頭13営業日は対象外として明示記録
        continue;
      }

      const matchedPriors = [];
      for (let i = 0; i < j; i++) {
        const si = list[i];
        if (!variant.match(si.price, sj.price, atr)) continue;
        const pairPoolPrice = isBsl ? Math.max(si.price, sj.price) : Math.min(si.price, sj.price);
        if (requireIntact) {
          let broken = false;
          for (let k = si.idx + 1; k <= formIdx; k++) {
            if (k === sj.idx) continue;
            if (isBsl && confirmed[k].h > pairPoolPrice) { broken = true; break; }
            if (!isBsl && confirmed[k].l < pairPoolPrice) { broken = true; break; }
          }
          if (broken) continue;
        }
        matchedPriors.push({ si, pairPoolPrice });
      }

      const isEq = matchedPriors.length > 0;
      let poolPrice = sj.price;
      let refSwingIdx = null;
      let refSwingDate = null;
      let gapDays = null;

      if (isEq) {
        if (requireIntact) {
          // 未消化クラスタ極値（全一致ペアを包含し、形成時点で未突破が保証される水準）
          poolPrice = isBsl
            ? Math.max(...matchedPriors.map(m => m.pairPoolPrice))
            : Math.min(...matchedPriors.map(m => m.pairPoolPrice));
        } else {
          // 現行仕様そのままの参考集計: 直近一致ペアの poolPrice
          poolPrice = matchedPriors[matchedPriors.length - 1].pairPoolPrice;
        }
        const latest = matchedPriors[matchedPriors.length - 1].si;
        refSwingIdx = latest.idx;
        refSwingDate = latest.date;
        gapDays = sj.idx - latest.idx;
      }

      const ev = {
        swingType: sj.type, // 'BSL' | 'SSL'
        eqType: isEq ? (isBsl ? 'EQH' : 'EQL') : (isBsl ? 'Solo_BSL' : 'Solo_SSL'),
        isEq,
        swingIdx: sj.idx,
        swingDate: sj.date,
        formIdx,
        formDate: sj.formDate,
        period: classifyPeriod(sj.formDate),
        regime: regimes[formIdx].regime,
        poolPrice,
        matchedPriorCount: matchedPriors.length,
        refSwingIdx,
        refSwingDate,
        gapDays,
        atrAtForm: atr,
        hasFull20d: formIdx + A3_REACH_WINDOW < n,
        reached: false,
        hitIdx: null,
        hitDate: null,
        daysToHit: null,
        regimeAtHit: null,
        closedBackInside: null,
        revReturns: { 1: null, 3: null, 5: null }
      };

      if (evalForward && ev.hasFull20d) {
        for (let m = formIdx + 1; m <= formIdx + A3_REACH_WINDOW; m++) {
          const hit = isBsl ? (confirmed[m].h > poolPrice) : (confirmed[m].l < poolPrice);
          if (hit) {
            ev.reached = true;
            ev.hitIdx = m;
            ev.hitDate = confirmed[m].date;
            ev.daysToHit = m - formIdx;
            ev.regimeAtHit = regimes[m].regime;
            ev.closedBackInside = isBsl ? (confirmed[m].c < poolPrice) : (confirmed[m].c > poolPrice);
            for (const h of BACKTEST_HORIZONS) {
              if (m + h < n) {
                const rawRet = ((confirmed[m + h].c - confirmed[m].c) / confirmed[m].c) * 100;
                // 反転方向: EQH/BSL は下落方向 (-rawRet)、EQL/SSL は上昇方向 (+rawRet)
                ev.revReturns[h] = isBsl ? -rawRet : rawRet;
              }
            }
            break;
          }
        }
      }

      events.push(ev);
    }
  }
  return events;
}

export function summarizeA3Group(events, periodBaselines) {
  const full = events.filter(e => e.hasFull20d);
  const censored = events.length - full.length;
  const reached = full.filter(e => e.reached);
  const expired = full.filter(e => !e.reached);
  const reachRate = full.length > 0 ? (reached.length / full.length) * 100 : null;
  const expireRate = full.length > 0 ? (expired.length / full.length) * 100 : null;
  const daysToHitVals = reached.map(e => e.daysToHit);
  const closeInsideCnt = reached.filter(e => e.closedBackInside).length;
  const closeInsideRate = reached.length > 0 ? (closeInsideCnt / reached.length) * 100 : null;

  // 条件付き反転（到達イベント母数）
  const revStats = summarizeHorizonReturns(reached, (e, h) => e.revReturns[h]);

  // 形成全体に対する到達×5日反転率（同時成立率）
  const fullWith5d = full.filter(e => !e.reached || Number.isFinite(e.revReturns[5]));
  const reachedAndRev5 = fullWith5d.filter(e => e.reached && e.revReturns[5] > 0).length;
  const jointReachRev5Rate = fullWith5d.length > 0 ? (reachedAndRev5 / fullWith5d.length) * 100 : null;

  // 到達イベントのレジーム構成に合わせた加重同レジーム・ベースライン（反転方向）
  const reachedWithEvalRegime = reached.map(e => ({ ...e, regimeAtEval: e.regimeAtHit }));
  const weightedRegimeBase = computeRegimeWeightedBaseline(
    reachedWithEvalRegime,
    periodBaselines,
    e => (e.swingType === 'BSL' ? 'bear' : 'bull')
  );

  // レジーム別内訳（形成時レジームで到達率、到達時レジームで反転率）
  const byRegime = {};
  for (const rk of ['uptrend', 'downtrend']) {
    const rFull = full.filter(e => e.regime === rk);
    const rReachedForm = rFull.filter(e => e.reached);
    const rReachedHit = reached.filter(e => e.regimeAtHit === rk);
    byRegime[rk] = {
      formedN: rFull.length,
      formedLowN: rFull.length < MIN_SAMPLE_N,
      reachedN: rReachedForm.length,
      reachRate: rFull.length > 0 ? (rReachedForm.length / rFull.length) * 100 : null,
      revAtHit: summarizeHorizonReturns(rReachedHit, (e, h) => e.revReturns[h])
    };
  }

  return {
    totalFormed: events.length,
    evaluated20d: full.length,
    censored20d: censored,
    lowNFormed: full.length < MIN_SAMPLE_N,
    reachedCount: reached.length,
    expiredCount: expired.length,
    reachRate,
    expireRate,
    avgDaysToHit: mean(daysToHitVals),
    medDaysToHit: median(daysToHitVals),
    closeInsideRate,
    revStats,
    jointReachRev5Rate,
    weightedRegimeBase,
    byRegime
  };
}

// ==================== A4: Shallow Run 深さ基準分析 ====================

export const A4_VARIANTS = [
  {
    id: 'Base',
    label: '価格比 0.25%（現行2帯域）',
    bands: ['shallow', 'deep'],
    bandLabels: { shallow: '浅い (<0.25%)', deep: '深い (≥0.25%)' },
    classify: (ev) => (ev.depthPct < 0.0025 ? 'shallow' : 'deep')
  },
  {
    id: 'V-A4-1',
    label: '価格比 0.10% / 0.50%（3帯域）',
    bands: ['shallow', 'mid', 'deep'],
    bandLabels: { shallow: '浅い (<0.10%)', mid: '中間 (0.10〜0.50%)', deep: '深い (≥0.50%)' },
    classify: (ev) => {
      if (ev.depthPct < 0.0010) return 'shallow';
      if (ev.depthPct < 0.0050) return 'mid';
      return 'deep';
    }
  },
  {
    id: 'V-A4-2',
    label: 'ATR 基準 0.25× / 1.0×（3帯域）',
    bands: ['shallow', 'mid', 'deep'],
    bandLabels: { shallow: '浅い (≤0.25×ATR)', mid: '中間 (0.25〜1.0×ATR)', deep: '深い (≥1.0×ATR)' },
    classify: (ev) => {
      if (!Number.isFinite(ev.depthAtr)) return null;
      if (ev.depthAtr <= 0.25) return 'shallow';
      if (ev.depthAtr >= 1.0) return 'deep';
      return 'mid';
    }
  }
];

/**
 * A4 スイープイベント抽出（先読みなし）
 * - detectSwings と同一の 3本足 BSL/SSL スイングを対象とし、初回スイープ日 t = sweepIdx をイベント日とする。
 * - 初回スイープ深さは t 日の足のみで算出（BSL: bars[t].h - price, SSL: price - bars[t].l）。
 */
export function buildA4Events(confirmed, atr14, regimes, options = {}) {
  const { evalForward = true } = options;
  const n = confirmed.length;
  const swings = detectSwings(confirmed, confirmed[n - 1].c);
  const events = [];

  for (const s of swings) {
    if (!s.swept || s.sweepIdx < 0) continue;
    const t = s.sweepIdx;
    const isBsl = s.type === 'BSL';
    const b = confirmed[t];
    const initDepth = isBsl ? (b.h - s.price) : (s.price - b.l);
    const depthPct = initDepth / s.price;
    const atr = atr14[t];
    const depthAtr = Number.isFinite(atr) && atr > 0 ? initDepth / atr : null;
    // スイープ当日終値が水準の内側に戻ったか（ヒゲ反落/反発）vs 水準の外側で引けたか（終値ブレイク）
    const closedInside = isBsl ? (b.c <= s.price) : (b.c >= s.price);

    const ev = {
      type: s.type, // 'BSL' | 'SSL'
      swingIdx: s.idx,
      swingDate: s.date,
      swingPrice: s.price,
      sweepIdx: t,
      sweepDate: b.date,
      sweepBarHigh: b.h,
      sweepBarLow: b.l,
      sweepBarClose: b.c,
      period: classifyPeriod(b.date),
      regime: regimes[t].regime,
      initDepth,
      depthPct,
      atrAtSweep: atr,
      depthAtr,
      closedInside,
      hasFull10d: t + A4_REATTACK_WINDOW < n,
      // R1: 10営業日以内に同水準 L を再び超過（BSL: h > L / SSL: l < L、終値ブレイク含む）
      reattackLevel10d: null,
      // R2: スイープ当日終値が水準内（closedInside）のケースに限定した同水準再超過（集計時にフィルタ）
      // R3: 10営業日以内にスイープ当日高安を更新（BSL: h > bars[t].h / SSL: l < bars[t].l）
      reattackExtreme10d: null,
      // R4: 10営業日以内に同水準を「終値でブレイク」（BSL: c > L / SSL: c < L）
      closeBreakLevel10d: null,
      contReturns: { 1: null, 3: null, 5: null },
      revReturns: { 1: null, 3: null, 5: null }
    };

    if (evalForward) {
      if (ev.hasFull10d) {
        let hitLevel = false;
        let hitExtreme = false;
        let hitCloseBreak = false;
        for (let m = t + 1; m <= t + A4_REATTACK_WINDOW; m++) {
          const bm = confirmed[m];
          if (isBsl) {
            if (bm.h > s.price) hitLevel = true;
            if (bm.h > b.h) hitExtreme = true;
            if (bm.c > s.price) hitCloseBreak = true;
          } else {
            if (bm.l < s.price) hitLevel = true;
            if (bm.l < b.l) hitExtreme = true;
            if (bm.c < s.price) hitCloseBreak = true;
          }
        }
        ev.reattackLevel10d = hitLevel;
        ev.reattackExtreme10d = hitExtreme;
        ev.closeBreakLevel10d = hitCloseBreak;
      }

      for (const h of BACKTEST_HORIZONS) {
        if (t + h < n) {
          const rawRet = ((confirmed[t + h].c - b.c) / b.c) * 100;
          // 継続方向: BSL は上昇 (+rawRet)、SSL は下落 (-rawRet)
          const cont = isBsl ? rawRet : -rawRet;
          ev.contReturns[h] = cont;
          ev.revReturns[h] = -cont;
        }
      }
    }

    events.push(ev);
  }
  return events;
}

/**
 * 同日同方向に複数スイングがスイープされた場合の重複排除（最も直近のスイング1件のみ採用）
 */
export function deduplicateA4ByDay(events) {
  const map = new Map();
  for (const ev of events) {
    const key = `${ev.type}:${ev.sweepIdx}`;
    const prev = map.get(key);
    if (!prev || ev.swingIdx > prev.swingIdx) {
      map.set(key, ev);
    }
  }
  return [...map.values()].sort((a, b) => a.sweepIdx - b.sweepIdx || a.type.localeCompare(b.type));
}

export function summarizeA4Group(events, periodBaselines) {
  const full10 = events.filter(e => e.hasFull10d);
  const censored10 = events.length - full10.length;
  const r1Hits = full10.filter(e => e.reattackLevel10d).length;
  const r3Hits = full10.filter(e => e.reattackExtreme10d).length;
  const r4Hits = full10.filter(e => e.closeBreakLevel10d).length;

  const inside10 = full10.filter(e => e.closedInside);
  const r2Hits = inside10.filter(e => e.reattackLevel10d).length;
  const r2CloseHits = inside10.filter(e => e.closeBreakLevel10d).length;
  const closedInsideRate = events.length > 0 ? (events.filter(e => e.closedInside).length / events.length) * 100 : null;

  const contStats = summarizeHorizonReturns(events, (e, h) => e.contReturns[h]);
  const revStats = summarizeHorizonReturns(events, (e, h) => e.revReturns[h]);

  const weightedContBase = computeRegimeWeightedBaseline(
    events,
    periodBaselines,
    e => (e.type === 'BSL' ? 'bull' : 'bear')
  );
  const weightedRevBase = computeRegimeWeightedBaseline(
    events,
    periodBaselines,
    e => (e.type === 'BSL' ? 'bear' : 'bull')
  );

  const byRegime = {};
  for (const rk of ['uptrend', 'downtrend']) {
    const rEv = events.filter(e => e.regime === rk);
    const rFull10 = rEv.filter(e => e.hasFull10d);
    const rInside10 = rFull10.filter(e => e.closedInside);
    byRegime[rk] = {
      n: rEv.length,
      lowN: rEv.length < MIN_SAMPLE_N,
      n10: rFull10.length,
      r1Rate: rFull10.length > 0 ? (rFull10.filter(e => e.reattackLevel10d).length / rFull10.length) * 100 : null,
      r2N: rInside10.length,
      r2Rate: rInside10.length > 0 ? (rInside10.filter(e => e.reattackLevel10d).length / rInside10.length) * 100 : null,
      r3Rate: rFull10.length > 0 ? (rFull10.filter(e => e.reattackExtreme10d).length / rFull10.length) * 100 : null,
      contStats: summarizeHorizonReturns(rEv, (e, h) => e.contReturns[h]),
      revStats: summarizeHorizonReturns(rEv, (e, h) => e.revReturns[h])
    };
  }

  return {
    total: events.length,
    lowN: events.length < MIN_SAMPLE_N,
    evaluated10d: full10.length,
    censored10d: censored10,
    closedInsideRate,
    r1Rate: full10.length > 0 ? (r1Hits / full10.length) * 100 : null,
    r2N: inside10.length,
    r2LowN: inside10.length < MIN_SAMPLE_N,
    r2Rate: inside10.length > 0 ? (r2Hits / inside10.length) * 100 : null,
    r2CloseRate: inside10.length > 0 ? (r2CloseHits / inside10.length) * 100 : null,
    r3Rate: full10.length > 0 ? (r3Hits / full10.length) * 100 : null,
    r4Rate: full10.length > 0 ? (r4Hits / full10.length) * 100 : null,
    contStats,
    revStats,
    weightedContBase,
    weightedRevBase,
    byRegime
  };
}

/**
 * 先読み防止テスト:
 * 2021-12-31 でデータを切断しても、それ以前の A3 形成イベントおよび A4 スイープイベント（深さ・帯域含む）が
 * 全期間データ実行結果と 100% 一致することを機械検証する。
 */
export function verifyNoLookahead(confirmed) {
  const cutIdx = confirmed.findIndex(b => b.date > EXPLORE_END);
  const trunc = confirmed.slice(0, cutIdx);

  const { atr14: fullAtr } = computeAtr14(confirmed);
  const { atr14: truncAtr } = computeAtr14(trunc);
  const fullReg = classifyRegimes(confirmed, 200);
  const truncReg = classifyRegimes(trunc, 200);

  // A3 先読み防止チェック（全4バリアント）
  for (const v of A3_VARIANTS) {
    const fullEv = buildA3Events(confirmed, fullAtr, fullReg, v, { requireIntact: true, evalForward: false })
      .filter(e => e.formIdx < cutIdx);
    const truncEv = buildA3Events(trunc, truncAtr, truncReg, v, { requireIntact: true, evalForward: false });
    if (fullEv.length !== truncEv.length) {
      throw new Error(`A3 lookahead count mismatch (${v.id}): full=${fullEv.length}, trunc=${truncEv.length}`);
    }
    for (let i = 0; i < fullEv.length; i++) {
      const a = fullEv[i];
      const b = truncEv[i];
      if (
        a.swingIdx !== b.swingIdx ||
        a.formIdx !== b.formIdx ||
        a.swingType !== b.swingType ||
        a.isEq !== b.isEq ||
        a.poolPrice !== b.poolPrice ||
        a.regime !== b.regime
      ) {
        throw new Error(`A3 lookahead mismatch (${v.id}) at #${i}`);
      }
    }
  }

  // A4 先読み防止チェック（全3バリアント）
  const fullA4 = buildA4Events(confirmed, fullAtr, fullReg, { evalForward: false })
    .filter(e => e.sweepIdx < cutIdx);
  const truncA4 = buildA4Events(trunc, truncAtr, truncReg, { evalForward: false });
  if (fullA4.length !== truncA4.length) {
    throw new Error(`A4 lookahead count mismatch: full=${fullA4.length}, trunc=${truncA4.length}`);
  }
  for (let i = 0; i < fullA4.length; i++) {
    const a = fullA4[i];
    const b = truncA4[i];
    if (
      a.swingIdx !== b.swingIdx ||
      a.sweepIdx !== b.sweepIdx ||
      a.type !== b.type ||
      a.initDepth !== b.initDepth ||
      a.depthPct !== b.depthPct ||
      a.depthAtr !== b.depthAtr ||
      a.regime !== b.regime
    ) {
      throw new Error(`A4 lookahead mismatch at #${i}`);
    }
    for (const v of A4_VARIANTS) {
      if (v.classify(a) !== v.classify(b)) {
        throw new Error(`A4 band lookahead mismatch (${v.id}) at #${i}`);
      }
    }
  }

  return {
    cutIdx,
    cutDate: trunc[trunc.length - 1].date,
    a3VariantsChecked: A3_VARIANTS.length,
    a4EventsChecked: truncA4.length
  };
}

// ==================== 出力整形ヘルパー ====================

function fmtPct(v, digits = 1) {
  return Number.isFinite(v) ? `${v.toFixed(digits)}%` : 'N/A';
}

function fmtSigned(v, digits = 2) {
  if (!Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

function fmtFlag(lowN) {
  return lowN ? ' [n<30:判定不能]' : '';
}

function fmtHStats(st) {
  if (!st || st.n === 0) return 'N/A';
  return `${fmtPct(st.hitRate)} (avg ${fmtSigned(st.mean)} / med ${fmtSigned(st.median)}, n=${st.n}${st.lowN ? '*' : ''})`;
}

// ==================== メイン実行 ====================

export function runA3A4Analysis() {
  const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const { confirmed, hasProvisional } = filterConfirmedBars(raw.data);

  // 0. 前提再現確認 & 先読み防止確認
  const equiv = verifyBaseEquivalence(confirmed);
  const noLookahead = verifyNoLookahead(confirmed);
  const { atr14 } = computeAtr14(confirmed);
  const regimes = classifyRegimes(confirmed, 200);
  const marketBaselines = computeMarketBaselines(confirmed, regimes);

  // ATR14 / 価格比 の期間分布（探索期 vs 検証期）
  const atrPctByPeriod = { explore: [], validate: [] };
  for (let t = 0; t < confirmed.length; t++) {
    if (!Number.isFinite(atr14[t])) continue;
    const p = classifyPeriod(confirmed[t].date);
    if (atrPctByPeriod[p]) {
      atrPctByPeriod[p].push((atr14[t] / confirmed[t].c) * 100);
    }
  }

  // A3 実行（主: requireIntact=true / 参考: requireIntact=false）
  const a3Intact = {};
  const a3Raw = {};
  for (const v of A3_VARIANTS) {
    const evIntact = buildA3Events(confirmed, atr14, regimes, v, { requireIntact: true });
    const evRaw = buildA3Events(confirmed, atr14, regimes, v, { requireIntact: false });

    const pack = (evs) => {
      const res = {};
      for (const p of ['all', 'explore', 'validate']) {
        const pEv = p === 'all' ? evs : evs.filter(e => e.period === p);
        const pb = marketBaselines[p];
        res[p] = {
          eqAll: summarizeA3Group(pEv.filter(e => e.isEq), pb),
          eqh: summarizeA3Group(pEv.filter(e => e.isEq && e.swingType === 'BSL'), pb),
          eql: summarizeA3Group(pEv.filter(e => e.isEq && e.swingType === 'SSL'), pb),
          soloAll: summarizeA3Group(pEv.filter(e => !e.isEq), pb),
          soloBsl: summarizeA3Group(pEv.filter(e => !e.isEq && e.swingType === 'BSL'), pb),
          soloSsl: summarizeA3Group(pEv.filter(e => !e.isEq && e.swingType === 'SSL'), pb),
          allSwings: summarizeA3Group(pEv, pb),
          allBsl: summarizeA3Group(pEv.filter(e => e.swingType === 'BSL'), pb),
          allSsl: summarizeA3Group(pEv.filter(e => e.swingType === 'SSL'), pb)
        };
      }
      return res;
    };

    a3Intact[v.id] = pack(evIntact);
    a3Raw[v.id] = pack(evRaw);
  }

  // A4 実行（主: 全スイングスイープ / 参考: 日次重複排除）
  const a4AllEvents = buildA4Events(confirmed, atr14, regimes);
  const a4DedupEvents = deduplicateA4ByDay(a4AllEvents);

  const runA4Set = (evs) => {
    const out = { baseline: {}, variants: {} };
    for (const p of ['all', 'explore', 'validate']) {
      const pEv = p === 'all' ? evs : evs.filter(e => e.period === p);
      const pb = marketBaselines[p];
      out.baseline[p] = {
        all: summarizeA4Group(pEv, pb),
        bsl: summarizeA4Group(pEv.filter(e => e.type === 'BSL'), pb),
        ssl: summarizeA4Group(pEv.filter(e => e.type === 'SSL'), pb)
      };
    }
    for (const v of A4_VARIANTS) {
      out.variants[v.id] = {};
      for (const p of ['all', 'explore', 'validate']) {
        const pEv = p === 'all' ? evs : evs.filter(e => e.period === p);
        const pb = marketBaselines[p];
        const bandOut = {};
        let excludedAtr = 0;
        for (const ev of pEv) {
          if (v.classify(ev) === null) excludedAtr++;
        }
        for (const band of v.bands) {
          const bEv = pEv.filter(e => v.classify(e) === band);
          bandOut[band] = {
            all: summarizeA4Group(bEv, pb),
            bsl: summarizeA4Group(bEv.filter(e => e.type === 'BSL'), pb),
            ssl: summarizeA4Group(bEv.filter(e => e.type === 'SSL'), pb)
          };
        }
        out.variants[v.id][p] = { excludedAtr, bands: bandOut };
      }
    }
    return out;
  };

  const a4Main = runA4Set(a4AllEvents);
  const a4Dedup = runA4Set(a4DedupEvents);

  return {
    meta: {
      hasProvisional,
      equiv,
      noLookahead,
      atrPctStats: {
        explore: {
          n: atrPctByPeriod.explore.length,
          mean: mean(atrPctByPeriod.explore),
          median: median(atrPctByPeriod.explore),
          q25Atr025: mean(atrPctByPeriod.explore) * 0.25
        },
        validate: {
          n: atrPctByPeriod.validate.length,
          mean: mean(atrPctByPeriod.validate),
          median: median(atrPctByPeriod.validate),
          q25Atr025: mean(atrPctByPeriod.validate) * 0.25
        }
      }
    },
    marketBaselines,
    a3Intact,
    a3Raw,
    a4Main,
    a4Dedup
  };
}

function printReportToConsole(res) {
  const { meta, marketBaselines, a3Intact, a3Raw, a4Main, a4Dedup } = res;
  const eq = meta.equiv;
  console.log('======================================================================');
  console.log('0. 前提再現確認 & 先読み防止検証');
  console.log('======================================================================');
  console.log(`確定足: ${eq.confirmedCount}本 (${eq.startDate}〜${eq.endDate}, provisional除外=${meta.hasProvisional})`);
  console.log(`分割: 探索期 ${eq.exploreBars}本 (${EXPLORE_START}〜${EXPLORE_END}) / 検証期 ${eq.validateBars}本 (${VALIDATE_START}〜${VALIDATE_END})`);
  console.log(`全期間 detectSwings照合 OK: 計${eq.fullSwings}件 (BSL=${eq.fullBsl}, SSL=${eq.fullSsl} / swept BSL=${eq.fullSweptBsl}, SSL=${eq.fullSweptSsl} / 全期間通算isShallow BSL=${eq.fullShallowBsl}, SSL=${eq.fullShallowSsl})`);
  console.log(`全期間 detectEqualPools照合 OK: 計${eq.fullEqPools}件 (EQH=${eq.fullEqh}, EQL=${eq.fullEql})`);
  console.log(`探索期末 (${EXPLORE_END}) スライス照合 OK: Swings=${eq.exploreEndSwings}, EQPools=${eq.exploreEndEqPools}`);
  console.log(`初回スイープ日 逐次照合 OK: サンプル${eq.checkedSweepDays}件すべて sweepDepth・isShallow 完全一致`);
  console.log(`先読み防止テスト OK (切断日=${meta.noLookahead.cutDate}): A3 ${meta.noLookahead.a3VariantsChecked}バリアント / A4 ${meta.noLookahead.a4EventsChecked}件 完全一致`);
  console.log(`ATR14/終値 平均(中央値): 探索期 ${fmtPct(meta.atrPctStats.explore.mean, 2)} (${fmtPct(meta.atrPctStats.explore.median, 2)}) [0.25×ATR≈${fmtPct(meta.atrPctStats.explore.q25Atr025, 2)}] / 検証期 ${fmtPct(meta.atrPctStats.validate.mean, 2)} (${fmtPct(meta.atrPctStats.validate.median, 2)}) [0.25×ATR≈${fmtPct(meta.atrPctStats.validate.q25Atr025, 2)}]`);

  console.log('\n======================================================================');
  console.log('市場ベースライン（無条件 & 200日SMAレジーム別）');
  console.log('======================================================================');
  for (const p of ['explore', 'validate', 'all']) {
    console.log(`\n--- 期間: ${p} ---`);
    for (const rk of ['all', 'uptrend', 'downtrend', 'unclassified']) {
      const b = marketBaselines[p][rk];
      console.log(`  [${rk}] days=${b.days}`);
      console.log(`    Bull: 1d=${fmtHStats(b.bull[1])} | 3d=${fmtHStats(b.bull[3])} | 5d=${fmtHStats(b.bull[5])}`);
      console.log(`    Bear: 1d=${fmtHStats(b.bear[1])} | 3d=${fmtHStats(b.bear[3])} | 5d=${fmtHStats(b.bear[5])}`);
    }
  }

  console.log('\n======================================================================');
  console.log('A3: Equal High/Low 閾値分析（主評価: 未消化EQプール）');
  console.log('======================================================================');
  for (const p of ['explore', 'validate']) {
    console.log(`\n### A3 [${p.toUpperCase()}] 未消化EQプール vs 単独スイング`);
    const baseAll = a3Intact.Base[p];
    console.log(`  [参照: 全スイング合算] n20=${baseAll.allSwings.evaluated20d}, 到達=${fmtPct(baseAll.allSwings.reachRate)} (中央値${baseAll.allSwings.medDaysToHit}日), 消滅=${fmtPct(baseAll.allSwings.expireRate)}, 到達後5d反転=${fmtHStats(baseAll.allSwings.revStats[5])}`);
    console.log(`    BSL全: n20=${baseAll.allBsl.evaluated20d}, 到達=${fmtPct(baseAll.allBsl.reachRate)}, 5d反転=${fmtHStats(baseAll.allBsl.revStats[5])}`);
    console.log(`    SSL全: n20=${baseAll.allSsl.evaluated20d}, 到達=${fmtPct(baseAll.allSsl.reachRate)}, 5d反転=${fmtHStats(baseAll.allSsl.revStats[5])}`);

    for (const v of A3_VARIANTS) {
      const d = a3Intact[v.id][p];
      console.log(`\n  Variant ${v.id} (${v.label}):`);
      for (const [lbl, g] of [
        ['EQ合算', d.eqAll],
        ['EQH', d.eqh],
        ['EQL', d.eql],
        ['単独合算', d.soloAll],
        ['単独BSL', d.soloBsl],
        ['単独SSL', d.soloSsl]
      ]) {
        console.log(
          `    ${lbl.padEnd(7)} | n20=${String(g.evaluated20d).padStart(3)}(cen=${g.censored20d})${fmtFlag(g.lowNFormed)} | 到達=${fmtPct(g.reachRate)} (消滅=${fmtPct(g.expireRate)}, med=${g.medDaysToHit ?? '-'}d, 終値反落=${fmtPct(g.closeInsideRate)}) | 1d=${fmtHStats(g.revStats[1])} | 3d=${fmtHStats(g.revStats[3])} | 5d=${fmtHStats(g.revStats[5])} | 到達x5d反=${fmtPct(g.jointReachRev5Rate)} | 同Reg5dBase=${fmtPct(g.weightedRegimeBase[5].hitRate)}(${fmtSigned(g.weightedRegimeBase[5].mean)})`
        );
      }
      // レジーム別（EQ合算 / EQH / EQL）
      for (const [lbl, g] of [['EQH', d.eqh], ['EQL', d.eql]]) {
        for (const rk of ['uptrend', 'downtrend']) {
          const rg = g.byRegime[rk];
          console.log(
            `      [${lbl} ${rk}] formN=${rg.formedN}${rg.formedLowN ? '*' : ''}, reach=${fmtPct(rg.reachRate)} | rev5d=${fmtHStats(rg.revAtHit[5])}`
          );
        }
      }
    }
  }

  console.log('\n### A3 参考: 現行 detectEqualPools そのまま（未消化条件なし）');
  for (const p of ['explore', 'validate']) {
    console.log(`  --- ${p.toUpperCase()} ---`);
    for (const v of A3_VARIANTS) {
      const d = a3Raw[v.id][p];
      console.log(
        `    ${v.id.padEnd(6)} | EQ合算 n20=${d.eqAll.evaluated20d}, 到達=${fmtPct(d.eqAll.reachRate)}, 5d反=${fmtHStats(d.eqAll.revStats[5])} | 単独 n20=${d.soloAll.evaluated20d}, 到達=${fmtPct(d.soloAll.reachRate)}, 5d反=${fmtHStats(d.soloAll.revStats[5])}`
      );
    }
  }

  console.log('\n======================================================================');
  console.log('A4: Shallow Run 深さ基準分析（主評価: 全スイング・スイープ）');
  console.log('======================================================================');
  const printA4Block = (title, dataset) => {
    console.log(`\n### ${title}`);
    for (const p of ['explore', 'validate']) {
      console.log(`\n  --- ${p.toUpperCase()} ---`);
      const bl = dataset.baseline[p];
      for (const [lbl, g] of [['全スイープ(合算)', bl.all], ['全BSLスイープ', bl.bsl], ['全SSLスイープ', bl.ssl]]) {
        console.log(
          `  [BASE] ${lbl.padEnd(14)} | n=${g.total}(10d=${g.evaluated10d}) | 終値内戻=${fmtPct(g.closedInsideRate)} | R1水準再=${fmtPct(g.r1Rate)} | R2内戻後再=${fmtPct(g.r2Rate)}(n=${g.r2N}${g.r2LowN ? '*' : ''}) | R3当日高安抜=${fmtPct(g.r3Rate)} | R4終値抜=${fmtPct(g.r4Rate)} | 継続5d=${fmtHStats(g.contStats[5])} | 反転5d=${fmtHStats(g.revStats[5])}`
        );
      }

      for (const v of A4_VARIANTS) {
        const vd = dataset.variants[v.id][p];
        console.log(`\n  Variant ${v.id} (${v.label})${vd.excludedAtr ? ` [ATR未算出除外=${vd.excludedAtr}]` : ''}:`);
        for (const band of v.bands) {
          for (const [sub, g] of [
            ['合算', vd.bands[band].all],
            ['BSL', vd.bands[band].bsl],
            ['SSL', vd.bands[band].ssl]
          ]) {
            console.log(
              `    ${(v.bandLabels[band] + ' ' + sub).padEnd(24)} | n=${String(g.total).padStart(3)}${g.lowN ? '*' : ' '} | 内戻=${fmtPct(g.closedInsideRate)} | R1=${fmtPct(g.r1Rate)} | R2=${fmtPct(g.r2Rate)}(n=${g.r2N}${g.r2LowN ? '*' : ''}) | R3=${fmtPct(g.r3Rate)} | R4=${fmtPct(g.r4Rate)} | 継1d=${fmtPct(g.contStats[1].hitRate)}(${fmtSigned(g.contStats[1].mean)}/${fmtSigned(g.contStats[1].median)}) 3d=${fmtPct(g.contStats[3].hitRate)}(${fmtSigned(g.contStats[3].mean)}/${fmtSigned(g.contStats[3].median)}) 5d=${fmtHStats(g.contStats[5])} | 反5d=${fmtHStats(g.revStats[5])} | 同Reg継5d=${fmtPct(g.weightedContBase[5].hitRate)}(${fmtSigned(g.weightedContBase[5].mean)})`
            );
          }
          // レジーム別（合算のみ）
          for (const rk of ['uptrend', 'downtrend']) {
            const rg = vd.bands[band].all.byRegime[rk];
            console.log(
              `      [${band} ${rk}] n=${rg.n}${rg.lowN ? '*' : ''}, R1=${fmtPct(rg.r1Rate)}, R2=${fmtPct(rg.r2Rate)}(n=${rg.r2N}), R3=${fmtPct(rg.r3Rate)}, 継5d=${fmtHStats(rg.contStats[5])}, 反5d=${fmtHStats(rg.revStats[5])}`
            );
          }
        }
      }
    }
  };

  printA4Block('A4 主評価（全スイング・スイープ単位）', a4Main);
  printA4Block('A4 参考感度（同日同方向 重複排除・最新スイングのみ）', a4Dedup);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const res = runA3A4Analysis();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    printReportToConsole(res);
  }
}
