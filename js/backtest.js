import { filterConfirmedBars, evaluateConfluenceStrict } from './smc_engine.js';

export const BACKTEST_HORIZONS = [1, 3, 5];
export const REGIME_SMA_PERIOD = 200;
export const REGIME_KEYS = ['uptrend', 'downtrend', 'unclassified'];
export const REGIME_LABELS = {
  uptrend: '上昇局面',
  downtrend: '下落局面',
  unclassified: '分類不能'
};
export const REGIME_SHORT_LABELS = {
  uptrend: '上昇',
  downtrend: '下落',
  unclassified: '分類不能'
};

/**
 * 各確定足 t の地合い（レジーム）を 200日単純移動平均（終値ベース）との位置関係で分類する。
 *
 * - 計算方法: 時点 t を含む直近 period 本（bars[t - period + 1 .. t]）の終値 c の単純移動平均（算術平均）。
 *   時点 t 以前のデータのみを使用するため先読みリークは発生しない。
 * - 分類ルール:
 *   - 確定足が period 本未満（t < period - 1）または終値が欠損している期間: 'unclassified'（分類不能）
 *   - 終値 >= SMA: 'uptrend'（上昇局面）
 *   - 終値 <  SMA: 'downtrend'（下落局面）
 * - ※本分類はバックテスト集計専用の事後層別であり、SMC検出・スコア計算には一切使用しない。
 */
export function classifyRegimes(confirmedBars, period = REGIME_SMA_PERIOD) {
  const bars = Array.isArray(confirmedBars) ? confirmedBars : [];
  const win = Number.isInteger(period) && period > 0 ? period : REGIME_SMA_PERIOD;
  const results = new Array(bars.length);

  for (let t = 0; t < bars.length; t++) {
    const bar = bars[t];
    const close = bar ? bar.c : NaN;
    if (t < win - 1 || !Number.isFinite(close)) {
      results[t] = {
        index: t,
        date: bar?.date || '',
        close,
        sma200: null,
        smaPeriod: win,
        diffPct: null,
        regime: 'unclassified',
        label: REGIME_LABELS.unclassified,
        shortLabel: REGIME_SHORT_LABELS.unclassified
      };
      continue;
    }

    // 浮動小数点誤差の蓄積と先読みを防ぐため、必ず bars[t - win + 1 .. t] を直接合算する
    let sum = 0;
    let valid = true;
    for (let i = t - win + 1; i <= t; i++) {
      const c = bars[i]?.c;
      if (!Number.isFinite(c)) {
        valid = false;
        break;
      }
      sum += c;
    }

    if (!valid) {
      results[t] = {
        index: t,
        date: bar.date || '',
        close,
        sma200: null,
        smaPeriod: win,
        diffPct: null,
        regime: 'unclassified',
        label: REGIME_LABELS.unclassified,
        shortLabel: REGIME_SHORT_LABELS.unclassified
      };
      continue;
    }

    const sma = sum / win;
    const regime = close >= sma ? 'uptrend' : 'downtrend';
    const diffPct = sma > 0 ? ((close - sma) / sma) * 100 : null;
    results[t] = {
      index: t,
      date: bar.date || '',
      close,
      sma200: sma,
      smaPeriod: win,
      diffPct,
      regime,
      label: REGIME_LABELS[regime],
      shortLabel: REGIME_SHORT_LABELS[regime]
    };
  }

  return results;
}

/**
 * 各レジーム内の全確定営業日を対象にしたベースライン（ホライズン別・方向別）を算出する。
 *
 * - Bullish ベースライン: フォワードリターン rawReturnPct > 0 の割合と平均（rawReturnPct）
 * - Bearish ベースライン: フォワードリターン rawReturnPct < 0（方向調整済み -rawReturnPct > 0）の割合と方向調整済み平均（-rawReturnPct）
 * - 対象母数は各ホライズン h について t + h < confirmedBars.length となる全営業日
 */
export function computeRegimeBaselines(confirmedBars, regimes, horizons = BACKTEST_HORIZONS) {
  const bars = Array.isArray(confirmedBars) ? confirmedBars : [];
  const regList = Array.isArray(regimes) ? regimes : [];
  const n = bars.length;

  const buckets = {};
  for (const key of REGIME_KEYS) {
    buckets[key] = [];
  }
  for (let t = 0; t < n; t++) {
    const key = regList[t]?.regime && buckets[regList[t].regime]
      ? regList[t].regime
      : 'unclassified';
    buckets[key].push(t);
  }

  const out = {};
  for (const key of REGIME_KEYS) {
    const indices = buckets[key];
    const bullHorizons = {};
    const bearHorizons = {};

    for (const h of horizons) {
      let evaluatedCount = 0;
      let bullHitCount = 0;
      let bearHitCount = 0;
      let sumBullReturn = 0;
      let sumBearReturn = 0;

      for (const t of indices) {
        const targetIdx = t + h;
        if (targetIdx >= n) continue;
        const entryClose = bars[t]?.c;
        const targetClose = bars[targetIdx]?.c;
        if (!Number.isFinite(entryClose) || entryClose <= 0 || !Number.isFinite(targetClose)) {
          continue;
        }
        const rawReturnPct = ((targetClose - entryClose) / entryClose) * 100;
        const bearReturnPct = -rawReturnPct;
        evaluatedCount++;
        if (rawReturnPct > 0) bullHitCount++;
        if (bearReturnPct > 0) bearHitCount++;
        sumBullReturn += rawReturnPct;
        sumBearReturn += bearReturnPct;
      }

      bullHorizons[h] = {
        horizon: h,
        evaluatedCount,
        hitCount: bullHitCount,
        hitRatePct: evaluatedCount > 0 ? (bullHitCount / evaluatedCount) * 100 : null,
        avgReturnPct: evaluatedCount > 0 ? sumBullReturn / evaluatedCount : null
      };
      bearHorizons[h] = {
        horizon: h,
        evaluatedCount,
        hitCount: bearHitCount,
        hitRatePct: evaluatedCount > 0 ? (bearHitCount / evaluatedCount) * 100 : null,
        avgReturnPct: evaluatedCount > 0 ? sumBearReturn / evaluatedCount : null
      };
    }

    out[key] = {
      regime: key,
      label: REGIME_LABELS[key],
      shortLabel: REGIME_SHORT_LABELS[key],
      totalDays: indices.length,
      bullish: { horizons: bullHorizons },
      bearish: { horizons: bearHorizons }
    };
  }

  return out;
}

/**
 * レジーム別にシグナルを集計し、同レジーム・同ホライズンのベースラインとの超過分を付与する（純粋関数）。
 */
export function summarizeByRegime(signals, baselines, horizons = BACKTEST_HORIZONS) {
  const safeSignals = Array.isArray(signals) ? signals : [];
  const out = {};

  const attachBaseline = (dirSummary, dirBaseline) => {
    const enrichedHorizons = {};
    for (const h of horizons) {
      const sigH = dirSummary.horizons[h];
      const baseH = dirBaseline?.horizons?.[h] || null;
      const excessHitRatePct =
        sigH && baseH && Number.isFinite(sigH.hitRatePct) && Number.isFinite(baseH.hitRatePct)
          ? sigH.hitRatePct - baseH.hitRatePct
          : null;
      const excessAvgReturnPct =
        sigH && baseH && Number.isFinite(sigH.avgReturnPct) && Number.isFinite(baseH.avgReturnPct)
          ? sigH.avgReturnPct - baseH.avgReturnPct
          : null;

      enrichedHorizons[h] = {
        ...sigH,
        baseline: baseH ? { ...baseH } : null,
        excessHitRatePct,
        excessAvgReturnPct
      };
    }
    return {
      ...dirSummary,
      horizons: enrichedHorizons
    };
  };

  for (const key of REGIME_KEYS) {
    const groupSignals = safeSignals.filter(s => {
      const r = s?.regime && REGIME_LABELS[s.regime] ? s.regime : 'unclassified';
      return r === key;
    });
    const baseSummary = summarizeBacktestSignals(groupSignals, horizons);
    const regimeBase = baselines?.[key] || null;

    out[key] = {
      regime: key,
      label: REGIME_LABELS[key],
      shortLabel: REGIME_SHORT_LABELS[key],
      totalDays: regimeBase?.totalDays ?? 0,
      all: baseSummary.all,
      bullish: attachBaseline(baseSummary.bullish, regimeBase?.bullish),
      bearish: attachBaseline(baseSummary.bearish, regimeBase?.bearish),
      baseline: regimeBase
    };
  }

  return out;
}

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
  const smaPeriod = Number.isInteger(options.regimeSmaPeriod) && options.regimeSmaPeriod > 0
    ? options.regimeSmaPeriod
    : REGIME_SMA_PERIOD;

  const t0 = nowMs();
  const { confirmed, hasProvisional } = filterConfirmedBars(rawBars);
  const n = confirmed.length;
  const regimes = classifyRegimes(confirmed, smaPeriod);
  const signals = [];

  for (let t = 0; t < n; t++) {
    // 先読みリーク防止: 必ず時点 t までの確定足 bars[0..t] のみを入力とする
    const slice = confirmed.slice(0, t + 1);
    const strict = evaluateConfluenceStrict(slice);
    if (!strict.hasSignal) continue;

    const regInfo = regimes[t];
    for (const direction of strict.signals) {
      const forward = evaluateForwardOutcomes(confirmed, t, direction, horizons);
      const dirResult = direction === 'Bullish' ? strict.bullish : strict.bearish;
      signals.push({
        index: t,
        date: confirmed[t].date,
        direction,
        close: confirmed[t].c,
        regime: regInfo.regime,
        regimeLabel: regInfo.label,
        regimeShortLabel: regInfo.shortLabel,
        sma200: regInfo.sma200,
        smaDiffPct: regInfo.diffPct,
        principles: dirResult.principles,
        outcomes: forward.outcomes,
        maxAdverse5dPct: forward.maxAdverse5dPct,
        maxAdverse5dDetail: forward.maxAdverse5dDetail
      });
    }
  }

  const summary = summarizeBacktestSignals(signals, horizons);
  const baselines = computeRegimeBaselines(confirmed, regimes, horizons);
  const regimeSummary = summarizeByRegime(signals, baselines, horizons);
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
      regimeSmaPeriod: smaPeriod,
      regimeDayCounts: {
        uptrend: baselines.uptrend.totalDays,
        downtrend: baselines.downtrend.totalDays,
        unclassified: baselines.unclassified.totalDays
      },
      elapsedMs
    },
    signals,
    latestSignal,
    summary,
    baselines,
    regimeSummary
  };
}
