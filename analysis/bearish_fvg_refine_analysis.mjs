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
 * 成立後5営業日以内の MFE（最大有利変動）と MAE（最大逆行）を算出する。
 */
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

/**
 * 原則2「FVG滞在」の精緻化条件を切り替え可能な厳密判定スキャナ（分析専用）。
 * デフォルトオプションは js/smc_engine.js の scanConfluenceStrictIncremental と 100% 等価。
 *
 * options:
 * - p2Mode: 'both' | 'ir_only' | 'fvg_only'（デフォルト 'both'）
 * - fvgRequireReject: boolean（反落/反発確認：窓内でゾーン重なり足 k または翌営業日 k+1<=t の終値が Bearish<=CE / Bullish>=CE）
 * - fvgMaxAgeDays: number | null（鮮度：FVG形成日[3本パターンの3本目 = f.idx + 1]から評価日 t まで <= fvgMaxAgeDays 営業日）
 * - fvgRequireHalfUnfilled: boolean（埋め率：FVG形成後から評価日までの最高値 < CE [Bearish] / 最安値 > CE [Bullish]）
 */
export function scanConfluenceFvgRefine(confirmedBars, options = {}) {
  const {
    p2Mode = 'both',
    fvgRequireReject = false,
    fvgMaxAgeDays = null,
    fvgRequireHalfUnfilled = false
  } = options;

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

    // 3) 未全埋め FVG 埋め率更新（評価日 t の高安も含めて更新される）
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
      // 3本パターン: bar1=t-2, bar2(中央)=t-1, bar3(形成日)=t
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
    if (bPrev2.l > bt.h) {
      const top = bPrev2.l;
      const bottom = bt.h;
      // 3本パターン: bar1=t-2, bar2(中央)=t-1, bar3(形成日)=t
      activeBearFvgs.push({
        idx: t - 1,
        formIdx: t,
        date: bPrev1.date,
        formDate: bt.date,
        bottom,
        top,
        ce: (top + bottom) / 2,
        maxTouch: bottom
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

    // 5) 原則3 (前月レンジ P/D) — 現行定義どおり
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

    // 原則1 — 現行定義どおり
    let bearLiqMatch = null;
    let bullLiqMatch = null;
    for (let k = n - 1; k >= winStart; k--) {
      const bk = bars[k];
      const pw = getPrevCalendarWeekAtCached(bars, weekStarts, k);
      const pdHigh = bars[k - 1].h;
      const pdLow = bars[k - 1].l;
      const pdDate = bars[k - 1].date;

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

    // 原則2: IR と 精緻化 FVG を独立評価
    let bearIrMatch = null;
    let bearFvgMatch = null;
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

      for (let i = activeBearFvgs.length - 1; i >= 0; i--) {
        const f = activeBearFvgs[i];
        // 鮮度: FVG形成日（3本目の日 = f.formIdx = f.idx + 1）から評価日 t まで <= fvgMaxAgeDays 営業日
        if (fvgMaxAgeDays !== null && (t - f.formIdx) > fvgMaxAgeDays) continue;
        // 埋め率: FVG形成後から評価日までの最高値がゾーンの CE 未満（評価日タッチも含め f.maxTouch に反映済）
        if (fvgRequireHalfUnfilled && !(f.maxTouch < f.ce)) continue;

        const startCheck = Math.max(f.idx + 2, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          const overlaps = bars[k].h >= f.bottom && bars[k].l <= f.top;
          if (!overlaps) continue;
          // 反落確認: 重なった足 k またはその翌営業日 k+1（ただし評価日 t 以内）が終値 <= CE
          if (fvgRequireReject) {
            const rejectOk = bars[k].c <= f.ce || (k + 1 <= t && bars[k + 1].c <= f.ce);
            if (!rejectOk) continue;
          }
          bearFvgMatch = {
            kind: 'Bearish FVG',
            level: f.ce,
            zone: { bottom: f.bottom, top: f.top },
            formDate: f.formDate,
            ageDays: t - f.formIdx,
            maxTouch: f.maxTouch,
            touchDate: bars[k].date
          };
          break;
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
            bullIrMatch = { kind: 'Bullish IR', level: r.price, formDate: r.date, touchDate: bars[k].date };
            break;
          }
        }
        if (bullIrMatch) break;
      }

      for (let i = activeBullFvgs.length - 1; i >= 0; i--) {
        const f = activeBullFvgs[i];
        // 鮮度（鏡像同一）: FVG形成日（3本目の日 = f.formIdx）から評価日 t まで <= fvgMaxAgeDays 営業日
        if (fvgMaxAgeDays !== null && (t - f.formIdx) > fvgMaxAgeDays) continue;
        // 埋め率（鏡像）: FVG形成後から評価日までの最安値がゾーンの CE 超（半分も埋められていない）
        if (fvgRequireHalfUnfilled && !(f.minTouch > f.ce)) continue;

        const startCheck = Math.max(f.idx + 2, p2WinStart);
        for (let k = n - 1; k >= startCheck; k--) {
          const overlaps = bars[k].l <= f.top && bars[k].h >= f.bottom;
          if (!overlaps) continue;
          // 反発確認（鏡像）: 重なった足 k またはその翌営業日 k+1（評価日 t 以内）が終値 >= CE
          if (fvgRequireReject) {
            const bounceOk = bars[k].c >= f.ce || (k + 1 <= t && bars[k + 1].c >= f.ce);
            if (!bounceOk) continue;
          }
          bullFvgMatch = {
            kind: 'Bullish FVG',
            level: f.ce,
            zone: { bottom: f.bottom, top: f.top },
            formDate: f.formDate,
            ageDays: t - f.formIdx,
            minTouch: f.minTouch,
            touchDate: bars[k].date
          };
          break;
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

    const pushSignal = (direction, liqMatch, irMatch, fvgMatch, p2Match) => {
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
        liqKind: liqMatch.kind,
        p2PrimaryKind: p2Match.kind,
        p2Type,
        hasIr: Boolean(irMatch),
        hasFvg: Boolean(fvgMatch),
        outcomes: forward.outcomes,
        excursion5d: excursion
      });
    };

    if (bullPdOk && bullLiqMatch && bullP2) {
      pushSignal('Bullish', bullLiqMatch, bullIrMatch, bullFvgMatch, bullP2);
    }
    if (bearPdOk && bearLiqMatch && bearP2) {
      pushSignal('Bearish', bearLiqMatch, bearIrMatch, bearFvgMatch, bearP2);
    }
  }

  return signals;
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

function fmtDelta(v, d = 1, unit = 'pt') {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}${unit}`;
}

export const VARIANTS = [
  { id: 'Base', label: '現行定義（IR OR FVG滞在）', opts: {} },
  { id: 'V3', label: 'IRタッチのみ', opts: { p2Mode: 'ir_only' } },
  { id: 'W1', label: 'IR OR FVG滞在（反落確認つき）', opts: { fvgRequireReject: true } },
  { id: 'W2', label: 'IR OR FVG滞在（鮮度10日以内）', opts: { fvgMaxAgeDays: 10 } },
  { id: 'W3', label: 'IR OR FVG滞在（埋め率CE未満）', opts: { fvgRequireHalfUnfilled: true } },
  { id: 'W4', label: 'IR OR FVG滞在（反落確認＋埋め率CE未満）', opts: { fvgRequireReject: true, fvgRequireHalfUnfilled: true } },
  { id: 'W5', label: 'FVG滞在（反落確認つき）のみ', opts: { p2Mode: 'fvg_only', fvgRequireReject: true } }
];

const isInSample = (date) => date >= '2016-12-08' && date <= '2021-12-31';
const isOutSample = (date) => date >= '2022-01-01' && date <= '2026-12-07';

export function runFvgRefineAnalysis() {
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

  // 等価性確認（Base）
  const baseSignals = scanConfluenceFvgRefine(confirmed, {});
  if (baseSignals.length !== prodRes.signals.length) {
    throw new Error(`Base等価性エラー: 件数不一致 ${baseSignals.length} vs ${prodRes.signals.length}`);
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
      throw new Error(`Base等価性エラー at #${i}`);
    }
  }
  console.log('=> 前提既知値および分析スキャナ（Base）と本番 runBacktest の全592件完全一致 OK');

  // OHLC整合確認（W3 vs W4 の論理関係検証用）
  const badOhlc = confirmed.filter(b => b.c > b.h || b.c < b.l);
  console.log(`=> OHLC整合チェック (c <= h && c >= l): 異常足 ${badOhlc.length}本`);

  // 先読み防止検証（中間地点 2021-12-31 で切り取った結果と全期間結果の完全一致を全バリアントで確認）
  const cutIdx = confirmed.findIndex(b => b.date > '2021-12-31');
  const truncated = confirmed.slice(0, cutIdx);
  for (const v of VARIANTS) {
    const fullSig = scanConfluenceFvgRefine(confirmed, v.opts).filter(s => s.index < cutIdx);
    const truncSig = scanConfluenceFvgRefine(truncated, v.opts);
    if (fullSig.length !== truncSig.length) {
      throw new Error(`先読み検出 (${v.id}): 件数不一致 ${fullSig.length} vs ${truncSig.length}`);
    }
    for (let i = 0; i < fullSig.length; i++) {
      if (fullSig[i].index !== truncSig[i].index || fullSig[i].direction !== truncSig[i].direction) {
        throw new Error(`先読み検出 (${v.id}) at #${i}`);
      }
    }
  }
  console.log('=> 全バリアント先読み防止チェック（2021-12-31 切断一致） OK\n');

  // 全バリアント実行
  const results = {};
  for (const v of VARIANTS) {
    const sigs = scanConfluenceFvgRefine(confirmed, v.opts);
    const bear = sigs.filter(s => s.direction === 'Bearish');
    const bull = sigs.filter(s => s.direction === 'Bullish');
    results[v.id] = {
      ...v,
      all: sigs,
      bear,
      bull,
      bearFull: summarizeGroup(bear),
      bearIn: summarizeGroup(bear.filter(s => isInSample(s.date))),
      bearOut: summarizeGroup(bear.filter(s => isOutSample(s.date))),
      bearUp: summarizeGroup(bear.filter(s => s.regime === 'uptrend')),
      bearDown: summarizeGroup(bear.filter(s => s.regime === 'downtrend')),
      bearUnk: summarizeGroup(bear.filter(s => s.regime === 'unclassified')),
      bullFull: summarizeGroup(bull),
      bullIn: summarizeGroup(bull.filter(s => isInSample(s.date))),
      bullOut: summarizeGroup(bull.filter(s => isOutSample(s.date))),
      bullUp: summarizeGroup(bull.filter(s => s.regime === 'uptrend')),
      bullDown: summarizeGroup(bull.filter(s => s.regime === 'downtrend')),
      bullUnk: summarizeGroup(bull.filter(s => s.regime === 'unclassified'))
    };
  }

  // W3 vs W4 差分チェック
  const w3BearDates = results.W3.bear.map(s => s.date).join(',');
  const w4BearDates = results.W4.bear.map(s => s.date).join(',');
  const w3BullDates = results.W3.bull.map(s => s.date).join(',');
  const w4BullDates = results.W4.bull.map(s => s.date).join(',');
  console.log(`=== W3 vs W4 集合比較 ===`);
  console.log(`Bearish 一致: ${w3BearDates === w4BearDates} (W3=${results.W3.bear.length}, W4=${results.W4.bear.length})`);
  console.log(`Bullish 一致: ${w3BullDates === w4BullDates} (W3=${results.W3.bull.length}, W4=${results.W4.bull.length})\n`);

  // 1. Bearish 全期間表
  console.log('=== 1. Bearish 全期間（2016-12-08〜2026-12-07） ===');
  const bBase = results.Base.bearFull;
  for (const v of VARIANTS) {
    const st = results[v.id].bearFull;
    console.log(
      `${v.id.padEnd(4)} | n=${String(st.count).padStart(3)} | ` +
      `1d: ${fmtPct(st.h1.hitRate).padStart(5)} avg=${fmtSignedPct(st.h1.avgReturn).padStart(7)} med=${fmtSignedPct(st.h1.medReturn).padStart(7)} | ` +
      `3d: ${fmtPct(st.h3.hitRate).padStart(5)} avg=${fmtSignedPct(st.h3.avgReturn).padStart(7)} med=${fmtSignedPct(st.h3.medReturn).padStart(7)} | ` +
      `5d: ${fmtPct(st.h5.hitRate).padStart(5)}(${fmtDelta(st.h5.hitRate - bBase.h5.hitRate).padStart(6)}) ` +
      `avg=${fmtSignedPct(st.h5.avgReturn).padStart(7)}(${fmtDelta(st.h5.avgReturn - bBase.h5.avgReturn, 2).padStart(7)}) ` +
      `med=${fmtSignedPct(st.h5.medReturn).padStart(7)} | MFE=${fmtPct(st.avgMfe, 2)} MAE=${fmtPct(st.avgMae, 2)}`
    );
  }

  // 2. Bearish 分割検証表
  console.log('\n=== 2. Bearish 分割検証（探索期 2016-2021 vs 検証期 2022-2026） ===');
  const bInBase = results.Base.bearIn;
  const bOutBase = results.Base.bearOut;
  for (const v of VARIANTS) {
    const si = results[v.id].bearIn;
    const so = results[v.id].bearOut;
    console.log(
      `${v.id.padEnd(4)} | 探索 n=${String(si.count).padStart(3)} ` +
      `5d=${fmtPct(si.h5.hitRate).padStart(5)}(${fmtDelta(si.h5.hitRate - bInBase.h5.hitRate).padStart(6)}) ` +
      `avg=${fmtSignedPct(si.h5.avgReturn).padStart(7)}(${fmtDelta(si.h5.avgReturn - bInBase.h5.avgReturn, 2).padStart(7)}) ` +
      `med=${fmtSignedPct(si.h5.medReturn).padStart(7)}(${fmtDelta(si.h5.medReturn - bInBase.h5.medReturn, 2).padStart(7)}) | ` +
      `検証 n=${String(so.count).padStart(3)} ` +
      `5d=${fmtPct(so.h5.hitRate).padStart(5)}(${fmtDelta(so.h5.hitRate - bOutBase.h5.hitRate).padStart(6)}) ` +
      `avg=${fmtSignedPct(so.h5.avgReturn).padStart(7)}(${fmtDelta(so.h5.avgReturn - bOutBase.h5.avgReturn, 2).padStart(7)}) ` +
      `med=${fmtSignedPct(so.h5.medReturn).padStart(7)}(${fmtDelta(so.h5.medReturn - bOutBase.h5.medReturn, 2).padStart(7)})`
    );
  }

  // 3. Bearish 地合い別（200日SMAレジーム）
  console.log('\n=== 3. Bearish 地合い別（200日SMAレジーム） ===');
  const bDownBase = results.Base.bearDown;
  for (const v of VARIANTS) {
    const su = results[v.id].bearUp;
    const sd = results[v.id].bearDown;
    const sk = results[v.id].bearUnk;
    console.log(
      `${v.id.padEnd(4)} | 上昇 n=${String(su.count).padStart(3)} 5d=${fmtPct(su.h5.hitRate).padStart(5)} avg=${fmtSignedPct(su.h5.avgReturn).padStart(7)} med=${fmtSignedPct(su.h5.medReturn).padStart(7)} | ` +
      `下落 n=${String(sd.count).padStart(3)} 5d=${fmtPct(sd.h5.hitRate).padStart(5)}(${fmtDelta(sd.h5.hitRate - bDownBase.h5.hitRate).padStart(6)}) ` +
      `avg=${fmtSignedPct(sd.h5.avgReturn).padStart(7)}(${fmtDelta(sd.h5.avgReturn - bDownBase.h5.avgReturn, 2).padStart(7)}) ` +
      `med=${fmtSignedPct(sd.h5.medReturn).padStart(7)}(${fmtDelta(sd.h5.medReturn - bDownBase.h5.medReturn, 2).padStart(7)}) | ` +
      `不明 n=${String(sk.count).padStart(2)}`
    );
  }

  // 4. 事前登録合格基準チェック
  console.log('\n=== 4. 合格基準チェック（Bearish 5日） ===');
  for (const v of VARIANTS) {
    if (v.id === 'Base') continue;
    const si = results[v.id].bearIn.h5;
    const so = results[v.id].bearOut.h5;
    const sd = results[v.id].bearDown.h5;
    const bi = bInBase.h5;
    const bo = bOutBase.h5;
    const bd = bDownBase.h5;

    const inHitOk = si.hitRate > bi.hitRate;
    const inAvgOk = si.avgReturn > bi.avgReturn;
    const inMedOk = si.medReturn > bi.medReturn;
    const inOk = inHitOk && (inAvgOk || inMedOk);

    const outHitOk = so.hitRate > bo.hitRate;
    const outAvgOk = so.avgReturn > bo.avgReturn;
    const outMedOk = so.medReturn > bo.medReturn;
    const outOk = outHitOk && (outAvgOk || outMedOk);

    const downHitOk = sd.hitRate >= bd.hitRate;
    const downAvgOk = sd.avgReturn >= bd.avgReturn;
    const downMedOk = sd.medReturn >= bd.medReturn;
    const downOk = downHitOk && downAvgOk && downMedOk;

    const pass = inOk && outOk && downOk;
    console.log(
      `${v.id.padEnd(4)} | 判定=${pass ? '採用候補' : '棄却    '} | ` +
      `探索(率:${inHitOk} 平:${inAvgOk} 中:${inMedOk})=>${inOk} | ` +
      `検証(率:${outHitOk} 平:${outAvgOk} 中:${outMedOk})=>${outOk} | ` +
      `下落(率:${downHitOk} 平:${downAvgOk} 中:${downMedOk})=>${downOk}`
    );
  }

  // 5. FVG滞在単独（IR除外）での各条件の効果分解（参考診断）
  console.log('\n=== 5. 参考診断：FVG滞在単独（IR除外）での各精緻化条件の効き方（Bearish） ===');
  const fvgOnlyConfigs = [
    { id: 'FVG_Base', label: 'FVG滞在のみ（現行=V4）', opts: { p2Mode: 'fvg_only' } },
    { id: 'FVG_Reject(W5)', label: 'FVG滞在（反落確認）のみ=W5', opts: { p2Mode: 'fvg_only', fvgRequireReject: true } },
    { id: 'FVG_Fresh10', label: 'FVG滞在（鮮度10日）のみ', opts: { p2Mode: 'fvg_only', fvgMaxAgeDays: 10 } },
    { id: 'FVG_HalfCE', label: 'FVG滞在（埋め率CE未満）のみ', opts: { p2Mode: 'fvg_only', fvgRequireHalfUnfilled: true } }
  ];
  const baseIrSet = new Set(results.V3.bear.map(s => s.date));
  for (const c of fvgOnlyConfigs) {
    const bear = scanConfluenceFvgRefine(confirmed, c.opts).filter(s => s.direction === 'Bearish');
    const pureFvg = bear.filter(s => !baseIrSet.has(s.date)); // IRなし純FVG分
    const stAll = summarizeGroup(bear);
    const stPure = summarizeGroup(pureFvg);
    const stPureIn = summarizeGroup(pureFvg.filter(s => isInSample(s.date)));
    const stPureOut = summarizeGroup(pureFvg.filter(s => isOutSample(s.date)));
    const stPureDown = summarizeGroup(pureFvg.filter(s => s.regime === 'downtrend'));
    console.log(
      `${c.id.padEnd(15)} | FVG全体 n=${String(stAll.count).padStart(3)} 5d=${fmtPct(stAll.h5.hitRate).padStart(5)} avg=${fmtSignedPct(stAll.h5.avgReturn).padStart(7)} med=${fmtSignedPct(stAll.h5.medReturn).padStart(7)} | ` +
      `うち純FVG(IR無) n=${String(stPure.count).padStart(3)} 5d=${fmtPct(stPure.h5.hitRate).padStart(5)} avg=${fmtSignedPct(stPure.h5.avgReturn).padStart(7)} med=${fmtSignedPct(stPure.h5.medReturn).padStart(7)} ` +
      `[探索 ${stPureIn.count}件 ${fmtPct(stPureIn.h5.hitRate)}/${fmtSignedPct(stPureIn.h5.avgReturn)} | 検証 ${stPureOut.count}件 ${fmtPct(stPureOut.h5.hitRate)}/${fmtSignedPct(stPureOut.h5.avgReturn)} | 下落 ${stPureDown.count}件 ${fmtPct(stPureDown.h5.hitRate)}/${fmtSignedPct(stPureDown.h5.avgReturn)}]`
    );
  }

  // 6. Bullish 鏡像（全バリアント全期間＋分割検証＋地合い別）
  console.log('\n=== 6. Bullish 鏡像：全期間・分割検証・地合い別 ===');
  const bullBase = results.Base.bullFull;
  const bullInBase = results.Base.bullIn;
  const bullOutBase = results.Base.bullOut;
  for (const v of VARIANTS) {
    const st = results[v.id].bullFull;
    const si = results[v.id].bullIn;
    const so = results[v.id].bullOut;
    const su = results[v.id].bullUp;
    const sd = results[v.id].bullDown;
    console.log(
      `${v.id.padEnd(4)} | 全期間 n=${String(st.count).padStart(3)} ` +
      `1d=${fmtPct(st.h1.hitRate)}(${fmtSignedPct(st.h1.avgReturn)}) ` +
      `3d=${fmtPct(st.h3.hitRate)}(${fmtSignedPct(st.h3.avgReturn)}) ` +
      `5d=${fmtPct(st.h5.hitRate)}(${fmtDelta(st.h5.hitRate - bullBase.h5.hitRate)}) ` +
      `avg=${fmtSignedPct(st.h5.avgReturn)}(${fmtDelta(st.h5.avgReturn - bullBase.h5.avgReturn, 2)}) ` +
      `med=${fmtSignedPct(st.h5.medReturn)} | ` +
      `探索 n=${String(si.count).padStart(3)} ${fmtPct(si.h5.hitRate)}(${fmtDelta(si.h5.hitRate - bullInBase.h5.hitRate)}) avg=${fmtSignedPct(si.h5.avgReturn)} med=${fmtSignedPct(si.h5.medReturn)} | ` +
      `検証 n=${String(so.count).padStart(3)} ${fmtPct(so.h5.hitRate)}(${fmtDelta(so.h5.hitRate - bullOutBase.h5.hitRate)}) avg=${fmtSignedPct(so.h5.avgReturn)} med=${fmtSignedPct(so.h5.medReturn)} | ` +
      `上昇 n=${String(su.count).padStart(3)} ${fmtPct(su.h5.hitRate)}/${fmtSignedPct(su.h5.avgReturn)} | ` +
      `下落 n=${String(sd.count).padStart(3)} ${fmtPct(sd.h5.hitRate)}/${fmtSignedPct(sd.h5.avgReturn)}`
    );
  }

  // 7. 深掘り診断：各精緻化条件が「純FVG（IRなし）」をどう選別したか（残存 vs 除外）
  console.log('\n=== 7. 深掘り診断：純FVG（IRなし 249件）の残存 vs 除外（Bearish） ===');
  const basePureBear = results.Base.bear.filter(s => s.p2Type === 'fvg_only');
  for (const vid of ['W1', 'W2', 'W3']) {
    const keptSet = new Set(results[vid].bear.map(s => s.date));
    const kept = basePureBear.filter(s => keptSet.has(s.date));
    const dropped = basePureBear.filter(s => !keptSet.has(s.date));
    const sk = summarizeGroup(kept);
    const sd = summarizeGroup(dropped);
    const skDown = summarizeGroup(kept.filter(s => s.regime === 'downtrend'));
    const sdDown = summarizeGroup(dropped.filter(s => s.regime === 'downtrend'));
    console.log(
      `${vid} 残存純FVG: n=${String(sk.count).padStart(3)} 5d=${fmtPct(sk.h5.hitRate)} avg=${fmtSignedPct(sk.h5.avgReturn)} med=${fmtSignedPct(sk.h5.medReturn)} | ` +
      `下落 n=${String(skDown.count).padStart(2)} ${fmtPct(skDown.h5.hitRate)}/${fmtSignedPct(skDown.h5.avgReturn)} (med ${fmtSignedPct(skDown.h5.medReturn)})`
    );
    console.log(
      `${vid} 除外純FVG: n=${String(sd.count).padStart(3)} 5d=${fmtPct(sd.h5.hitRate)} avg=${fmtSignedPct(sd.h5.avgReturn)} med=${fmtSignedPct(sd.h5.medReturn)} | ` +
      `下落 n=${String(sdDown.count).padStart(2)} ${fmtPct(sdDown.h5.hitRate)}/${fmtSignedPct(sdDown.h5.avgReturn)} (med ${fmtSignedPct(sdDown.h5.medReturn)})`
    );
  }

  // 8. 深掘り診断：Bullish 鏡像の詳細（W2 / V3 / Base の1/3/5日・中央値・純FVG残存vs除外・MFE/MAE）
  console.log('\n=== 8. Bullish 鏡像 詳細表（Base / V3 / W2） ===');
  for (const vid of ['Base', 'V3', 'W2']) {
    const r = results[vid];
    const st = r.bullFull;
    console.log(
      `${vid.padEnd(4)} | n=${String(st.count).padStart(3)} | ` +
      `1d: ${fmtPct(st.h1.hitRate)} avg=${fmtSignedPct(st.h1.avgReturn)} med=${fmtSignedPct(st.h1.medReturn)} | ` +
      `3d: ${fmtPct(st.h3.hitRate)} avg=${fmtSignedPct(st.h3.avgReturn)} med=${fmtSignedPct(st.h3.medReturn)} | ` +
      `5d: ${fmtPct(st.h5.hitRate)} avg=${fmtSignedPct(st.h5.avgReturn)} med=${fmtSignedPct(st.h5.medReturn)} | ` +
      `MFE=${fmtPct(st.avgMfe, 2)} MAE=${fmtPct(st.avgMae, 2)} | ` +
      `上昇(n=${r.bullUp.count}): ${fmtPct(r.bullUp.h5.hitRate)}/${fmtSignedPct(r.bullUp.h5.avgReturn)}/med${fmtSignedPct(r.bullUp.h5.medReturn)} | ` +
      `下落(n=${r.bullDown.count}): ${fmtPct(r.bullDown.h5.hitRate)}/${fmtSignedPct(r.bullDown.h5.avgReturn)}/med${fmtSignedPct(r.bullDown.h5.medReturn)} | ` +
      `分類不能(n=${r.bullUnk.count})`
    );
  }
  const basePureBull = results.Base.bull.filter(s => s.p2Type === 'fvg_only');
  const w2BullSet = new Set(results.W2.bull.map(s => s.date));
  const w2PureBullKept = summarizeGroup(basePureBull.filter(s => w2BullSet.has(s.date)));
  const w2PureBullDrop = summarizeGroup(basePureBull.filter(s => !w2BullSet.has(s.date)));
  console.log(
    `Bullish W2 残存純FVG: n=${w2PureBullKept.count} 5d=${fmtPct(w2PureBullKept.h5.hitRate)} avg=${fmtSignedPct(w2PureBullKept.h5.avgReturn)} med=${fmtSignedPct(w2PureBullKept.h5.medReturn)} | ` +
    `除外純FVG: n=${w2PureBullDrop.count} 5d=${fmtPct(w2PureBullDrop.h5.hitRate)} avg=${fmtSignedPct(w2PureBullDrop.h5.avgReturn)} med=${fmtSignedPct(w2PureBullDrop.h5.medReturn)}`
  );

  // 9. W2 下落局面×Bearish の分割検証（探索期 vs 検証期）
  console.log('\n=== 9. 下落局面×Bearish の分割内訳（Base / V3 / W2） ===');
  for (const vid of ['Base', 'V3', 'W2']) {
    const downAll = results[vid].bear.filter(s => s.regime === 'downtrend');
    const downIn = summarizeGroup(downAll.filter(s => isInSample(s.date)));
    const downOut = summarizeGroup(downAll.filter(s => isOutSample(s.date)));
    console.log(
      `${vid.padEnd(4)} | 下落探索 n=${String(downIn.count).padStart(2)} 5d=${fmtPct(downIn.h5.hitRate)} avg=${fmtSignedPct(downIn.h5.avgReturn)} med=${fmtSignedPct(downIn.h5.medReturn)} | ` +
      `下落検証 n=${String(downOut.count).padStart(2)} 5d=${fmtPct(downOut.h5.hitRate)} avg=${fmtSignedPct(downOut.h5.avgReturn)} med=${fmtSignedPct(downOut.h5.medReturn)}`
    );
  }

  // 10. W2 検証期 Bearish のテール確認（なぜ平均が -0.60% か）
  console.log('\n=== 10. W2 検証期 Bearish のワースト5件 ===');
  const w2OutSorted = [...results.W2.bear.filter(s => isOutSample(s.date))]
    .sort((a, b) => a.outcomes[5].returnPct - b.outcomes[5].returnPct);
  for (const s of w2OutSorted.slice(0, 8)) {
    console.log(`  ${s.date} | ${s.regime} | p2=${s.p2Type} (${s.p2PrimaryKind}) | 5d=${fmtSignedPct(s.outcomes[5].returnPct)}`);
  }

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runFvgRefineAnalysis();
}
