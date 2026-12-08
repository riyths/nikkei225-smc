import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeSMC,
  filterConfirmedBars
} from '../js/smc_engine.js';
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

export const VARIANT_IDS = ['CE-D-Base', 'CE-D-V1', 'CE-D-V2'];
export const VARIANT_META = {
  'CE-D-Base': {
    id: 'CE-D-Base',
    short: 'Base',
    label: 'CE-D-Base（現行：CE切替＋1.5%マージンあり）'
  },
  'CE-D-V1': {
    id: 'CE-D-V1',
    short: 'V1',
    label: 'CE-D-V1（吸引±8を0化・CE超∓12と全埋め±10維持）'
  },
  'CE-D-V2': {
    id: 'CE-D-V2',
    short: 'V2',
    label: 'CE-D-V2（CE切替全廃・純ゾーン内すべて順符号∓12・マージン0）'
  }
};

export const ABS_STRATA = [
  { key: '0', label: '0（判定なし）', test: a => a === 0 },
  { key: '1-19', label: '1–19', test: a => a >= 1 && a <= 19 },
  { key: '20-39', label: '20–39', test: a => a >= 20 && a <= 39 },
  { key: '40-59', label: '40–59', test: a => a >= 40 && a <= 59 },
  { key: '60+', label: '60+', test: a => a >= 60 }
];

export const LABEL_STRATA = [
  { key: 'neutral', label: 'Neutral (|score| ≤ 15)', test: a => a <= 15 },
  { key: 'mild', label: 'Bullish/Bearish (16–44)', test: a => a >= 16 && a <= 44 },
  { key: 'strong', label: 'Strong (45+)', test: a => a >= 45 }
];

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

export function signOf(x) {
  if (x > 0) return 1;
  if (x < 0) return -1;
  return 0;
}

/**
 * Component 2 の IR 部分（全バリアント共通・js/smc_engine.js L762-779 と完全同一）
 */
export function computeIrPart(recentBearIr, recentBullIr, curPrice) {
  let score = 0;
  if (recentBearIr) {
    if (!recentBearIr.broken && curPrice <= recentBearIr.price) {
      score -= 18;
    } else if (curPrice > recentBearIr.price) {
      score += 18;
    }
  }
  if (recentBullIr) {
    if (!recentBullIr.broken && curPrice >= recentBullIr.price) {
      score += 18;
    } else if (curPrice < recentBullIr.price) {
      score -= 18;
    }
  }
  return score;
}

/**
 * FVG の現在価格位置タグ（差分要因の分解用）
 */
export function classifyBullFvgPos(fvg, curPrice) {
  if (!fvg) return 'none';
  if (curPrice <= fvg.bottom) return 'full_fill';
  if (curPrice <= fvg.ce) return 'zone_deep';
  if (curPrice <= fvg.top) return 'zone_shallow';
  if (curPrice <= fvg.top * 1.015) return 'margin_1_5pct';
  return 'outside';
}

export function classifyBearFvgPos(fvg, curPrice) {
  if (!fvg) return 'none';
  if (curPrice >= fvg.top) return 'full_fill';
  if (curPrice >= fvg.ce) return 'zone_deep';
  if (curPrice >= fvg.bottom) return 'zone_shallow';
  if (curPrice >= fvg.bottom * 0.985) return 'margin_1_5pct';
  return 'outside';
}

/**
 * Component 2 の FVG 部分（バリアント別・事前固定定義）
 */
export function computeFvgPart(activeUnfilledBullFvg, activeUnfilledBearFvg, curPrice, variantId) {
  let bullScore = 0;
  let bearScore = 0;

  if (variantId === 'CE-D-Base') {
    if (activeUnfilledBullFvg) {
      if (curPrice > activeUnfilledBullFvg.bottom && curPrice <= activeUnfilledBullFvg.top * 1.015) {
        bullScore = curPrice > activeUnfilledBullFvg.ce ? -8 : 12;
      } else if (curPrice <= activeUnfilledBullFvg.bottom) {
        bullScore = 10;
      }
    }
    if (activeUnfilledBearFvg) {
      if (curPrice < activeUnfilledBearFvg.top && curPrice >= activeUnfilledBearFvg.bottom * 0.985) {
        bearScore = curPrice < activeUnfilledBearFvg.ce ? 8 : -12;
      } else if (curPrice >= activeUnfilledBearFvg.top) {
        bearScore = -10;
      }
    }
  } else if (variantId === 'CE-D-V1') {
    if (activeUnfilledBullFvg) {
      if (curPrice > activeUnfilledBullFvg.bottom && curPrice <= activeUnfilledBullFvg.top * 1.015) {
        bullScore = curPrice > activeUnfilledBullFvg.ce ? 0 : 12;
      } else if (curPrice <= activeUnfilledBullFvg.bottom) {
        bullScore = 10;
      }
    }
    if (activeUnfilledBearFvg) {
      if (curPrice < activeUnfilledBearFvg.top && curPrice >= activeUnfilledBearFvg.bottom * 0.985) {
        bearScore = curPrice < activeUnfilledBearFvg.ce ? 0 : -12;
      } else if (curPrice >= activeUnfilledBearFvg.top) {
        bearScore = -10;
      }
    }
  } else if (variantId === 'CE-D-V2') {
    if (activeUnfilledBullFvg) {
      if (curPrice > activeUnfilledBullFvg.bottom && curPrice <= activeUnfilledBullFvg.top) {
        bullScore = 12;
      } else if (curPrice <= activeUnfilledBullFvg.bottom) {
        bullScore = 10;
      }
    }
    if (activeUnfilledBearFvg) {
      if (curPrice >= activeUnfilledBearFvg.bottom && curPrice < activeUnfilledBearFvg.top) {
        bearScore = -12;
      } else if (curPrice >= activeUnfilledBearFvg.top) {
        bearScore = -10;
      }
    }
  } else {
    throw new Error(`Unknown variant: ${variantId}`);
  }

  return { bullScore, bearScore, total: bullScore + bearScore };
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
 * 全営業日 t = 0..n-1 に対し本番 analyzeSMC(confirmed.slice(0, t + 1)) を実行し、
 * Component 内訳と各バリアント再構成スコアを算出する（先読みなし・本命方式）。
 */
export function buildDailySeries(confirmed, regimes) {
  const t0 = performance.now();
  const n = confirmed.length;
  const rows = [];

  let comp2MismatchCount = 0;
  let biasMismatchCount = 0;
  const mismatchSamples = [];

  for (let t = 0; t < n; t++) {
    const slice = confirmed.slice(0, t + 1);
    const smc = analyzeSMC(slice);
    const b = confirmed[t];
    const forwardRaw = {};
    for (const h of BACKTEST_HORIZONS) {
      forwardRaw[h] = t + h < n ? ((confirmed[t + h].c - b.c) / b.c) * 100 : null;
    }

    const hasComponents = Array.isArray(smc.bias?.components) && smc.bias.components.length === 4;
    const comp1 = hasComponents ? smc.bias.components[0].score : 0;
    const prodComp2 = hasComponents ? smc.bias.components[1].score : 0;
    const comp3 = hasComponents ? smc.bias.components[2].score : 0;
    const comp4 = hasComponents ? smc.bias.components[3].score : 0;
    const prodBias = smc.bias?.score ?? 0;

    const irScore = hasComponents
      ? computeIrPart(smc.recentBearIr, smc.recentBullIr, smc.curPrice)
      : 0;

    const variants = {};
    for (const vid of VARIANT_IDS) {
      const fvg = hasComponents
        ? computeFvgPart(smc.activeUnfilledBullFvg, smc.activeUnfilledBearFvg, smc.curPrice, vid)
        : { bullScore: 0, bearScore: 0, total: 0 };
      const rawComp2 = irScore + fvg.total;
      const comp2 = hasComponents ? clamp(Math.round(rawComp2), -30, 30) : 0;
      const bias = hasComponents ? clamp(comp1 + comp2 + comp3 + comp4, -100, 100) : 0;
      variants[vid] = {
        fvgBull: fvg.bullScore,
        fvgBear: fvg.bearScore,
        fvgTotal: fvg.total,
        rawComp2,
        comp2Clamped: rawComp2 !== comp2,
        comp2,
        bias,
        sign: signOf(bias)
      };
    }

    if (variants['CE-D-Base'].comp2 !== prodComp2) {
      comp2MismatchCount++;
      if (mismatchSamples.length < 10) {
        mismatchSamples.push({ type: 'comp2', t, date: b.date, prod: prodComp2, recon: variants['CE-D-Base'].comp2 });
      }
    }
    if (variants['CE-D-Base'].bias !== prodBias) {
      biasMismatchCount++;
      if (mismatchSamples.length < 10) {
        mismatchSamples.push({ type: 'bias', t, date: b.date, prod: prodBias, recon: variants['CE-D-Base'].bias });
      }
    }

    rows.push({
      t,
      date: b.date,
      close: b.c,
      curPrice: smc.curPrice,
      period: classifyPeriod(b.date),
      regime: regimes[t].regime,
      hasComponents,
      comp1,
      prodComp2,
      comp3,
      comp4,
      prodBias,
      irScore,
      bullFvgPos: classifyBullFvgPos(smc.activeUnfilledBullFvg, smc.curPrice),
      bearFvgPos: classifyBearFvgPos(smc.activeUnfilledBearFvg, smc.curPrice),
      hasBullFvg: Boolean(smc.activeUnfilledBullFvg),
      hasBearFvg: Boolean(smc.activeUnfilledBearFvg),
      hasBearIr: Boolean(smc.recentBearIr),
      hasBullIr: Boolean(smc.recentBullIr),
      variants,
      forwardRaw
    });
  }

  return {
    rows,
    elapsedMs: performance.now() - t0,
    reconciliation: {
      totalDays: n,
      comp2MismatchCount,
      biasMismatchCount,
      mismatchSamples,
      ok: comp2MismatchCount === 0 && biasMismatchCount === 0
    }
  };
}

/**
 * 探索期末（2021-12-30）切断による先読み防止検証 & 最新日照合
 */
export function verifyPrerequisites(rawBars, confirmed, regimes, fullRows) {
  // 1. 最新日照合（analyzeSMC(rawBars) と fullRows 末尾が完全一致）
  const prodLatest = analyzeSMC(rawBars);
  const lastRow = fullRows[fullRows.length - 1];
  const latestOk =
    prodLatest.latestConfirmedDate === lastRow.date &&
    prodLatest.curPrice === lastRow.curPrice &&
    prodLatest.bias.score === lastRow.prodBias &&
    prodLatest.bias.components[0].score === lastRow.comp1 &&
    prodLatest.bias.components[1].score === lastRow.prodComp2 &&
    prodLatest.bias.components[2].score === lastRow.comp3 &&
    prodLatest.bias.components[3].score === lastRow.comp4;

  // 2. 探索期末切断による先読み防止テスト
  const t0 = performance.now();
  const exploreConfirmed = confirmed.filter(b => b.date <= EXPLORE_END);
  const exploreRegimes = classifyRegimes(exploreConfirmed, 200);
  const exploreRun = buildDailySeries(exploreConfirmed, exploreRegimes);

  let lookaheadMismatches = 0;
  for (let i = 0; i < exploreConfirmed.length; i++) {
    const a = fullRows[i];
    const b = exploreRun.rows[i];
    const same =
      a.date === b.date &&
      a.curPrice === b.curPrice &&
      a.regime === b.regime &&
      a.comp1 === b.comp1 &&
      a.prodComp2 === b.prodComp2 &&
      a.comp3 === b.comp3 &&
      a.comp4 === b.comp4 &&
      a.prodBias === b.prodBias &&
      a.irScore === b.irScore &&
      a.bullFvgPos === b.bullFvgPos &&
      a.bearFvgPos === b.bearFvgPos &&
      VARIANT_IDS.every(vid =>
        a.variants[vid].comp2 === b.variants[vid].comp2 &&
        a.variants[vid].bias === b.variants[vid].bias
      );
    if (!same) lookaheadMismatches++;
  }

  return {
    latestDate: lastRow.date,
    latestClose: lastRow.close,
    latestProdBias: prodLatest.bias.score,
    latestComponents: prodLatest.bias.components.map(c => c.score),
    latestOk,
    exploreCutCount: exploreConfirmed.length,
    exploreLastDate: exploreConfirmed[exploreConfirmed.length - 1]?.date,
    exploreCutReconcileOk: exploreRun.reconciliation.ok,
    lookaheadMismatches,
    lookaheadOk: lookaheadMismatches === 0 && exploreRun.reconciliation.ok,
    lookaheadElapsedMs: performance.now() - t0
  };
}

/**
 * 行集合に対する方向精度集計（方向調整済み一致率・平均・中央値 + 各種ベースライン超過）
 * - getScore: row => number
 * - filterSign: null (non-zero all) | 1 (bullish only) | -1 (bearish only)
 */
export function evaluateDirectionalSet(rows, getScore, baselinesForPeriod, options = {}) {
  const { filterSign = null, horizons = BACKTEST_HORIZONS } = options;

  let totalDays = 0;
  let zeroDays = 0;
  let bullDays = 0;
  let bearDays = 0;
  const judgedRows = [];

  for (const r of rows) {
    totalDays++;
    const s = getScore(r);
    const sg = signOf(s);
    if (sg === 0) {
      zeroDays++;
      continue;
    }
    if (sg > 0) bullDays++;
    else bearDays++;
    if (filterSign !== null && sg !== filterSign) continue;
    judgedRows.push({ row: r, score: s, sign: sg });
  }

  const horizonStats = {};
  for (const h of horizons) {
    const vals = [];
    let hits = 0;
    let bullN = 0;
    let bearN = 0;
    let wUncondHit = 0;
    let wUncondMean = 0;
    let wUncondMed = 0;
    let wRegHit = 0;
    let wRegMean = 0;
    let wRegMed = 0;

    for (const item of judgedRows) {
      const raw = item.row.forwardRaw[h];
      if (raw === null) continue;
      const adj = item.sign > 0 ? raw : -raw;
      vals.push(adj);
      if (adj > 0) hits++;

      const dirKey = item.sign > 0 ? 'bull' : 'bear';
      if (item.sign > 0) bullN++;
      else bearN++;

      const ub = baselinesForPeriod.all[dirKey][h];
      const rb = baselinesForPeriod[item.row.regime][dirKey][h];
      wUncondHit += ub.hitRate ?? 0;
      wUncondMean += ub.mean ?? 0;
      wUncondMed += ub.median ?? 0;
      wRegHit += rb.hitRate ?? 0;
      wRegMean += rb.mean ?? 0;
      wRegMed += rb.median ?? 0;
    }

    const n = vals.length;
    const hitRate = n > 0 ? (hits / n) * 100 : null;
    const avg = mean(vals);
    const med = median(vals);

    const longBase = baselinesForPeriod.all.bull[h];
    const dirUncondBase = n > 0
      ? { hitRate: wUncondHit / n, mean: wUncondMean / n, median: wUncondMed / n }
      : { hitRate: null, mean: null, median: null };
    const sameRegBase = n > 0
      ? { hitRate: wRegHit / n, mean: wRegMean / n, median: wRegMed / n }
      : { hitRate: null, mean: null, median: null };

    horizonStats[h] = {
      n,
      hits,
      bullN,
      bearN,
      hitRate,
      mean: avg,
      median: med,
      lowN: n < MIN_SAMPLE_N,
      longBase,
      dirUncondBase,
      sameRegBase,
      vsLong: n > 0 ? {
        hitRate: hitRate - longBase.hitRate,
        mean: avg - longBase.mean,
        median: med - longBase.median
      } : null,
      vsDirUncond: n > 0 ? {
        hitRate: hitRate - dirUncondBase.hitRate,
        mean: avg - dirUncondBase.mean,
        median: med - dirUncondBase.median
      } : null,
      vsSameReg: n > 0 ? {
        hitRate: hitRate - sameRegBase.hitRate,
        mean: avg - sameRegBase.mean,
        median: med - sameRegBase.median
      } : null
    };
  }

  return {
    totalDays,
    zeroDays,
    judgedDays: judgedRows.length,
    bullDays,
    bearDays,
    zeroPct: totalDays > 0 ? (zeroDays / totalDays) * 100 : null,
    bullSharePct: judgedRows.length > 0 ? (bullDays / judgedRows.length) * 100 : null,
    horizons: horizonStats
  };
}

/**
 * |score| 層別集計
 */
export function evaluateAbsStrata(rows, variantId, baselinesForPeriod, strataDef = ABS_STRATA) {
  const out = {};
  for (const st of strataDef) {
    const subset = rows.filter(r => st.test(Math.abs(r.variants[variantId].bias)));
    if (st.key === '0') {
      // score === 0 は判定なし（参考として生 5日リターンと全日数のみ記録）
      const rawByH = {};
      for (const h of BACKTEST_HORIZONS) {
        const rawVals = subset.map(r => r.forwardRaw[h]).filter(v => v !== null);
        const upHits = rawVals.filter(v => v > 0).length;
        rawByH[h] = {
          n: rawVals.length,
          upRate: rawVals.length > 0 ? (upHits / rawVals.length) * 100 : null,
          mean: mean(rawVals),
          median: median(rawVals)
        };
      }
      out[st.key] = {
        label: st.label,
        days: subset.length,
        isZero: true,
        rawByH
      };
    } else {
      const ev = evaluateDirectionalSet(subset, r => r.variants[variantId].bias, baselinesForPeriod);
      out[st.key] = {
        label: st.label,
        days: subset.length,
        isZero: false,
        eval: ev
      };
    }
  }
  return out;
}

/**
 * Base との差分分析（スコア変化日・符号変化日・成績の良化/悪化分解）
 */
export function analyzeDiffVsBase(rows, variantId) {
  const comp2Changed = [];
  const biasChanged = [];
  const clampedAbsorbed = [];
  let baseMutualCancelCount = 0;
  let baseMutualCancelMarginMargin = 0;
  let baseMutualCancelShallowMargin = 0;
  let baseMutualCancelShallowShallow = 0;

  const buckets = {
    flip_pos_to_neg: [],
    flip_neg_to_pos: [],
    to_zero_from_pos: [],
    to_zero_from_neg: [],
    from_zero_to_pos: [],
    from_zero_to_neg: []
  };

  const posBreakdown = {};

  for (const r of rows) {
    const base = r.variants['CE-D-Base'];
    const varr = r.variants[variantId];

    const fvgChanged = varr.fvgTotal !== base.fvgTotal;
    const c2Changed = varr.comp2 !== base.comp2;
    const bChanged = varr.bias !== base.bias;

    if (base.fvgBull === -8 && base.fvgBear === 8) {
      baseMutualCancelCount++;
      if (r.bullFvgPos === 'margin_1_5pct' && r.bearFvgPos === 'margin_1_5pct') {
        baseMutualCancelMarginMargin++;
      } else if (r.bullFvgPos === 'zone_shallow' && r.bearFvgPos === 'zone_shallow') {
        baseMutualCancelShallowShallow++;
      } else {
        baseMutualCancelShallowMargin++;
      }
    }

    if (fvgChanged) {
      const key = `bull:${r.bullFvgPos}|bear:${r.bearFvgPos}`;
      if (!posBreakdown[key]) {
        posBreakdown[key] = { count: 0, comp2Changed: 0, biasChanged: 0, signChanged: 0 };
      }
      posBreakdown[key].count++;
      if (c2Changed) posBreakdown[key].comp2Changed++;
      if (bChanged) posBreakdown[key].biasChanged++;
      if (varr.sign !== base.sign) posBreakdown[key].signChanged++;

      if (!c2Changed) clampedAbsorbed.push(r);
    }

    if (c2Changed) comp2Changed.push(r);
    if (bChanged) biasChanged.push(r);

    if (varr.sign !== base.sign) {
      if (base.sign === 1 && varr.sign === -1) buckets.flip_pos_to_neg.push(r);
      else if (base.sign === -1 && varr.sign === 1) buckets.flip_neg_to_pos.push(r);
      else if (base.sign === 1 && varr.sign === 0) buckets.to_zero_from_pos.push(r);
      else if (base.sign === -1 && varr.sign === 0) buckets.to_zero_from_neg.push(r);
      else if (base.sign === 0 && varr.sign === 1) buckets.from_zero_to_pos.push(r);
      else if (base.sign === 0 && varr.sign === -1) buckets.from_zero_to_neg.push(r);
    }
  }

  const allSignChanged = [
    ...buckets.flip_pos_to_neg,
    ...buckets.flip_neg_to_pos,
    ...buckets.to_zero_from_pos,
    ...buckets.to_zero_from_neg,
    ...buckets.from_zero_to_pos,
    ...buckets.from_zero_to_neg
  ].sort((a, b) => a.t - b.t);

  const summarizeBucket = (list, mode) => {
    // mode: 'flip' | 'to_zero' | 'from_zero' | 'all'
    const byH = {};
    for (const h of BACKTEST_HORIZONS) {
      const baseAdj = [];
      const varAdj = [];
      let baseHits = 0;
      let varHits = 0;
      let improvedCount = 0;
      let worsenedCount = 0;
      let tieCount = 0;
      const deltaReturns = []; // effective directional gain (variant - base; 0 for unjudged side)

      for (const r of list) {
        const raw = r.forwardRaw[h];
        if (raw === null) continue;
        const bs = r.variants['CE-D-Base'].sign;
        const vs = r.variants[variantId].sign;

        const bRet = bs !== 0 ? (bs > 0 ? raw : -raw) : null;
        const vRet = vs !== 0 ? (vs > 0 ? raw : -raw) : null;
        const bHit = bRet !== null ? bRet > 0 : null;
        const vHit = vRet !== null ? vRet > 0 : null;

        if (bRet !== null) {
          baseAdj.push(bRet);
          if (bHit) baseHits++;
        }
        if (vRet !== null) {
          varAdj.push(vRet);
          if (vHit) varHits++;
        }

        // 良化・悪化の判定（符号変化1件あたり）:
        // - flip (+↔-): Base不正解&Var正解=良化, Base正解&Var不正解=悪化, raw===0=引き分け
        // - to_zero (非0→0): Base不正解(<=0)を外した=良化（厳密には raw!==0 で Base<0）, Base正解(>0)を外した=悪化
        // - from_zero (0→非0): Var正解(>0)を追加=良化, Var不正解(<0)を追加=悪化
        if (bs !== 0 && vs !== 0) {
          if (vRet > 0 && bRet < 0) improvedCount++;
          else if (vRet < 0 && bRet > 0) worsenedCount++;
          else tieCount++;
          deltaReturns.push(vRet - bRet);
        } else if (bs !== 0 && vs === 0) {
          if (bRet < 0) improvedCount++;
          else if (bRet > 0) worsenedCount++;
          else tieCount++;
          deltaReturns.push(-bRet);
        } else if (bs === 0 && vs !== 0) {
          if (vRet > 0) improvedCount++;
          else if (vRet < 0) worsenedCount++;
          else tieCount++;
          deltaReturns.push(vRet);
        }
      }

      byH[h] = {
        n: list.filter(r => r.forwardRaw[h] !== null).length,
        baseN: baseAdj.length,
        baseHits,
        baseHitRate: baseAdj.length > 0 ? (baseHits / baseAdj.length) * 100 : null,
        baseMean: mean(baseAdj),
        baseMedian: median(baseAdj),
        varN: varAdj.length,
        varHits,
        varHitRate: varAdj.length > 0 ? (varHits / varAdj.length) * 100 : null,
        varMean: mean(varAdj),
        varMedian: median(varAdj),
        improvedCount,
        worsenedCount,
        tieCount,
        netImproved: improvedCount - worsenedCount,
        deltaRetMean: mean(deltaReturns),
        deltaRetMedian: median(deltaReturns)
      };
    }

    return {
      mode,
      count: list.length,
      horizons: byH
    };
  };

  const flips = [...buckets.flip_pos_to_neg, ...buckets.flip_neg_to_pos].sort((a, b) => a.t - b.t);
  const toZero = [...buckets.to_zero_from_pos, ...buckets.to_zero_from_neg].sort((a, b) => a.t - b.t);
  const fromZero = [...buckets.from_zero_to_pos, ...buckets.from_zero_to_neg].sort((a, b) => a.t - b.t);

  const isShallowTrigger = (r) => {
    const base = r.variants['CE-D-Base'];
    const varr = r.variants[variantId];
    const bullDiff = varr.fvgBull !== base.fvgBull;
    const bearDiff = varr.fvgBear !== base.fvgBear;
    return (bullDiff && r.bullFvgPos === 'zone_shallow') || (bearDiff && r.bearFvgPos === 'zone_shallow');
  };
  const signChangedMarginOnly = allSignChanged.filter(r => !isShallowTrigger(r));
  const signChangedShallowInvolved = allSignChanged.filter(r => isShallowTrigger(r));

  return {
    totalDays: rows.length,
    comp2ChangedCount: comp2Changed.length,
    biasChangedCount: biasChanged.length,
    clampedAbsorbedCount: clampedAbsorbed.length,
    baseMutualCancel: {
      total: baseMutualCancelCount,
      marginMargin: baseMutualCancelMarginMargin,
      shallowMargin: baseMutualCancelShallowMargin,
      shallowShallow: baseMutualCancelShallowShallow
    },
    signChangedCount: allSignChanged.length,
    allSignChanged: summarizeBucket(allSignChanged, 'all'),
    signChangedByCause: {
      marginOnly: summarizeBucket(signChangedMarginOnly, 'all'),
      shallowInvolved: summarizeBucket(signChangedShallowInvolved, 'all')
    },
    flips: summarizeBucket(flips, 'flip'),
    toZero: summarizeBucket(toZero, 'to_zero'),
    fromZero: summarizeBucket(fromZero, 'from_zero'),
    detailBuckets: {
      flip_pos_to_neg: summarizeBucket(buckets.flip_pos_to_neg, 'flip'),
      flip_neg_to_pos: summarizeBucket(buckets.flip_neg_to_pos, 'flip'),
      to_zero_from_pos: summarizeBucket(buckets.to_zero_from_pos, 'to_zero'),
      to_zero_from_neg: summarizeBucket(buckets.to_zero_from_neg, 'to_zero'),
      from_zero_to_pos: summarizeBucket(buckets.from_zero_to_pos, 'from_zero'),
      from_zero_to_neg: summarizeBucket(buckets.from_zero_to_neg, 'from_zero')
    },
    posBreakdown,
    flipSamples: flips.map(r => ({
      date: r.date,
      period: r.period,
      regime: r.regime,
      baseComp2: r.variants['CE-D-Base'].comp2,
      varComp2: r.variants[variantId].comp2,
      baseBias: r.variants['CE-D-Base'].bias,
      varBias: r.variants[variantId].bias,
      bullFvgPos: r.bullFvgPos,
      bearFvgPos: r.bearFvgPos,
      raw5d: r.forwardRaw[5]
    }))
  };
}

/**
 * メイン分析実行
 */
export function runAnalysis() {
  const rawJson = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const rawBars = rawJson.data;
  const { confirmed, hasProvisional } = filterConfirmedBars(rawBars);
  const regimes = classifyRegimes(confirmed, 200);
  const baselines = computeMarketBaselines(confirmed, regimes);

  const daily = buildDailySeries(confirmed, regimes);
  if (!daily.reconciliation.ok) {
    throw new Error(
      `再構成照合エラー: comp2Mismatch=${daily.reconciliation.comp2MismatchCount}, biasMismatch=${daily.reconciliation.biasMismatchCount} ` +
      JSON.stringify(daily.reconciliation.mismatchSamples)
    );
  }

  const prereq = verifyPrerequisites(rawBars, confirmed, regimes, daily.rows);
  if (!prereq.latestOk || !prereq.lookaheadOk) {
    throw new Error(`前提・先読み検証失敗: ${JSON.stringify(prereq)}`);
  }

  const periods = ['explore', 'validate', 'all'];
  const rowsByPeriod = {
    explore: daily.rows.filter(r => r.period === 'explore'),
    validate: daily.rows.filter(r => r.period === 'validate'),
    all: daily.rows
  };

  const results = {};
  for (const p of periods) {
    results[p] = {
      days: rowsByPeriod[p].length,
      variants: {},
      diffs: {}
    };
    for (const vid of VARIANT_IDS) {
      const pRows = rowsByPeriod[p];
      const overall = evaluateDirectionalSet(pRows, r => r.variants[vid].bias, baselines[p]);
      const bullOnly = evaluateDirectionalSet(pRows, r => r.variants[vid].bias, baselines[p], { filterSign: 1 });
      const bearOnly = evaluateDirectionalSet(pRows, r => r.variants[vid].bias, baselines[p], { filterSign: -1 });
      const byRegime = {};
      for (const rk of ['uptrend', 'downtrend', 'unclassified']) {
        const regRows = pRows.filter(r => r.regime === rk);
        byRegime[rk] = evaluateDirectionalSet(regRows, r => r.variants[vid].bias, baselines[p]);
      }
      const absStrata = evaluateAbsStrata(pRows, vid, baselines[p], ABS_STRATA);
      const labelStrata = evaluateAbsStrata(pRows, vid, baselines[p], LABEL_STRATA);
      // 現行ダッシュボード非中立閾値 (|score| >= 16)
      const nonNeutral16 = evaluateDirectionalSet(
        pRows.filter(r => Math.abs(r.variants[vid].bias) >= 16),
        r => r.variants[vid].bias,
        baselines[p]
      );

      results[p].variants[vid] = {
        overall,
        bullOnly,
        bearOnly,
        byRegime,
        absStrata,
        labelStrata,
        nonNeutral16
      };
    }
    for (const vid of ['CE-D-V1', 'CE-D-V2']) {
      results[p].diffs[vid] = analyzeDiffVsBase(rowsByPeriod[p], vid);
    }
  }

  // FVG 滞在頻度の基本統計
  const fvgFreq = {};
  for (const p of periods) {
    const pRows = rowsByPeriod[p];
    const countPos = (field) => {
      const c = {};
      for (const r of pRows) c[r[field]] = (c[r[field]] || 0) + 1;
      return c;
    };
    fvgFreq[p] = {
      days: pRows.length,
      bullFvgPos: countPos('bullFvgPos'),
      bearFvgPos: countPos('bearFvgPos')
    };
  }

  return {
    meta: {
      rawBarCount: rawBars.length,
      confirmedCount: confirmed.length,
      firstDate: confirmed[0]?.date,
      lastDate: confirmed[confirmed.length - 1]?.date,
      elapsedMs: daily.elapsedMs
    },
    reconciliation: daily.reconciliation,
    prereq,
    baselines,
    fvgFreq,
    results
  };
}

// ---------- CLI formatting ----------
function fmtPct(v, d = 1) {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(d)}%`;
}
function fmtSigned(v, d = 2, suffix = '%') {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v >= 0 ? '+' : '−';
  return `${sign}${Math.abs(v).toFixed(d)}${suffix}`;
}
function fmtTriple(hStat) {
  if (!hStat || hStat.n === 0) return '—';
  const star = hStat.lowN ? '*' : '';
  return `${fmtPct(hStat.hitRate)}${star} (${fmtSigned(hStat.mean)} / ${fmtSigned(hStat.median)})`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const out = runAnalysis();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log('=== CE スコア改訂（日足 Component 2）検証 ===');
    console.log(
      `確定足: ${out.meta.confirmedCount}本 (${out.meta.firstDate}〜${out.meta.lastDate}) / 実行時間: ${(out.meta.elapsedMs / 1000).toFixed(1)}s`
    );
    console.log(
      `再構成照合: comp2不一致=${out.reconciliation.comp2MismatchCount}, bias不一致=${out.reconciliation.biasMismatchCount} => ${out.reconciliation.ok ? '全2,440日完全一致' : 'NG'}`
    );
    console.log(
      `最新日照合(${out.prereq.latestDate}): prodBias=${out.prereq.latestProdBias} [${out.prereq.latestComponents.join(', ')}] => ${out.prereq.latestOk ? '一致' : 'NG'}`
    );
    console.log(
      `先読み防止(探索期末 ${out.prereq.exploreLastDate} 切断, ${out.prereq.exploreCutCount}日): 不一致=${out.prereq.lookaheadMismatches} => ${out.prereq.lookaheadOk ? '合格' : 'NG'} (${(out.prereq.lookaheadElapsedMs / 1000).toFixed(1)}s)`
    );
    console.log('');

    for (const p of ['explore', 'validate', 'all']) {
      console.log(`--- 期間: ${p} (${out.results[p].days}営業日) ---`);
      const bl = out.baselines[p].all;
      console.log(
        `  無条件ベースライン (Bull/Long): 1d=${fmtTriple(bl.bull[1])} | 3d=${fmtTriple(bl.bull[3])} | 5d=${fmtTriple(bl.bull[5])}`
      );
      for (const vid of VARIANT_IDS) {
        const ov = out.results[p].variants[vid].overall;
        const h5 = ov.horizons[5];
        console.log(
          `  ${vid.padEnd(10)} | 判定=${ov.judgedDays} (0点=${ov.zeroDays}, Bull=${ov.bullDays}/Bear=${ov.bearDays}) | 1d=${fmtTriple(ov.horizons[1])} | 3d=${fmtTriple(ov.horizons[3])} | 5d=${fmtTriple(h5)} | vsDirBase=${fmtSigned(h5.vsDirUncond?.hitRate, 1, 'pt')}/${fmtSigned(h5.vsDirUncond?.mean)}/${fmtSigned(h5.vsDirUncond?.median)} | vsSameReg=${fmtSigned(h5.vsSameReg?.hitRate, 1, 'pt')}/${fmtSigned(h5.vsSameReg?.mean)}/${fmtSigned(h5.vsSameReg?.median)}`
        );
      }
      for (const vid of ['CE-D-V1', 'CE-D-V2']) {
        const d = out.results[p].diffs[vid];
        const s5 = d.allSignChanged.horizons[5];
        const f5 = d.flips.horizons[5];
        const tz5 = d.toZero.horizons[5];
        const fz5 = d.fromZero.horizons[5];
        console.log(
          `  Diff ${vid} vs Base: Comp2変化=${d.comp2ChangedCount}, Bias変化=${d.biasChangedCount}, clamp吸収=${d.clampedAbsorbedCount}, 符号変化=${d.signChangedCount} (反転=${d.flips.count}, →0=${d.toZero.count}, 0→=${d.fromZero.count}) | 5d 良化=${s5.improvedCount}/悪化=${s5.worsenedCount} (純=${s5.netImproved >= 0 ? '+' : ''}${s5.netImproved}, flip=${f5.improvedCount}/${f5.worsenedCount}, →0=${tz5.improvedCount}/${tz5.worsenedCount}, 0→=${fz5.improvedCount}/${fz5.worsenedCount})`
        );
      }
      console.log('');
    }
  }
}
