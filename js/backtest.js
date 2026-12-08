import { filterConfirmedBars, evaluateConfluenceStrict } from './smc_engine.js';

export const BACKTEST_HORIZONS = [1, 3, 5];

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * 成立日 signalIdx 以降の確定足から、翌1・3・5営業日の方向調整済みリターンと
 * 成立後5営業日以内の最大逆行幅（MAE: 不利方向への最大変動 %）を算出する。
 *
 * - Bullish: 上昇がプラス、逆行方向は下落（日中の安値 l 基準）
 * - Bearish: 下落がプラス、逆行方向は上昇（日中の高値 h 基準）
 * - 成立後に必要な営業日数が不足しているホライズン / 5日逆行幅は null を返す
 */
export function evaluateForwardOutcomes(confirmedBars, signalIdx, direction, horizons = BACKTEST_HORIZONS) {
  const n = (confirmedBars || []).length;
  const entryBar = confirmedBars[signalIdx];
  const entryClose = entryBar ? entryBar.c : NaN;
  const isBear = direction === 'Bearish';
  const outcomes = {};

  for (const h of horizons) {
    const targetIdx = signalIdx + h;
    if (targetIdx < n && Number.isFinite(entryClose) && entryClose > 0) {
      const targetBar = confirmedBars[targetIdx];
      const rawReturnPct = ((targetBar.c - entryClose) / entryClose) * 100;
      const returnPct = isBear ? -rawReturnPct : rawReturnPct;
      outcomes[h] = {
        horizon: h,
        targetDate: targetBar.date,
        targetClose: targetBar.c,
        rawReturnPct,
        returnPct,
        isHit: returnPct > 0
      };
    } else {
      outcomes[h] = null;
    }
  }

  // 成立後5営業日以内の最大逆行幅（5営業日すべて確定している場合のみ算出）
  let maxAdverse5dPct = null;
  let maxAdverse5dDetail = null;
  const maeHorizon = 5;
  if (signalIdx + maeHorizon < n && Number.isFinite(entryClose) && entryClose > 0) {
    let worstAdversePct = 0;
    let worstPrice = entryClose;
    let worstDate = confirmedBars[signalIdx + 1].date;

    for (let m = signalIdx + 1; m <= signalIdx + maeHorizon; m++) {
      const b = confirmedBars[m];
      if (isBear) {
        const adv = ((b.h - entryClose) / entryClose) * 100;
        if (adv > worstAdversePct) {
          worstAdversePct = adv;
          worstPrice = b.h;
          worstDate = b.date;
        }
      } else {
        const adv = ((entryClose - b.l) / entryClose) * 100;
        if (adv > worstAdversePct) {
          worstAdversePct = adv;
          worstPrice = b.l;
          worstDate = b.date;
        }
      }
    }

    maxAdverse5dPct = Math.max(0, worstAdversePct);
    maxAdverse5dDetail = worstAdversePct > 0
      ? {
          date: worstDate,
          price: worstPrice,
          horizonDays: maeHorizon
        }
      : null;
  }

  return {
    outcomes,
    maxAdverse5dPct,
    maxAdverse5dDetail
  };
}

/**
 * 抽出済みシグナル配列から方向別×ホライズン別の集計サマリーを生成する（純粋関数）。
 */
export function summarizeBacktestSignals(signals, horizons = BACKTEST_HORIZONS) {
  const safeSignals = Array.isArray(signals) ? signals : [];

  const summarizeGroup = (group) => {
    const horizonStats = {};
    for (const h of horizons) {
      const valid = group
        .map(s => s?.outcomes?.[h])
        .filter(o => o && Number.isFinite(o.returnPct));
      const evaluatedCount = valid.length;
      const hitCount = valid.filter(o => o.isHit).length;
      const sumReturn = valid.reduce((acc, o) => acc + o.returnPct, 0);
      horizonStats[h] = {
        horizon: h,
        evaluatedCount,
        hitCount,
        hitRatePct: evaluatedCount > 0 ? (hitCount / evaluatedCount) * 100 : null,
        avgReturnPct: evaluatedCount > 0 ? sumReturn / evaluatedCount : null
      };
    }

    const maeValues = group
      .map(s => s?.maxAdverse5dPct)
      .filter(v => Number.isFinite(v));
    const maeCount = maeValues.length;
    const avgMaePct = maeCount > 0
      ? maeValues.reduce((acc, v) => acc + v, 0) / maeCount
      : null;
    const maxMaePct = maeCount > 0
      ? Math.max(...maeValues)
      : null;

    return {
      totalSignals: group.length,
      horizons: horizonStats,
      maxAdverse5d: {
        evaluatedCount: maeCount,
        avgPct: avgMaePct,
        maxPct: maxMaePct
      }
    };
  };

  return {
    all: summarizeGroup(safeSignals),
    bullish: summarizeGroup(safeSignals.filter(s => s.direction === 'Bullish')),
    bearish: summarizeGroup(safeSignals.filter(s => s.direction === 'Bearish'))
  };
}

/**
 * 全確定足に対して先読みリークなしで「一石三鳥」厳密判定バックテストを実行する。
 * 各営業日 t では confirmed.slice(0, t + 1)（bars[0..t]）のみを渡して判定する。
 */
export function runBacktest(rawBars, options = {}) {
  const horizons = Array.isArray(options.horizons) && options.horizons.length > 0
    ? options.horizons
    : BACKTEST_HORIZONS;

  const t0 = nowMs();
  const { confirmed, hasProvisional } = filterConfirmedBars(rawBars);
  const n = confirmed.length;
  const signals = [];

  for (let t = 0; t < n; t++) {
    // 先読みリーク防止: 必ず時点 t までの確定足 bars[0..t] のみを入力とする
    const slice = confirmed.slice(0, t + 1);
    const strict = evaluateConfluenceStrict(slice);
    if (!strict.hasSignal) continue;

    for (const direction of strict.signals) {
      const forward = evaluateForwardOutcomes(confirmed, t, direction, horizons);
      const dirResult = direction === 'Bullish' ? strict.bullish : strict.bearish;
      signals.push({
        index: t,
        date: confirmed[t].date,
        direction,
        close: confirmed[t].c,
        principles: dirResult.principles,
        outcomes: forward.outcomes,
        maxAdverse5dPct: forward.maxAdverse5dPct,
        maxAdverse5dDetail: forward.maxAdverse5dDetail
      });
    }
  }

  const summary = summarizeBacktestSignals(signals, horizons);
  const latestSignal = signals.length > 0 ? signals[signals.length - 1] : null;
  const elapsedMs = nowMs() - t0;

  return {
    meta: {
      totalRawBars: (rawBars || []).length,
      confirmedCount: n,
      hasProvisional,
      startDate: confirmed[0]?.date || '',
      endDate: confirmed[n - 1]?.date || '',
      evaluatedStartIdx: 0,
      evaluatedEndIdx: Math.max(0, n - 1),
      horizons: [...horizons],
      elapsedMs
    },
    signals,
    latestSignal,
    summary
  };
}
