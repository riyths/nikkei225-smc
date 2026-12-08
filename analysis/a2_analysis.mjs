import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeSMC,
  filterConfirmedBars
} from '../js/smc_engine.js';
import {
  classifyRegimes,
  runBacktest,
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

export const VARIANT_IDS = ['Base', 'V-A2-1', 'V-A2-2', 'V-A2-3'];
export const VARIANT_META = {
  Base: { id: 'Base', anchor: 'monthly', label: 'Base: monthly（前月レンジ・現行）' },
  'V-A2-1': { id: 'V-A2-1', anchor: 'weekly', label: 'V-A2-1: weekly（前週レンジ）' },
  'V-A2-2': { id: 'V-A2-2', anchor: 'swing', label: 'V-A2-2: swing（直近12本高安）' },
  'V-A2-3': { id: 'V-A2-3', anchor: 'monthly+swing', label: 'V-A2-3: monthly×swing 併用（向き一致絞り込み）' }
};

export const BANDS_6 = [
  { key: '0-21', label: '0–21% (<21%)', side: 'discount', contraDir: 'bull', momDir: 'bear', test: pct => pct < 21 },
  { key: '21-38', label: '21–38% (Bull OTE)', side: 'discount', contraDir: 'bull', momDir: 'bear', test: pct => pct >= 21 && pct <= 38 },
  { key: '38-50', label: '38–50%', side: 'discount', contraDir: 'bull', momDir: 'bear', test: pct => pct > 38 && pct < 50 },
  { key: '50-62', label: '50–62%', side: 'premium', contraDir: 'bear', momDir: 'bull', test: pct => pct >= 50 && pct < 62 },
  { key: '62-79', label: '62–79% (Bear OTE)', side: 'premium', contraDir: 'bear', momDir: 'bull', test: pct => pct >= 62 && pct <= 79 },
  { key: '79-100', label: '79–100%+ (>79%)', side: 'premium', contraDir: 'bear', momDir: 'bull', test: pct => pct > 79 }
];

export const BANDS_8 = [
  { key: '<0', label: '<0%（レンジ下抜け）', side: 'discount', contraDir: 'bull', momDir: 'bear', test: pct => pct < 0 },
  { key: '0-21_in', label: '0–21%（レンジ内最深D）', side: 'discount', contraDir: 'bull', momDir: 'bear', test: pct => pct >= 0 && pct < 21 },
  { key: '21-38', label: '21–38%（Bull OTE）', side: 'discount', contraDir: 'bull', momDir: 'bear', test: pct => pct >= 21 && pct <= 38 },
  { key: '38-50', label: '38–50%（浅いD）', side: 'discount', contraDir: 'bull', momDir: 'bear', test: pct => pct > 38 && pct < 50 },
  { key: '50-62', label: '50–62%（浅いP）', side: 'premium', contraDir: 'bear', momDir: 'bull', test: pct => pct >= 50 && pct < 62 },
  { key: '62-79', label: '62–79%（Bear OTE）', side: 'premium', contraDir: 'bear', momDir: 'bull', test: pct => pct >= 62 && pct <= 79 },
  { key: '79-100_in', label: '79–100%（レンジ内最深P）', side: 'premium', contraDir: 'bear', momDir: 'bull', test: pct => pct > 79 && pct <= 100 },
  { key: '>100', label: '>100%（レンジ上抜け）', side: 'premium', contraDir: 'bear', momDir: 'bull', test: pct => pct > 100 }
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

export function spearmanRankCorr(xs, ys) {
  const n = xs.length;
  if (n < 3 || ys.length !== n) return null;
  const rank = (arr) => {
    const indexed = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const ranks = new Array(n);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && indexed[j + 1].v === indexed[i].v) j++;
      const avgRank = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) ranks[indexed[k].i] = avgRank;
      i = j + 1;
    }
    return ranks;
  };
  const rx = rank(xs);
  const ry = rank(ys);
  const mx = mean(rx);
  const my = mean(ry);
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const a = rx[i] - mx;
    const b = ry[i] - my;
    num += a * b;
    dx2 += a * a;
    dy2 += b * b;
  }
  if (dx2 === 0 || dy2 === 0) return null;
  return num / Math.sqrt(dx2 * dy2);
}

/**
 * 期間別・方向別・レジーム別の市場ベースライン（1/3/5日 一致率・平均・中央値）
 * 先行分析 (a3_a4_analysis.mjs / a5_analysis.mjs) と完全同一定義。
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
 * 全営業日 t = 0..n-1 に対して本番 analyzeSMC(confirmed.slice(0, t + 1)) を直接実行し、
 * 先読みなしで各日の pdRanges（monthly / weekly / swing）、Component 3 スコア、
 * および一石三鳥（confluenceStrict）の原則1・2・3判定を抽出する（本命方式）。
 */
export function buildDailySmcSeries(confirmed, regimes) {
  const t0 = performance.now();
  const n = confirmed.length;
  const rows = [];

  for (let t = 0; t < n; t++) {
    const slice = confirmed.slice(0, t + 1);
    const smc = analyzeSMC(slice);
    const b = confirmed[t];
    const forwardRaw = {};
    for (const h of BACKTEST_HORIZONS) {
      if (t + h < n) {
        forwardRaw[h] = ((confirmed[t + h].c - b.c) / b.c) * 100;
      } else {
        forwardRaw[h] = null;
      }
    }

    const pdm = smc.pdRanges?.monthly || null;
    const pdw = smc.pdRanges?.weekly || null;
    const pds = smc.pdRanges?.swing || null;
    const cs = smc.confluenceStrict;
    const comp3 = smc.bias?.components?.[2] || null;

    rows.push({
      t,
      date: b.date,
      close: b.c,
      period: classifyPeriod(b.date),
      regime: regimes[t].regime,
      hasPd: Boolean(pdm && pdw && pds),
      // 冒頭の前月未成立期間フラグ（confluenceStrict の getPrevCalendarMonthAt と一致）
      hasPrevCalendarMonth: cs?.bearish?.principles?.pd?.pct !== null && cs?.bearish?.principles?.pd?.pct !== undefined,
      monthly: pdm ? {
        high: pdm.high,
        low: pdm.low,
        eq: pdm.eq,
        pct: pdm.pct,
        zone: pdm.zone,
        oteState: pdm.oteState
      } : null,
      weekly: pdw ? {
        high: pdw.high,
        low: pdw.low,
        eq: pdw.eq,
        pct: pdw.pct,
        zone: pdw.zone,
        oteState: pdw.oteState
      } : null,
      swing: pds ? {
        high: pds.high,
        low: pds.low,
        eq: pds.eq,
        pct: pds.pct,
        zone: pds.zone,
        oteState: pds.oteState
      } : null,
      comp3Score: comp3 ? comp3.score : null,
      strict: {
        bearP1: Boolean(cs?.bearish?.principles?.liquidity?.ok),
        bearP2: Boolean(cs?.bearish?.principles?.fvgIr?.ok),
        bearP3: Boolean(cs?.bearish?.principles?.pd?.ok),
        bearOk: Boolean(cs?.bearish?.ok),
        bullP1: Boolean(cs?.bullish?.principles?.liquidity?.ok),
        bullP2: Boolean(cs?.bullish?.principles?.fvgIr?.ok),
        bullP3: Boolean(cs?.bullish?.principles?.pd?.ok),
        bullOk: Boolean(cs?.bullish?.ok)
      },
      forwardRaw
    });
  }

  const elapsedMs = performance.now() - t0;
  return { rows, elapsedMs };
}

/**
 * 前提照合 & 先読み防止検証:
 * 1) 最新日 (2026-12-07) の pdRanges が analyzeSMC(rawBars) と完全一致すること
 * 2) 探索期末 (2021-12-30) でデータを切断し、切断データで再実行した全探索期 (1,237日) の
 *    monthly / weekly / swing の pct/zone/high/low およびレジーム・一石三鳥判定が完全一致すること
 * 3) 一石三鳥 Base シグナルが本番 runBacktest(rawBars) の出力と 100% 一致すること
 */
export function verifyPrerequisitesAndNoLookahead(rawBars, confirmed, regimes, fullRows) {
  const n = confirmed.length;

  // 1. 最新日 pdRanges のダッシュボード本番出力 (rawBars には provisional あり) との一致検証
  const prodLatest = analyzeSMC(rawBars);
  const lastRow = fullRows[n - 1];
  for (const key of ['monthly', 'weekly', 'swing']) {
    const a = prodLatest.pdRanges[key];
    const b = lastRow[key];
    if (!a || !b) {
      throw new Error(`Latest pdRanges missing for ${key}`);
    }
    if (
      Math.abs(a.high - b.high) > 1e-12 ||
      Math.abs(a.low - b.low) > 1e-12 ||
      Math.abs(a.eq - b.eq) > 1e-12 ||
      Math.abs(a.pct - b.pct) > 1e-12 ||
      a.zone !== b.zone
    ) {
      throw new Error(`Latest pdRanges mismatch for ${key}: prod=${JSON.stringify(a)}, slice=${JSON.stringify(b)}`);
    }
  }

  // 2. 探索期末 (2021-12-30) 切断による先読み防止検証
  const cutIdx = confirmed.findIndex(b => b.date > EXPLORE_END);
  const cutRaw = rawBars.filter(b => !b.provisional && b.date <= EXPLORE_END);
  const { confirmed: cutConfirmed } = filterConfirmedBars(cutRaw);
  if (cutConfirmed.length !== cutIdx) {
    throw new Error(`Cut length mismatch: cutConfirmed=${cutConfirmed.length}, cutIdx=${cutIdx}`);
  }
  const cutRegimes = classifyRegimes(cutConfirmed, 200);
  const { rows: cutRows, elapsedMs: cutElapsedMs } = buildDailySmcSeries(cutConfirmed, cutRegimes);

  for (let t = 0; t < cutIdx; t++) {
    const a = fullRows[t];
    const b = cutRows[t];
    if (a.date !== b.date || a.regime !== b.regime || a.hasPd !== b.hasPd) {
      throw new Error(`Lookahead mismatch meta at t=${t} (${a.date})`);
    }
    if (a.hasPd) {
      for (const key of ['monthly', 'weekly', 'swing']) {
        if (
          Math.abs(a[key].high - b[key].high) > 1e-12 ||
          Math.abs(a[key].low - b[key].low) > 1e-12 ||
          Math.abs(a[key].pct - b[key].pct) > 1e-12 ||
          a[key].zone !== b[key].zone
        ) {
          throw new Error(`Lookahead mismatch ${key} at t=${t} (${a.date})`);
        }
      }
    }
    for (const sk of ['bearP1', 'bearP2', 'bearP3', 'bearOk', 'bullP1', 'bullP2', 'bullP3', 'bullOk']) {
      if (a.strict[sk] !== b.strict[sk]) {
        throw new Error(`Lookahead mismatch strict.${sk} at t=${t} (${a.date})`);
      }
    }
  }

  // 3. 本番 runBacktest(rawBars) との一石三鳥 Base 照合
  const prodBt = runBacktest(rawBars);
  const sliceSignals = [];
  for (const r of fullRows) {
    if (r.strict.bullOk) sliceSignals.push({ date: r.date, direction: 'Bullish', t: r.t });
    if (r.strict.bearOk) sliceSignals.push({ date: r.date, direction: 'Bearish', t: r.t });
  }
  if (prodBt.signals.length !== sliceSignals.length) {
    throw new Error(`Confluence Base count mismatch: prod=${prodBt.signals.length}, slice=${sliceSignals.length}`);
  }
  for (let i = 0; i < prodBt.signals.length; i++) {
    const a = prodBt.signals[i];
    const b = sliceSignals[i];
    if (a.date !== b.date || a.direction !== b.direction || a.index !== b.t) {
      throw new Error(`Confluence Base signal mismatch at #${i}: prod=${a.date}/${a.direction}, slice=${b.date}/${b.direction}`);
    }
  }

  // 4. 境界・欠損・冒頭日数の棚卸し
  const noPdDays = fullRows.filter(r => !r.hasPd).map(r => r.date);
  const fallbackMonthDays = fullRows.filter(r => r.hasPd && !r.hasPrevCalendarMonth).map(r => r.date);
  const exact50Counts = {
    monthly: fullRows.filter(r => r.hasPd && r.monthly.pct === 50).length,
    weekly: fullRows.filter(r => r.hasPd && r.weekly.pct === 50).length,
    swing: fullRows.filter(r => r.hasPd && r.swing.pct === 50).length
  };
  const agreeCountAll = fullRows.filter(r => r.hasPd && r.monthly.zone === r.swing.zone).length;
  const agreeCountExplore = fullRows.filter(r => r.hasPd && r.period === 'explore' && r.monthly.zone === r.swing.zone).length;
  const agreeCountValidate = fullRows.filter(r => r.hasPd && r.period === 'validate' && r.monthly.zone === r.swing.zone).length;

  return {
    confirmedCount: n,
    startDate: confirmed[0].date,
    endDate: confirmed[n - 1].date,
    exploreBars: cutIdx,
    exploreEndDate: confirmed[cutIdx - 1].date,
    validateBars: n - cutIdx,
    validateStartDate: confirmed[cutIdx].date,
    latestPdRanges: {
      date: lastRow.date,
      close: lastRow.close,
      monthly: lastRow.monthly,
      weekly: lastRow.weekly,
      swing: lastRow.swing
    },
    cutElapsedMs,
    prodBacktestTotal: prodBt.signals.length,
    prodBacktestBull: prodBt.summary.bullish.all?.totalSignals ?? prodBt.summary.bullish.totalSignals,
    prodBacktestBear: prodBt.summary.bearish.all?.totalSignals ?? prodBt.summary.bearish.totalSignals,
    noPdDays,
    fallbackMonthDaysCount: fallbackMonthDays.length,
    fallbackMonthRange: fallbackMonthDays.length > 0 ? `${fallbackMonthDays[0]}〜${fallbackMonthDays[fallbackMonthDays.length - 1]}` : 'なし',
    exact50Counts,
    agreeCounts: {
      all: agreeCountAll,
      explore: agreeCountExplore,
      validate: agreeCountValidate
    }
  };
}

/**
 * 対象レコード群の 1/3/5日 集計（逆張り方向・順張り方向・生リターン、および無条件/同レジームベースライン差）
 * items: [{ row, dir ('bull' | 'bear' = 逆張り方向) }]
 */
export function summarizeItems(items, periodBaselines, horizons = BACKTEST_HORIZONS) {
  const totalDays = items.length;
  const bullCount = items.filter(it => it.contraDir === 'bull').length;
  const bearCount = items.filter(it => it.contraDir === 'bear').length;

  const contra = {};
  const mom = {};
  const raw = {};
  const uncondBaseContra = {};
  const regBaseContra = {};
  const uncondBaseMom = {};
  const regBaseMom = {};

  for (const h of horizons) {
    const contraVals = [];
    const momVals = [];
    const rawVals = [];
    let contraHits = 0;
    let momHits = 0;
    let rawUpHits = 0;

    let sumUcHitC = 0, sumUcMeanC = 0, sumUcMedC = 0, cntUcC = 0;
    let sumRgHitC = 0, sumRgMeanC = 0, sumRgMedC = 0, cntRgC = 0;
    let sumUcHitM = 0, sumUcMeanM = 0, sumUcMedM = 0, cntUcM = 0;
    let sumRgHitM = 0, sumRgMeanM = 0, sumRgMedM = 0, cntRgM = 0;

    for (const it of items) {
      const rRaw = it.row.forwardRaw[h];
      if (!Number.isFinite(rRaw)) continue;
      const isContraBull = it.contraDir === 'bull';
      const cRet = isContraBull ? rRaw : -rRaw;
      const mRet = -cRet;

      rawVals.push(rRaw);
      if (rRaw > 0) rawUpHits++;

      contraVals.push(cRet);
      if (cRet > 0) contraHits++;

      momVals.push(mRet);
      if (mRet > 0) momHits++;

      const cDir = it.contraDir;
      const mDir = isContraBull ? 'bear' : 'bull';

      const ubC = periodBaselines?.all?.[cDir]?.[h];
      if (ubC && Number.isFinite(ubC.hitRate)) {
        sumUcHitC += ubC.hitRate;
        sumUcMeanC += ubC.mean;
        sumUcMedC += ubC.median;
        cntUcC++;
      }
      const rbC = periodBaselines?.[it.row.regime]?.[cDir]?.[h];
      if (rbC && Number.isFinite(rbC.hitRate)) {
        sumRgHitC += rbC.hitRate;
        sumRgMeanC += rbC.mean;
        sumRgMedC += rbC.median;
        cntRgC++;
      }

      const ubM = periodBaselines?.all?.[mDir]?.[h];
      if (ubM && Number.isFinite(ubM.hitRate)) {
        sumUcHitM += ubM.hitRate;
        sumUcMeanM += ubM.mean;
        sumUcMedM += ubM.median;
        cntUcM++;
      }
      const rbM = periodBaselines?.[it.row.regime]?.[mDir]?.[h];
      if (rbM && Number.isFinite(rbM.hitRate)) {
        sumRgHitM += rbM.hitRate;
        sumRgMeanM += rbM.mean;
        sumRgMedM += rbM.median;
        cntRgM++;
      }
    }

    const n = contraVals.length;
    const cHit = n > 0 ? (contraHits / n) * 100 : null;
    const cMean = mean(contraVals);
    const cMed = median(contraVals);
    const mHit = n > 0 ? (momHits / n) * 100 : null;
    const mMean = mean(momVals);
    const mMed = median(momVals);

    const ucC = cntUcC > 0 ? { hitRate: sumUcHitC / cntUcC, mean: sumUcMeanC / cntUcC, median: sumUcMedC / cntUcC } : { hitRate: null, mean: null, median: null };
    const rgC = cntRgC > 0 ? { hitRate: sumRgHitC / cntRgC, mean: sumRgMeanC / cntRgC, median: sumRgMedC / cntRgC } : { hitRate: null, mean: null, median: null };
    const ucM = cntUcM > 0 ? { hitRate: sumUcHitM / cntUcM, mean: sumUcMeanM / cntUcM, median: sumUcMedM / cntUcM } : { hitRate: null, mean: null, median: null };
    const rgM = cntRgM > 0 ? { hitRate: sumRgHitM / cntRgM, mean: sumRgMeanM / cntRgM, median: sumRgMedM / cntRgM } : { hitRate: null, mean: null, median: null };

    uncondBaseContra[h] = ucC;
    regBaseContra[h] = rgC;
    uncondBaseMom[h] = ucM;
    regBaseMom[h] = rgM;

    contra[h] = {
      n,
      hits: contraHits,
      hitRate: cHit,
      mean: cMean,
      median: cMed,
      lowN: n < MIN_SAMPLE_N,
      vsUcHit: (cHit !== null && ucC.hitRate !== null) ? cHit - ucC.hitRate : null,
      vsUcMean: (cMean !== null && ucC.mean !== null) ? cMean - ucC.mean : null,
      vsUcMed: (cMed !== null && ucC.median !== null) ? cMed - ucC.median : null,
      vsRgHit: (cHit !== null && rgC.hitRate !== null) ? cHit - rgC.hitRate : null,
      vsRgMean: (cMean !== null && rgC.mean !== null) ? cMean - rgC.mean : null,
      vsRgMed: (cMed !== null && rgC.median !== null) ? cMed - rgC.median : null
    };

    mom[h] = {
      n,
      hits: momHits,
      hitRate: mHit,
      mean: mMean,
      median: mMed,
      lowN: n < MIN_SAMPLE_N,
      vsUcHit: (mHit !== null && ucM.hitRate !== null) ? mHit - ucM.hitRate : null,
      vsUcMean: (mMean !== null && ucM.mean !== null) ? mMean - ucM.mean : null,
      vsUcMed: (mMed !== null && ucM.median !== null) ? mMed - ucM.median : null,
      vsRgHit: (mHit !== null && rgM.hitRate !== null) ? mHit - rgM.hitRate : null,
      vsRgMean: (mMean !== null && rgM.mean !== null) ? mMean - rgM.mean : null,
      vsRgMed: (mMed !== null && rgM.median !== null) ? mMed - rgM.median : null
    };

    raw[h] = {
      n,
      upRate: n > 0 ? (rawUpHits / n) * 100 : null,
      mean: mean(rawVals),
      median: median(rawVals)
    };
  }

  return {
    totalDays,
    bullCount,
    bearCount,
    contra,
    mom,
    raw,
    uncondBaseContra,
    regBaseContra,
    uncondBaseMom,
    regBaseMom
  };
}

/**
 * バリアント別に対象日と pct を抽出する
 * - Base: monthly.pct
 * - V-A2-1: weekly.pct
 * - V-A2-2: swing.pct
 * - V-A2-3: monthly.zone === swing.zone の日に絞り込み、pct は monthly.pct（v3PctMode='swing' で参考集計も可）
 */
export function selectVariantRecords(rows, variantId, options = {}) {
  const {
    period = 'all',
    regime = 'all',
    excludeFallbackMonth = false,
    v3PctMode = 'monthly'
  } = options;

  const out = [];
  for (const row of rows) {
    if (!row.hasPd) continue;
    if (excludeFallbackMonth && !row.hasPrevCalendarMonth) continue;
    if (period !== 'all' && row.period !== period) continue;
    if (regime !== 'all' && row.regime !== regime) continue;

    let pct = null;
    if (variantId === 'Base') {
      pct = row.monthly.pct;
    } else if (variantId === 'V-A2-1') {
      pct = row.weekly.pct;
    } else if (variantId === 'V-A2-2') {
      pct = row.swing.pct;
    } else if (variantId === 'V-A2-3') {
      if (row.monthly.zone !== row.swing.zone) continue;
      pct = v3PctMode === 'swing' ? row.swing.pct : row.monthly.pct;
    }

    if (!Number.isFinite(pct)) continue;
    const contraDir = pct < 50 ? 'bull' : 'bear';
    out.push({ row, pct, contraDir });
  }
  return out;
}

/**
 * バリアント × 期間 × レジーム の 6帯域 / 8帯域 / 要約グループ / 単調性指標 を一括集計
 */
export function evaluateVariantBands(rows, baselines, variantId, options = {}) {
  const { period = 'all', regime = 'all', excludeFallbackMonth = false, v3PctMode = 'monthly' } = options;
  const periodBase = baselines[period];
  const items = selectVariantRecords(rows, variantId, { period, regime, excludeFallbackMonth, v3PctMode });

  const bands6 = {};
  for (const b of BANDS_6) {
    bands6[b.key] = {
      meta: b,
      stats: summarizeItems(items.filter(it => b.test(it.pct)), periodBase)
    };
  }

  const bands8 = {};
  for (const b of BANDS_8) {
    bands8[b.key] = {
      meta: b,
      stats: summarizeItems(items.filter(it => b.test(it.pct)), periodBase)
    };
  }

  const groups = {
    allContra: summarizeItems(items, periodBase),
    discountAll: summarizeItems(items.filter(it => it.pct < 50), periodBase),
    premiumAll: summarizeItems(items.filter(it => it.pct >= 50), periodBase),
    oteAll: summarizeItems(items.filter(it => (it.pct >= 21 && it.pct <= 38) || (it.pct >= 62 && it.pct <= 79)), periodBase),
    deepAll: summarizeItems(items.filter(it => it.pct < 21 || it.pct > 79), periodBase),
    shallowAll: summarizeItems(items.filter(it => (it.pct > 38 && it.pct < 50) || (it.pct >= 50 && it.pct < 62)), periodBase)
  };

  // 単調性指標（6帯域の順序 1..6 と生 5日平均 / 中央値の Spearman 相関）
  // 逆張り仮説（深いDiscountほど上がり、深いPremiumほど下がる）なら負の相関になる
  const validBandIdxs = [];
  const raw5Means = [];
  const raw5Meds = [];
  BANDS_6.forEach((b, idx) => {
    const st = bands6[b.key].stats.raw[5];
    if (st && st.n > 0 && Number.isFinite(st.mean) && Number.isFinite(st.median)) {
      validBandIdxs.push(idx + 1);
      raw5Means.push(st.mean);
      raw5Meds.push(st.median);
    }
  });
  const spearmanRaw5Mean = spearmanRankCorr(validBandIdxs, raw5Means);
  const spearmanRaw5Med = spearmanRankCorr(validBandIdxs, raw5Meds);

  const b0 = bands6['0-21'].stats.raw[5];
  const b5 = bands6['79-100'].stats.raw[5];
  const spreadDeepMean = (b0.mean !== null && b5.mean !== null) ? (b0.mean - b5.mean) : null;
  const spreadDeepMed = (b0.median !== null && b5.median !== null) ? (b0.median - b5.median) : null;

  const bOteBull = bands6['21-38'].stats.raw[5];
  const bOteBear = bands6['62-79'].stats.raw[5];
  const spreadOteMean = (bOteBull.mean !== null && bOteBear.mean !== null) ? (bOteBull.mean - bOteBear.mean) : null;
  const spreadOteMed = (bOteBull.median !== null && bOteBear.median !== null) ? (bOteBull.median - bOteBear.median) : null;

  return {
    variantId,
    period,
    regime,
    totalItems: items.length,
    bands6,
    bands8,
    groups,
    monotonicity: {
      spearmanRaw5Mean,
      spearmanRaw5Med,
      spreadDeepMean,
      spreadDeepMed,
      spreadOteMean,
      spreadOteMed
    }
  };
}

/**
 * 参考集計: 一石三鳥（現行 V3 定義 = 原則2は有効IRタッチのみ）において、
 * 原則3のアンカーだけを各バリアントに差し替えた場合のシグナル件数・1/3/5日成績。
 */
export function evaluateConfluenceAnchorVariants(rows, baselines) {
  const out = {};

  const checkP3 = (row, variantId) => {
    if (!row.hasPd) return { bear: false, bull: false };
    if (variantId === 'Base') {
      return { bear: row.strict.bearP3, bull: row.strict.bullP3 };
    }
    if (variantId === 'V-A2-1') {
      const pct = row.weekly.pct;
      return { bear: pct >= 50, bull: pct <= 50 };
    }
    if (variantId === 'V-A2-2') {
      const pct = row.swing.pct;
      return { bear: pct >= 50, bull: pct <= 50 };
    }
    if (variantId === 'V-A2-3') {
      const mBear = row.strict.bearP3;
      const mBull = row.strict.bullP3;
      const sPct = row.swing.pct;
      return {
        bear: mBear && sPct >= 50,
        bull: mBull && sPct <= 50
      };
    }
    return { bear: false, bull: false };
  };

  for (const vid of VARIANT_IDS) {
    out[vid] = {};
    for (const period of ['explore', 'validate', 'all']) {
      const bearItems = [];
      const bullItems = [];
      for (const row of rows) {
        if (period !== 'all' && row.period !== period) continue;
        const p3 = checkP3(row, vid);
        if (row.strict.bearP1 && row.strict.bearP2 && p3.bear) {
          bearItems.push({ row, contraDir: 'bear' });
        }
        if (row.strict.bullP1 && row.strict.bullP2 && p3.bull) {
          bullItems.push({ row, contraDir: 'bull' });
        }
      }
      const allItems = [...bullItems, ...bearItems];
      out[vid][period] = {
        all: summarizeItems(allItems, baselines[period]),
        bull: summarizeItems(bullItems, baselines[period]),
        bear: summarizeItems(bearItems, baselines[period])
      };
    }
  }
  return out;
}

/**
 * 参考診断: 一石三鳥において monthly と swing の一致/不一致による差分内訳
 */
export function evaluateConfluenceMonthlySwingDiff(rows, baselines) {
  const out = {};
  for (const period of ['explore', 'validate', 'all']) {
    const pRows = rows.filter(r => r.hasPd && (period === 'all' || r.period === period));
    const buckets = {
      bearBoth: [],
      bearMonthlyOnly: [],
      bearSwingOnly: [],
      bullBoth: [],
      bullMonthlyOnly: [],
      bullSwingOnly: []
    };
    for (const r of pRows) {
      if (r.strict.bearP1 && r.strict.bearP2) {
        const m = r.strict.bearP3;
        const s = r.swing.pct >= 50;
        if (m && s) buckets.bearBoth.push({ row: r, contraDir: 'bear' });
        else if (m && !s) buckets.bearMonthlyOnly.push({ row: r, contraDir: 'bear' });
        else if (!m && s) buckets.bearSwingOnly.push({ row: r, contraDir: 'bear' });
      }
      if (r.strict.bullP1 && r.strict.bullP2) {
        const m = r.strict.bullP3;
        const s = r.swing.pct <= 50;
        if (m && s) buckets.bullBoth.push({ row: r, contraDir: 'bull' });
        else if (m && !s) buckets.bullMonthlyOnly.push({ row: r, contraDir: 'bull' });
        else if (!m && s) buckets.bullSwingOnly.push({ row: r, contraDir: 'bull' });
      }
    }
    out[period] = {};
    for (const [k, arr] of Object.entries(buckets)) {
      out[period][k] = summarizeItems(arr, baselines[period]);
    }
  }
  return out;
}

/**
 * 補助診断: 現行 Component 3（js/smc_engine.js L811-841）のスコア値別パフォーマンス
 */
export function evaluateCurrentComp3Buckets(rows, baselines) {
  const scores = [22, 14, 4, 0, -4, -14, -22];
  const out = {};
  for (const period of ['explore', 'validate', 'all']) {
    out[period] = {};
    for (const sc of scores) {
      const subset = rows
        .filter(r => r.hasPd && (period === 'all' || r.period === period) && r.comp3Score === sc)
        .map(row => ({ row, contraDir: sc >= 0 ? 'bull' : 'bear' }));
      out[period][sc] = summarizeItems(subset, baselines[period]);
    }
  }
  return out;
}

// ==================== 表示フォーマットユーティリティ ====================

function fPct(v, digits = 1) {
  if (!Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}%`;
}

function fSigned(v, digits = 2, suffix = '%') {
  if (!Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : (v < 0 ? '−' : '+');
  return `${sign}${Math.abs(v).toFixed(digits)}${suffix}`;
}

function fmtTriple(st) {
  if (!st || st.n === 0) return '—';
  const mark = st.lowN ? '*' : '';
  return `${fPct(st.hitRate)}${mark} (${fSigned(st.mean)} / ${fSigned(st.median)})`;
}

function printSummaryReport(verif, baselines, evalByPeriod, evalByPeriodV3Swing, evalByRegime, evalNoFallback, confluenceRes, confluenceDiff, comp3Res, buildElapsedMs) {
  console.log('========================================================================');
  console.log('A2（Premium/Discount アンカー見直し）分析 実行結果');
  console.log('========================================================================');
  console.log(`[前提照合] 確定足: ${verif.confirmedCount}本 (${verif.startDate}〜${verif.endDate})`);
  console.log(`  探索期: ${verif.exploreBars}本 (${verif.startDate}〜${verif.exploreEndDate}) / 検証期: ${verif.validateBars}本 (${verif.validateStartDate}〜${verif.endDate})`);
  console.log(`  本命方式 analyzeSMC 全日スライス所要時間: ${(buildElapsedMs / 1000).toFixed(2)}秒`);
  console.log(`  探索期切断・先読み防止検証 (1,237日全件一致): PASS (${(verif.cutElapsedMs / 1000).toFixed(2)}秒)`);
  console.log(`  最新日 (${verif.latestPdRanges.date}, close=${verif.latestPdRanges.close}) pdRanges:`);
  for (const k of ['monthly', 'weekly', 'swing']) {
    const p = verif.latestPdRanges[k];
    console.log(`    ${k.padEnd(7)}: pct=${p.pct.toFixed(2)}% (${p.zone}), range=${p.low}〜${p.high}, eq=${p.eq}, ote=${p.oteState}`);
  }
  console.log(`  本番 runBacktest 一石三鳥 Base 照合: PASS (計${verif.prodBacktestTotal}件: Bull ${verif.prodBacktestBull} / Bear ${verif.prodBacktestBear})`);
  console.log(`  n<3 pd欠損日: ${verif.noPdDays.join(', ')} (${verif.noPdDays.length}日)`);
  console.log(`  冒頭前月フォールバック日 (analyzeSMC): ${verif.fallbackMonthDaysCount}日 (${verif.fallbackMonthRange})`);
  console.log(`  pct===50.0 厳密一致日数: monthly=${verif.exact50Counts.monthly}, weekly=${verif.exact50Counts.weekly}, swing=${verif.exact50Counts.swing}`);
  console.log(`  V-A2-3 向き一致日数: 全期間=${verif.agreeCounts.all}, 探索期=${verif.agreeCounts.explore}, 検証期=${verif.agreeCounts.validate}`);

  console.log('\n--- 市場ベースライン (1日 / 3日 / 5日) ---');
  for (const p of ['explore', 'validate', 'all']) {
    const b = baselines[p];
    console.log(`[${p}] 無条件(${b.all.days}d):`);
    console.log(`   Bull: 1d=${fmtTriple(b.all.bull[1])} | 3d=${fmtTriple(b.all.bull[3])} | 5d=${fmtTriple(b.all.bull[5])}`);
    console.log(`   Bear: 1d=${fmtTriple(b.all.bear[1])} | 3d=${fmtTriple(b.all.bear[3])} | 5d=${fmtTriple(b.all.bear[5])}`);
    for (const rk of ['uptrend', 'downtrend', 'unclassified']) {
      if (b[rk].days === 0) continue;
      console.log(`   ${rk.padEnd(12)}(${String(b[rk].days).padStart(4)}d): Bull 5d=${fmtTriple(b[rk].bull[5])} | Bear 5d=${fmtTriple(b[rk].bear[5])}`);
    }
  }

  for (const period of ['explore', 'validate', 'all']) {
    console.log(`\n========================================================================`);
    console.log(`期間: ${period.toUpperCase()} — 4バリアント × 6帯域（逆張り方向・本命）`);
    console.log(`========================================================================`);
    for (const vid of VARIANT_IDS) {
      const res = evalByPeriod[period][vid];
      const mono = res.monotonicity;
      console.log(`\n>>> ${VARIANT_META[vid].label} (n=${res.totalItems}, Spearman raw5 mean=${mono.spearmanRaw5Mean?.toFixed(3)}, med=${mono.spearmanRaw5Med?.toFixed(3)}, DeepSpread mean=${fSigned(mono.spreadDeepMean)}, med=${fSigned(mono.spreadDeepMed)})`);
      console.log('帯域              | n(5d) | 1d 逆張り                 | 3d 逆張り                 | 5d 逆張り                 | 5d vs無条件(率/均/中)     | 5d vs同Reg(率/均/中)      | 5d 順張り(率/均/中)       | 5d 生(均/中)');
      for (const b of BANDS_6) {
        const st = res.bands6[b.key].stats;
        const c1 = st.contra[1];
        const c3 = st.contra[3];
        const c5 = st.contra[5];
        const m5 = st.mom[5];
        const r5 = st.raw[5];
        console.log(
          `${b.label.padEnd(17)} | ${String(c5.n).padStart(5)} | ${fmtTriple(c1).padEnd(25)} | ${fmtTriple(c3).padEnd(25)} | ${fmtTriple(c5).padEnd(25)} | ${`${fSigned(c5.vsUcHit,1,'pt')}/${fSigned(c5.vsUcMean)}/${fSigned(c5.vsUcMed)}`.padEnd(25)} | ${`${fSigned(c5.vsRgHit,1,'pt')}/${fSigned(c5.vsRgMean)}/${fSigned(c5.vsRgMed)}`.padEnd(25)} | ${fmtTriple(m5).padEnd(25)} | ${fSigned(r5.mean)}/${fSigned(r5.median)}`
        );
      }
      for (const [gk, gl] of [
        ['discountAll', 'Discount全体(<50)'],
        ['premiumAll', 'Premium全体(>=50)'],
        ['oteAll', 'OTE帯合算(21-38+62-79)'],
        ['deepAll', '最深帯合算(<21+>79)'],
        ['shallowAll', '浅帯合算(38-62)'],
        ['allContra', '全対象日合算(逆張り)']
      ]) {
        const st = res.groups[gk];
        const c5 = st.contra[5];
        const m5 = st.mom[5];
        console.log(
          `  [${gl.padEnd(22)}] n=${String(c5.n).padStart(4)} | 5d逆:${fmtTriple(c5).padEnd(25)} | vsUc:${fSigned(c5.vsUcHit,1,'pt')}/${fSigned(c5.vsUcMean)}/${fSigned(c5.vsUcMed)} | vsRg:${fSigned(c5.vsRgHit,1,'pt')}/${fSigned(c5.vsRgMean)}/${fSigned(c5.vsRgMed)} | 5d順:${fmtTriple(m5)}`
        );
      }
    }

    console.log(`\n--- [${period.toUpperCase()}] レンジ外分離 8帯域（<0% / 0-21% / ... / 79-100% / >100%・5日逆張り） ---`);
    for (const vid of VARIANT_IDS) {
      const res = evalByPeriod[period][vid];
      console.log(`  ${vid}:`);
      for (const b of BANDS_8) {
        const st = res.bands8[b.key].stats;
        const c5 = st.contra[5];
        const r5 = st.raw[5];
        if (c5.n === 0) continue;
        console.log(`    ${b.label.padEnd(22)} n=${String(c5.n).padStart(4)} | 5d逆:${fmtTriple(c5).padEnd(25)} | vsUc:${fSigned(c5.vsUcHit,1,'pt')}/${fSigned(c5.vsUcMean)}/${fSigned(c5.vsUcMed)} | vsRg:${fSigned(c5.vsRgHit,1,'pt')}/${fSigned(c5.vsRgMean)}/${fSigned(c5.vsRgMed)} | 生5d:${fSigned(r5.mean)}/${fSigned(r5.median)}`);
      }
    }

    console.log(`\n--- [${period.toUpperCase()}] V-A2-3 参考: swing.pct 帯域区分での6帯域（5日逆張り） ---`);
    const v3s = evalByPeriodV3Swing[period];
    for (const b of BANDS_6) {
      const c5 = v3s.bands6[b.key].stats.contra[5];
      console.log(`  ${b.label.padEnd(17)} n=${String(c5.n).padStart(4)} | 5d逆:${fmtTriple(c5).padEnd(25)} | vsUc:${fSigned(c5.vsUcHit,1,'pt')}/${fSigned(c5.vsUcMean)}/${fSigned(c5.vsUcMed)} | vsRg:${fSigned(c5.vsRgHit,1,'pt')}/${fSigned(c5.vsRgMean)}/${fSigned(c5.vsRgMed)}`);
    }
  }

  console.log('\n========================================================================');
  console.log('レジーム別（上昇局面 / 下落局面）6帯域 5日逆張りサマリー（探索期 / 検証期）');
  console.log('========================================================================');
  for (const period of ['explore', 'validate']) {
    for (const rk of ['uptrend', 'downtrend']) {
      console.log(`\n[${period.toUpperCase()} / ${rk}]`);
      for (const vid of VARIANT_IDS) {
        const res = evalByRegime[period][rk][vid];
        const parts = BANDS_6.map(b => {
          const c5 = res.bands6[b.key].stats.contra[5];
          return `${b.key}:n=${c5.n} ${fPct(c5.hitRate)}${c5.lowN ? '*' : ''}(${fSigned(c5.mean)}/${fSigned(c5.median)})`;
        });
        const gAll = res.groups.allContra.contra[5];
        console.log(`  ${vid.padEnd(6)} (n=${String(gAll.n).padStart(3)}, 全逆:${fPct(gAll.hitRate)} ${fSigned(gAll.mean)}/${fSigned(gAll.median)}, vsRg:${fSigned(gAll.vsRgMean)}/${fSigned(gAll.vsRgMed)}):`);
        console.log(`    ${parts.join(' | ')}`);
      }
    }
  }

  console.log('\n========================================================================');
  console.log('参考集計: 一石三鳥（現行 V3 = 原則2は有効IRタッチのみ）原則3アンカー別成績');
  console.log('========================================================================');
  for (const period of ['explore', 'validate', 'all']) {
    console.log(`\n[${period.toUpperCase()}]`);
    for (const dir of ['all', 'bull', 'bear']) {
      console.log(`  --- 方向: ${dir} ---`);
      for (const vid of VARIANT_IDS) {
        const st = confluenceRes[vid][period][dir];
        const c1 = st.contra[1];
        const c3 = st.contra[3];
        const c5 = st.contra[5];
        console.log(`    ${vid.padEnd(6)} n=${String(c5.n).padStart(3)}${c5.lowN ? '*' : ' '} | 1d:${fmtTriple(c1).padEnd(25)} | 3d:${fmtTriple(c3).padEnd(25)} | 5d:${fmtTriple(c5).padEnd(25)} | vsUc:${fSigned(c5.vsUcHit,1,'pt')}/${fSigned(c5.vsUcMean)}/${fSigned(c5.vsUcMed)} | vsRg:${fSigned(c5.vsRgHit,1,'pt')}/${fSigned(c5.vsRgMean)}/${fSigned(c5.vsRgMed)}`);
      }
    }
  }

  console.log('\n--- 一石三鳥 monthly vs swing 差分内訳 (5日) ---');
  for (const period of ['explore', 'validate', 'all']) {
    console.log(`  [${period.toUpperCase()}]`);
    for (const [k, label] of [
      ['bearBoth', 'Bear both (V-A2-3)'],
      ['bearMonthlyOnly', 'Bear monthly-only (削)'],
      ['bearSwingOnly', 'Bear swing-only (増)'],
      ['bullBoth', 'Bull both (V-A2-3)'],
      ['bullMonthlyOnly', 'Bull monthly-only (削)'],
      ['bullSwingOnly', 'Bull swing-only (増)']
    ]) {
      const c5 = confluenceDiff[period][k].contra[5];
      console.log(`    ${label.padEnd(24)} n=${String(c5.n).padStart(3)}${c5.lowN ? '*' : ' '} | 5d:${fmtTriple(c5)}`);
    }
  }

  console.log('\n========================================================================');
  console.log('補助診断: 冒頭前月フォールバック14営業日除外時の探索期 Base / V-A2-3 感度チェック');
  console.log('========================================================================');
  for (const vid of ['Base', 'V-A2-3']) {
    const a = evalByPeriod.explore[vid].groups.allContra.contra[5];
    const b = evalNoFallback[vid].groups.allContra.contra[5];
    console.log(`  ${vid.padEnd(6)}: 全体 n=${a.n} ${fmtTriple(a)} | フォールバック除外 n=${b.n} ${fmtTriple(b)}`);
  }

  console.log('\n========================================================================');
  console.log('補助診断: 現行スコア Component 3（P/D ±25）配点区分別 5日成績（スコア方向）');
  console.log('========================================================================');
  for (const period of ['explore', 'validate']) {
    console.log(`[${period.toUpperCase()}]`);
    for (const sc of [22, 14, 4, 0, -4, -14, -22]) {
      const st = comp3Res[period][sc];
      const c5 = st.contra[5];
      if (c5.n === 0) continue;
      console.log(`  score=${String(sc).padStart(3)} n=${String(c5.n).padStart(4)} | 5dスコア方向:${fmtTriple(c5).padEnd(25)} | vsUc:${fSigned(c5.vsUcHit,1,'pt')}/${fSigned(c5.vsUcMean)}/${fSigned(c5.vsUcMed)} | vsRg:${fSigned(c5.vsRgHit,1,'pt')}/${fSigned(c5.vsRgMean)}/${fSigned(c5.vsRgMed)}`);
    }
  }
}

export function runA2Analysis(options = {}) {
  const { silent = false } = options;
  const rawJson = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const rawBars = rawJson.data;
  const { confirmed } = filterConfirmedBars(rawBars);
  const regimes = classifyRegimes(confirmed, 200);
  const baselines = computeMarketBaselines(confirmed, regimes, BACKTEST_HORIZONS);

  const { rows, elapsedMs } = buildDailySmcSeries(confirmed, regimes);
  const verif = verifyPrerequisitesAndNoLookahead(rawBars, confirmed, regimes, rows);

  const evalByPeriod = {};
  const evalByPeriodV3Swing = {};
  for (const period of ['explore', 'validate', 'all']) {
    evalByPeriod[period] = {};
    for (const vid of VARIANT_IDS) {
      evalByPeriod[period][vid] = evaluateVariantBands(rows, baselines, vid, { period });
    }
    evalByPeriodV3Swing[period] = evaluateVariantBands(rows, baselines, 'V-A2-3', { period, v3PctMode: 'swing' });
  }

  const evalByRegime = {};
  for (const period of ['explore', 'validate']) {
    evalByRegime[period] = {};
    for (const rk of ['uptrend', 'downtrend']) {
      evalByRegime[period][rk] = {};
      for (const vid of VARIANT_IDS) {
        evalByRegime[period][rk][vid] = evaluateVariantBands(rows, baselines, vid, { period, regime: rk });
      }
    }
  }

  const evalNoFallback = {};
  for (const vid of ['Base', 'V-A2-3']) {
    evalNoFallback[vid] = evaluateVariantBands(rows, baselines, vid, { period: 'explore', excludeFallbackMonth: true });
  }

  const confluenceRes = evaluateConfluenceAnchorVariants(rows, baselines);
  const confluenceDiff = evaluateConfluenceMonthlySwingDiff(rows, baselines);
  const comp3Res = evaluateCurrentComp3Buckets(rows, baselines);

  if (!silent) {
    printSummaryReport(
      verif,
      baselines,
      evalByPeriod,
      evalByPeriodV3Swing,
      evalByRegime,
      evalNoFallback,
      confluenceRes,
      confluenceDiff,
      comp3Res,
      elapsedMs
    );
  }

  return {
    verif,
    baselines,
    evalByPeriod,
    evalByPeriodV3Swing,
    evalByRegime,
    evalNoFallback,
    confluenceRes,
    confluenceDiff,
    comp3Res,
    buildElapsedMs: elapsedMs
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runA2Analysis();
}
