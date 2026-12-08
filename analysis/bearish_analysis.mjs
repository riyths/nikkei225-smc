import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { filterConfirmedBars, getCalendarWeekStart } from '../js/smc_engine.js';
import {
  BACKTEST_HORIZONS,
  classifyRegimes,
  evaluateForwardOutcomes,
  runBacktest
} from '../js/backtest.js';
import { clamp } from '../js/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT_DIR, 'nikkei225.json');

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

/**
 * オプション切り替え可能な厳密判定インクリメンタルスキャナ（分析専用）。
 * デフォルトオプションは js/smc_engine.js の scanConfluenceStrictIncremental と 100% 等価。
 *
 * options:
 * - p1WindowDays: 原則1のスイープ窓（デフォルト 3）
 * - p1RequireIntact: 原則1の維持条件（判定日まで終値がスイープ水準の同側を維持、デフォルト true）
 * - p2WindowDays: 原則2の窓（デフォルト 3）
 * - p2Mode: 'both' | 'ir_only' | 'fvg_only'（デフォルト 'both'）
 * - bearPdThreshold: Bearish 原則3の下限%（デフォルト 50）
 * - bullPdThreshold: Bullish 原則3の上限%（デフォルト 50）
 */
export function scanConfluenceVariant(confirmedBars, variantOptions = {}) {
  const {
    p1WindowDays = 3,
    p1RequireIntact = true,
    p2WindowDays = 3,
    p2Mode = 'both',
    bearPdThreshold = 50,
    bullPdThreshold = 50
  } = variantOptions;

  const bars = Array.isArray(confirmedBars) ? confirmedBars : [];
  const total = bars.length;
  const regimes = classifyRegimes(bars);
  const signals = [];
  if (total < 3) return signals;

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

    // 2) 有効 IR 突破チェック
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

    // 3) 未全埋め FVG 埋め率更新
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

    // 4) 新規 Swing / FVG / IR 追加
    const bPrev2 = bars[t - 2];
    const bPrev1 = bars[t - 1];

    if (bPrev1.h > bPrev2.h && bPrev1.h > bt.h) {
      unsweptBsls.push({ idx: t - 1, date: bPrev1.date, price: bPrev1.h });
    }
    if (bPrev1.l < bPrev2.l && bPrev1.l < bt.l) {
      unsweptSsls.push({ idx: t - 1, date: bPrev1.date, price: bPrev1.l });
    }
    if (bPrev2.h < bt.l) {
      const bottom = bPrev2.h;
      const top = bt.l;
      activeBullFvgs.push({ idx: t - 1, date: bPrev1.date, bottom, top, ce: (top + bottom) / 2, minTouch: top });
    }
    if (bPrev2.l > bt.h) {
      const top = bPrev2.l;
      const bottom = bt.h;
      activeBearFvgs.push({ idx: t - 1, date: bPrev1.date, bottom, top, ce: (top + bottom) / 2, maxTouch: bottom });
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

    // 5) 原則3 (前月レンジ P/D)
    const pm = getPrevCalendarMonthUpTo(bars, t);
    if (!pm || !(pm.hi > pm.lo)) continue;

    const confirmedClose = bt.c;
    const pmPct = ((confirmedClose - pm.lo) / (pm.hi - pm.lo)) * 100;
    const bearPdOk = pmPct >= bearPdThreshold;
    const bullPdOk = pmPct <= bullPdThreshold;
    if (!bearPdOk && !bullPdOk) continue;

    const n = t + 1;
    const winStart = Math.max(1, n - p1WindowDays);
    const p2WinStart = Math.max(0, n - p2WindowDays);

    const bearRejectionOk = (k, level) => {
      if (!(bars[k].c < level)) return false;
      if (!p1RequireIntact) return true;
      for (let m = k + 1; m < n; m++) {
        if (!(bars[m].c < level)) return false;
      }
      return true;
    };
    const bullBounceOk = (k, level) => {
      if (!(bars[k].c > level)) return false;
      if (!p1RequireIntact) return true;
      for (let m = k + 1; m < n; m++) {
        if (!(bars[m].c > level)) return false;
      }
      return true;
    };

    // 原則1: 主採用マッチ（現行優先ルール）＋窓内の全該当リストも記録
    let bearLiqMatch = null;
    let bullLiqMatch = null;
    const bearAllSweeps = [];
    const bullAllSweeps = [];

    for (let k = n - 1; k >= winStart; k--) {
      const bk = bars[k];
      const pw = getPrevCalendarWeekAtCached(bars, weekStarts, k);
      const pdHigh = bars[k - 1].h;
      const pdLow = bars[k - 1].l;
      const pdDate = bars[k - 1].date;
      const lagDays = t - k;

      if (bearPdOk) {
        const bslSwing = lastBslSweptAt[k];
        if (pw && bk.h > pw.hi && bearRejectionOk(k, pw.hi)) {
          const m = { kind: 'pwHigh', level: pw.hi, levelDate: pw.label, sweepDate: bk.date, sweepIdx: k, lagDays };
          bearAllSweeps.push(m);
          if (!bearLiqMatch) bearLiqMatch = m;
        }
        if (bslSwing && bk.h > bslSwing.price && bearRejectionOk(k, bslSwing.price)) {
          const m = { kind: 'BSL', level: bslSwing.price, levelDate: bslSwing.date, sweepDate: bk.date, sweepIdx: k, lagDays };
          bearAllSweeps.push(m);
          if (!bearLiqMatch) bearLiqMatch = m;
        }
        if (bk.h > pdHigh && bearRejectionOk(k, pdHigh)) {
          const m = { kind: 'pdHigh', level: pdHigh, levelDate: pdDate, sweepDate: bk.date, sweepIdx: k, lagDays };
          bearAllSweeps.push(m);
          if (!bearLiqMatch) bearLiqMatch = m;
        }
      }

      if (bullPdOk) {
        const sslSwing = lastSslSweptAt[k];
        if (pw && bk.l < pw.lo && bullBounceOk(k, pw.lo)) {
          const m = { kind: 'pwLow', level: pw.lo, levelDate: pw.label, sweepDate: bk.date, sweepIdx: k, lagDays };
          bullAllSweeps.push(m);
          if (!bullLiqMatch) bullLiqMatch = m;
        }
        if (sslSwing && bk.l < sslSwing.price && bullBounceOk(k, sslSwing.price)) {
          const m = { kind: 'SSL', level: sslSwing.price, levelDate: sslSwing.date, sweepDate: bk.date, sweepIdx: k, lagDays };
          bullAllSweeps.push(m);
          if (!bullLiqMatch) bullLiqMatch = m;
        }
        if (bk.l < pdLow && bullBounceOk(k, pdLow)) {
          const m = { kind: 'pdLow', level: pdLow, levelDate: pdDate, sweepDate: bk.date, sweepIdx: k, lagDays };
          bullAllSweeps.push(m);
          if (!bullLiqMatch) bullLiqMatch = m;
        }
      }
    }

    // 原則2: IR と FVG を両方独立評価し、p2Mode に応じて採用判定
    let bearIrMatch = null;
    let bearFvgMatch = null;
    if (bearPdOk && bearLiqMatch) {
      for (let i = activeBearIrs.length - 1; i >= 0; i--) {
        const r = activeBearIrs[i];
        const startCheck = Math.max(r.testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].h >= r.price * 0.999 && bars[k].c < r.price) {
            bearIrMatch = { kind: 'Bearish IR', level: r.price, formDate: r.date, touchDate: bars[k].date, lagDays: t - k };
            break;
          }
        }
        if (bearIrMatch) break;
      }
      for (let i = activeBearFvgs.length - 1; i >= 0; i--) {
        const f = activeBearFvgs[i];
        const startCheck = Math.max(f.idx + 2, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].h >= f.bottom && bars[k].l <= f.top) {
            bearFvgMatch = { kind: 'Bearish FVG', level: f.ce, zone: { bottom: f.bottom, top: f.top }, formDate: f.date, touchDate: bars[k].date, lagDays: t - k };
            break;
          }
        }
        if (bearFvgMatch) break;
      }
    }

    let bullIrMatch = null;
    let bullFvgMatch = null;
    if (bullPdOk && bullLiqMatch) {
      for (let i = activeBullIrs.length - 1; i >= 0; i--) {
        const r = activeBullIrs[i];
        const startCheck = Math.max(r.testIdx, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].l <= r.price * 1.001 && bars[k].c > r.price) {
            bullIrMatch = { kind: 'Bullish IR', level: r.price, formDate: r.date, touchDate: bars[k].date, lagDays: t - k };
            break;
          }
        }
        if (bullIrMatch) break;
      }
      for (let i = activeBullFvgs.length - 1; i >= 0; i--) {
        const f = activeBullFvgs[i];
        const startCheck = Math.max(f.idx + 2, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          if (bars[k].l <= f.top && bars[k].h >= f.bottom) {
            bullFvgMatch = { kind: 'Bullish FVG', level: f.ce, zone: { bottom: f.bottom, top: f.top }, formDate: f.date, touchDate: bars[k].date, lagDays: t - k };
            break;
          }
        }
        if (bullFvgMatch) break;
      }
    }

    const resolveP2 = (irM, fvgM) => {
      if (p2Mode === 'ir_only') return irM;
      if (p2Mode === 'fvg_only') return fvgM;
      return irM || fvgM;
    };

    const bullP2 = resolveP2(bullIrMatch, bullFvgMatch);
    const bearP2 = resolveP2(bearIrMatch, bearFvgMatch);

    const pushSignal = (direction, liqMatch, allSweeps, irMatch, fvgMatch, p2Match) => {
      const forward = evaluateForwardOutcomes(bars, t, direction, BACKTEST_HORIZONS);
      const excursion = computeExcursion5d(bars, t, direction);
      const regInfo = regimes[t];
      const p2Type = irMatch && fvgMatch ? 'both' : (irMatch ? 'ir_only' : 'fvg_only');
      signals.push({
        index: t,
        date: bt.date,
        direction,
        close: bt.c,
        regime: regInfo.regime,
        regimeLabel: regInfo.label,
        pmPct,
        pmMonth: pm.month,
        liqKind: liqMatch.kind,
        liqLagDays: liqMatch.lagDays,
        allSweepKinds: [...new Set(allSweeps.map(s => s.kind))],
        p2PrimaryKind: p2Match.kind,
        p2Type,
        hasIr: Boolean(irMatch),
        hasFvg: Boolean(fvgMatch),
        outcomes: forward.outcomes,
        maxAdverse5dPct: forward.maxAdverse5dPct,
        excursion5d: excursion
      });
    };

    if (bullPdOk && bullLiqMatch && bullP2) {
      pushSignal('Bullish', bullLiqMatch, bullAllSweeps, bullIrMatch, bullFvgMatch, bullP2);
    }
    if (bearPdOk && bearLiqMatch && bearP2) {
      pushSignal('Bearish', bearLiqMatch, bearAllSweeps, bearIrMatch, bearFvgMatch, bearP2);
    }
  }

  return signals;
}

/**
 * 成立後5営業日以内の MFE（最大有利変動）と MAE（最大逆行）、途中終値リターンを算出する。
 */
export function computeExcursion5d(bars, signalIdx, direction) {
  const n = bars.length;
  const horizon = 5;
  if (signalIdx + horizon >= n) return null;
  const entryClose = bars[signalIdx].c;
  const isBear = direction === 'Bearish';

  let mfePct = 0;
  let mfeDay = 0;
  let maePct = 0;
  let maeDay = 0;
  let maxCloseFavPct = -Infinity;
  let maxCloseFavDay = 0;
  const dailyCloseReturns = [];

  for (let d = 1; d <= horizon; d++) {
    const b = bars[signalIdx + d];
    const favIntra = isBear
      ? ((entryClose - b.l) / entryClose) * 100
      : ((b.h - entryClose) / entryClose) * 100;
    const advIntra = isBear
      ? ((b.h - entryClose) / entryClose) * 100
      : ((entryClose - b.l) / entryClose) * 100;
    const closeRet = isBear
      ? ((entryClose - b.c) / entryClose) * 100
      : ((b.c - entryClose) / entryClose) * 100;

    if (favIntra > mfePct) {
      mfePct = favIntra;
      mfeDay = d;
    }
    if (advIntra > maePct) {
      maePct = advIntra;
      maeDay = d;
    }
    if (d <= 4 && closeRet > maxCloseFavPct) {
      maxCloseFavPct = closeRet;
      maxCloseFavDay = d;
    }
    dailyCloseReturns.push(closeRet);
  }

  return {
    mfePct,
    mfeDay,
    maePct,
    maeDay,
    maxCloseFav1to4Pct: maxCloseFavPct,
    maxCloseFav1to4Day: maxCloseFavDay,
    ret5d: dailyCloseReturns[4],
    dailyCloseReturns
  };
}

// ---------------------------------------------------------------------------
// 集計・フォーマットヘルパー
// ---------------------------------------------------------------------------

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function summarizeGroup(signals) {
  const count = signals.length;
  const out = { count };
  for (const h of BACKTEST_HORIZONS) {
    const valid = signals.map(s => s.outcomes?.[h]).filter(o => o && Number.isFinite(o.returnPct));
    const n = valid.length;
    const hits = valid.filter(o => o.isHit).length;
    const avg = n > 0 ? valid.reduce((a, o) => a + o.returnPct, 0) / n : null;
    const med = median(valid.map(o => o.returnPct));
    out[`h${h}`] = {
      n,
      hits,
      hitRate: n > 0 ? (hits / n) * 100 : null,
      avgReturn: avg,
      medReturn: med
    };
  }
  const excs = signals.map(s => s.excursion5d).filter(Boolean);
  out.avgMfe = excs.length > 0 ? excs.reduce((a, e) => a + e.mfePct, 0) / excs.length : null;
  out.avgMae = excs.length > 0 ? excs.reduce((a, e) => a + e.maePct, 0) / excs.length : null;
  out.medMfe = median(excs.map(e => e.mfePct));
  out.medMae = median(excs.map(e => e.maePct));
  return out;
}

function fmtPct(v, d = 1) {
  if (!Number.isFinite(v)) return '—';
  return `${v.toFixed(d)}%`;
}

function fmtSignedPct(v, d = 2) {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
}

function printSummaryRow(label, st) {
  console.log(
    `${label.padEnd(28)} | n=${String(st.count).padStart(4)} | ` +
    `1d: ${fmtPct(st.h1.hitRate).padStart(6)} (${fmtSignedPct(st.h1.avgReturn).padStart(7)}) | ` +
    `3d: ${fmtPct(st.h3.hitRate).padStart(6)} (${fmtSignedPct(st.h3.avgReturn).padStart(7)}) | ` +
    `5d: ${fmtPct(st.h5.hitRate).padStart(6)} (${fmtSignedPct(st.h5.avgReturn).padStart(7)}) | ` +
    `MFE=${fmtPct(st.avgMfe, 2)} MAE=${fmtPct(st.avgMae, 2)}`
  );
}

// ---------------------------------------------------------------------------
// メイン実行
// ---------------------------------------------------------------------------

export function runAllAnalysis() {
  const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const { confirmed } = filterConfirmedBars(raw.data);

  // 0. 前提再現確認（本番 runBacktest）
  const prodRes = runBacktest(raw.data);
  const prodBear5 = prodRes.summary.bearish.horizons[5];
  const prodDownBear = prodRes.regimeSummary.downtrend.bearish;

  console.log('=== 0. 前提再現確認（本番 runBacktest） ===');
  console.log(`確定足: ${prodRes.meta.confirmedCount}本 (${prodRes.meta.startDate}〜${prodRes.meta.endDate})`);
  console.log(`総シグナル: ${prodRes.summary.all.totalSignals}件 (Bullish ${prodRes.summary.bullish.totalSignals} / Bearish ${prodRes.summary.bearish.totalSignals})`);
  console.log(`Bearish 5日: 一致率 ${prodBear5.hitRatePct.toFixed(2)}% / 平均 ${prodBear5.avgReturnPct.toFixed(4)}%`);
  console.log(`下落局面×Bearish: ${prodDownBear.totalSignals}件 / 5日一致率 ${prodDownBear.horizons[5].hitRatePct.toFixed(2)}% / 平均 ${prodDownBear.horizons[5].avgReturnPct.toFixed(4)}%`);

  if (
    prodRes.meta.confirmedCount !== 2440 ||
    prodRes.meta.startDate !== '2016-12-08' ||
    prodRes.meta.endDate !== '2026-12-07' ||
    prodRes.summary.all.totalSignals !== 592 ||
    prodRes.summary.bullish.totalSignals !== 223 ||
    prodRes.summary.bearish.totalSignals !== 369 ||
    Math.abs(prodBear5.hitRatePct - 44.4444) > 0.05 ||
    Math.abs(prodBear5.avgReturnPct - (-0.2978)) > 0.01 ||
    prodDownBear.totalSignals !== 71 ||
    Math.abs(prodDownBear.horizons[5].hitRatePct - 32.3944) > 0.05 ||
    Math.abs(prodDownBear.horizons[5].avgReturnPct - (-0.9345)) > 0.01
  ) {
    throw new Error('前提の既知値と一致しません。分析を中止します。');
  }
  console.log('=> 前提の既知値と完全一致を確認 OK');

  // 0.5 分析用スキャナ（デフォルト）と本番 runBacktest の全件等価性検証
  const baseSignals = scanConfluenceVariant(confirmed, {});
  if (baseSignals.length !== prodRes.signals.length) {
    throw new Error(`等価性エラー: 件数不一致 ${baseSignals.length} vs ${prodRes.signals.length}`);
  }
  for (let i = 0; i < baseSignals.length; i++) {
    const a = baseSignals[i];
    const b = prodRes.signals[i];
    if (
      a.index !== b.index ||
      a.date !== b.date ||
      a.direction !== b.direction ||
      a.liqKind !== b.principles.liquidity.kind ||
      a.p2PrimaryKind !== b.principles.fvgIr.kind
    ) {
      throw new Error(`等価性エラー at #${i}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
  console.log('=> 分析スキャナ（デフォルト）と本番 runBacktest の全592件完全一致を確認 OK\n');

  const bearBase = baseSignals.filter(s => s.direction === 'Bearish');
  const bullBase = baseSignals.filter(s => s.direction === 'Bullish');

  // Step 1
  console.log('======================================================================');
  console.log('Step 1: 失敗分解（Bearish 369件 / 比較 Bullish 223件）');
  console.log('======================================================================');
  printSummaryRow('Bearish 全体', summarizeGroup(bearBase));
  printSummaryRow('Bullish 全体', summarizeGroup(bullBase));

  console.log('\n[1-1. 原則1 スイープ対象別（現行採用ルール：直近日優先、同日 pwHigh > BSL > pdHigh）]');
  for (const kind of ['pdHigh', 'pwHigh', 'BSL']) {
    printSummaryRow(`Bearish: ${kind}`, summarizeGroup(bearBase.filter(s => s.liqKind === kind)));
  }
  for (const kind of ['pdLow', 'pwLow', 'SSL']) {
    printSummaryRow(`Bullish: ${kind}`, summarizeGroup(bullBase.filter(s => s.liqKind === kind)));
  }

  console.log('\n[1-2. 原則2 種別（IRタッチのみ / FVG滞在のみ / 両方該当）]');
  for (const [k, label] of [['ir_only', 'IRタッチのみ'], ['fvg_only', 'FVG滞在のみ'], ['both', '両方該当']]) {
    printSummaryRow(`Bearish: ${label}`, summarizeGroup(bearBase.filter(s => s.p2Type === k)));
  }
  for (const [k, label] of [['ir_only', 'IRタッチのみ'], ['fvg_only', 'FVG滞在のみ'], ['both', '両方該当']]) {
    printSummaryRow(`Bullish: ${label}`, summarizeGroup(bullBase.filter(s => s.p2Type === k)));
  }

  console.log('\n[1-3. 原則3 P/D 帯域別]');
  for (const [label, fn] of [
    ['50-60%', s => s.pmPct >= 50 && s.pmPct < 60],
    ['60-62%', s => s.pmPct >= 60 && s.pmPct < 62],
    ['62-79% (OTE)', s => s.pmPct >= 62 && s.pmPct < 79],
    ['79%以上', s => s.pmPct >= 79],
    ['  うち 79-100%', s => s.pmPct >= 79 && s.pmPct <= 100],
    ['  うち 100%超', s => s.pmPct > 100]
  ]) {
    printSummaryRow(`Bearish: ${label}`, summarizeGroup(bearBase.filter(fn)));
  }

  console.log('\n[1-4. 負け方の型（主分類: 5日勝敗 × 日中MFE 0.5%閾値 / 参考: 途中1-4日終値基準）]');
  for (const [name, grp] of [['Bearish', bearBase], ['Bullish', bullBase]]) {
    const valid = grp.filter(s => s.excursion5d);
    const totalN = valid.length;
    const wins = valid.filter(s => s.excursion5d.ret5d > 0);
    const losses = valid.filter(s => s.excursion5d.ret5d <= 0);
    console.log(`  --- ${name} (n=${totalN}) ---`);
    for (const [label, arr] of [
      ['順調に推移（5日勝ち）', wins],
      ['有利後に戻され（負け & MFE>=0.5%）', losses.filter(s => s.excursion5d.mfePct >= 0.5)],
      ['一度も有利なく逆行（負け & MFE<0.5%）', losses.filter(s => s.excursion5d.mfePct < 0.5)]
    ]) {
      const st = summarizeGroup(arr);
      console.log(`    ${label.padEnd(36)} | n=${String(arr.length).padStart(3)} (${(arr.length / totalN * 100).toFixed(1).padStart(5)}%) | 5dAvg=${fmtSignedPct(st.h5.avgReturn).padStart(7)} | MFE=${fmtPct(st.avgMfe, 2)} | MAE=${fmtPct(st.avgMae, 2)}`);
    }
  }

  // Step 2
  console.log('\n======================================================================');
  console.log('Step 2: 補正感度（アブレーション）全期間 2016-12-08〜2026-12-07');
  console.log('======================================================================');

  const variants = [
    { id: 'Base', label: '現行定義（基準）', opts: {} },
    { id: 'V1', label: '原則3 閾値 55%', opts: { bearPdThreshold: 55, bullPdThreshold: 45 } },
    { id: 'V2', label: '原則3 閾値 60%', opts: { bearPdThreshold: 60, bullPdThreshold: 40 } },
    { id: 'V3', label: '原則2 IRタッチ型のみ', opts: { p2Mode: 'ir_only' } },
    { id: 'V4', label: '原則2 FVG滞在型のみ', opts: { p2Mode: 'fvg_only' } },
    { id: 'V5', label: '原則1 窓 3日→5日', opts: { p1WindowDays: 5 } },
    { id: 'V6', label: '原則1 維持条件を外す', opts: { p1RequireIntact: false } },
    { id: 'V7', label: '原則2 窓 3日→5日', opts: { p2WindowDays: 5 } }
  ];

  const variantResults = {};
  for (const v of variants) {
    const sigs = scanConfluenceVariant(confirmed, v.opts);
    const bear = sigs.filter(s => s.direction === 'Bearish');
    const bull = sigs.filter(s => s.direction === 'Bullish');
    variantResults[v.id] = { ...v, bear, bull, bearSum: summarizeGroup(bear), bullSum: summarizeGroup(bull) };
    printSummaryRow(`${v.id}: ${v.label}`, variantResults[v.id].bearSum);
  }

  // Step 3
  console.log('\n======================================================================');
  console.log('Step 3: 分割検証（探索期 2016-12-08〜2021-12-31 vs 検証期 2022-01-01〜2026-12-07）');
  console.log('======================================================================');

  const isInSample = (date) => date >= '2016-12-08' && date <= '2021-12-31';
  const isOutSample = (date) => date >= '2022-01-01' && date <= '2026-12-07';
  const baseInBear = summarizeGroup(variantResults.Base.bear.filter(s => isInSample(s.date)));
  const baseOutBear = summarizeGroup(variantResults.Base.bear.filter(s => isOutSample(s.date)));

  for (const v of variants) {
    const inBear = summarizeGroup(variantResults[v.id].bear.filter(s => isInSample(s.date)));
    const outBear = summarizeGroup(variantResults[v.id].bear.filter(s => isOutSample(s.date)));
    const dInHit = inBear.h5.hitRate - baseInBear.h5.hitRate;
    const dInAvg = inBear.h5.avgReturn - baseInBear.h5.avgReturn;
    const dOutHit = outBear.h5.hitRate - baseOutBear.h5.hitRate;
    const dOutAvg = outBear.h5.avgReturn - baseOutBear.h5.avgReturn;
    console.log(
      `${v.id.padEnd(4)} | 探索 n=${String(inBear.count).padStart(3)} ` +
      `5d=${fmtPct(inBear.h5.hitRate).padStart(5)}(${fmtSignedPct(dInHit, 1).padStart(6)}) ` +
      `avg=${fmtSignedPct(inBear.h5.avgReturn).padStart(7)}(${fmtSignedPct(dInAvg).padStart(7)}) ` +
      `med=${fmtSignedPct(inBear.h5.medReturn).padStart(7)} | ` +
      `検証 n=${String(outBear.count).padStart(3)} ` +
      `5d=${fmtPct(outBear.h5.hitRate).padStart(5)}(${fmtSignedPct(dOutHit, 1).padStart(6)}) ` +
      `avg=${fmtSignedPct(outBear.h5.avgReturn).padStart(7)}(${fmtSignedPct(dOutAvg).padStart(7)}) ` +
      `med=${fmtSignedPct(outBear.h5.medReturn).padStart(7)}`
    );
  }

  return { prodRes, baseSignals, variantResults };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runAllAnalysis();
}
