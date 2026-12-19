import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analyzeSMC,
  evaluateConfluenceStrict,
  filterConfirmedBars
} from '../js/smc_engine.js';
import {
  REGIME_SMA_PERIOD,
  classifyRegimes,
  computeRegimeBaselines,
  summarizeByRegime,
  evaluateForwardOutcomes,
  summarizeBacktestSignals,
  runBacktest
} from '../js/backtest.js';
import { state, renderAll } from '../js/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 本番データのスナップショット（2026-12-08 時点、最終足 provisional）。
// nikkei225.json は毎日更新されるため、特定日時点の値を assert するテストは
// ライブファイルではなくこのフィクスチャを読むこと（更新のたびに壊れるため）。
const PROD_DATA = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/nikkei225_prod_2026-12-08.json'), 'utf8')
).data;

/**
 * 合成データ生成: Bearish 厳密3原則すべて成立するデータセット
 * - 前月 (2026-01): レンジ 40,000 〜 50,000 (Eq = 45,000)
 * - 当月 (2026-02):
 *   - 02-02: h=48,000, l=47,200, c=47,500
 *   - 02-03: c=46,800 < 02-02.l (47,200) → Bearish IR ライン = 47,200 を形成
 *   - 02-04: h=47,500 (> pdHigh 47,300 かつ >= IR 47,200*0.999) でスイープ＆IRタッチ後に
 *            c=46,500 (< pdHigh 47,300, < IR 47,200, かつ前月レンジ 65.0% Premium >= 50%)
 */
function buildBearishConfluenceBars(overrides = {}) {
  const finalClose = overrides.finalClose ?? 46500;
  const finalHigh = overrides.finalHigh ?? 47500;
  const finalLow = overrides.finalLow ?? 46200;
  const prevMonthHigh = overrides.prevMonthHigh ?? 50000;
  const prevMonthLow = overrides.prevMonthLow ?? 40000;
  const bar02Low = overrides.bar02Low ?? 47200;
  const bar03Close = overrides.bar03Close ?? 46800;
  const bar03High = overrides.bar03High ?? 47300;

  return [
    { date: '2026-01-26', o: 42000, h: prevMonthHigh, l: prevMonthLow, c: 46000 },
    { date: '2026-01-27', o: 46000, h: 47000, l: 45000, c: 46200 },
    { date: '2026-01-28', o: 46200, h: 46800, l: 45500, c: 46500 },
    { date: '2026-02-02', o: 47400, h: 48000, l: bar02Low, c: 47500 },
    { date: '2026-02-03', o: 47250, h: bar03High, l: 46600, c: bar03Close },
    { date: '2026-02-04', o: 46850, h: finalHigh, l: finalLow, c: finalClose }
  ];
}

function mirrorBars(bars, M = 90000) {
  return bars.map(b => ({
    date: b.date,
    o: M - b.o,
    h: M - b.l,
    l: M - b.h,
    c: M - b.c
  }));
}

test('厳密判定単体テスト: 合成データで Bearish 成立（IR反応）と Bullish 成立（鏡像）を正確に判定する', () => {
  const bearBars = buildBearishConfluenceBars();
  const resBear = evaluateConfluenceStrict(bearBars);

  assert.equal(resBear.date, '2026-02-04');
  assert.equal(resBear.bearish.ok, true);
  assert.equal(resBear.bearish.metCount, 3);
  assert.equal(resBear.bullish.ok, false);
  assert.deepEqual(resBear.signals, ['Bearish']);
  assert.equal(resBear.primaryDirection, 'Bearish');

  // 3原則それぞれの根拠（対象水準・日付）を確認
  const bp = resBear.bearish.principles;
  assert.equal(bp.liquidity.ok, true);
  assert.equal(bp.liquidity.kind, 'pdHigh');
  assert.equal(bp.liquidity.level, 47300);
  assert.equal(bp.liquidity.levelDate, '2026-02-03');
  assert.equal(bp.liquidity.sweepDate, '2026-02-04');

  assert.equal(bp.fvgIr.ok, true);
  assert.equal(bp.fvgIr.kind, 'Bearish IR');
  assert.equal(bp.fvgIr.level, 47200);
  assert.equal(bp.fvgIr.formDate, '2026-02-03');
  assert.equal(bp.fvgIr.touchDate, '2026-02-04');

  assert.equal(bp.pd.ok, true);
  assert.equal(bp.pd.month, '2026-01');
  assert.equal(bp.pd.pct, 65);
  assert.equal(bp.pd.zone, 'Premium');

  // 上下鏡像（M=90,000）で Bullish が完全対称に成立すること
  const bullBars = mirrorBars(bearBars, 90000);
  const resBull = evaluateConfluenceStrict(bullBars);
  assert.equal(resBull.bullish.ok, true);
  assert.equal(resBull.bullish.metCount, 3);
  assert.equal(resBull.bearish.ok, false);
  assert.deepEqual(resBull.signals, ['Bullish']);
  assert.equal(resBull.bullish.principles.liquidity.kind, 'pdLow');
  assert.equal(resBull.bullish.principles.liquidity.level, 90000 - 47300);
  assert.equal(resBull.bullish.principles.fvgIr.kind, 'Bullish IR');
  assert.equal(resBull.bullish.principles.fvgIr.level, 90000 - 47200);
  assert.equal(resBull.bullish.principles.pd.pct, 35);
  assert.equal(resBull.bullish.principles.pd.zone, 'Discount');
});

test('厳密判定単体テスト: 未埋め FVG ゾーン内滞在のみ（有効 IR なし）は非対称定義で Bearish 不成立 / Bullish 鮮度10日以内成立・11日超過および全埋めは不成立', () => {
  // 前月 2026-01: 40,000 〜 50,000 (Eq=45,000)
  // 02-02.l=48,000 > 02-04.h=47,000 → Bearish FVG (47,000〜48,000) 形成（02-04で確定）
  // ※02-03.l=46,400 とすることで 02-04.c(46,500) は IR を形成せず、FVG 滞在のみの状態を作る
  // 02-05: h=47,600 (> pdHigh 47,000 かつ FVG ゾーン 47,000〜48,000 内に滞在・未全埋め), c=46,800 (< 47,000, P/D=68%)
  // Phase 3F 非対称定義: Bearish 側は有効 IR 反応のみのため原則2は不成立のまま
  const fvgBearBars = [
    { date: '2026-01-20', o: 42000, h: 50000, l: 40000, c: 46000 },
    { date: '2026-02-02', o: 48500, h: 48800, l: 48000, c: 48100 },
    { date: '2026-02-03', o: 48000, h: 48100, l: 46400, c: 47300 },
    { date: '2026-02-04', o: 46900, h: 47000, l: 46300, c: 46500 },
    { date: '2026-02-05', o: 46600, h: 47600, l: 46500, c: 46800 }
  ];
  const resBear = evaluateConfluenceStrict(fvgBearBars);
  assert.equal(resBear.bearish.principles.liquidity.ok, true);
  assert.equal(resBear.bearish.principles.fvgIr.ok, false);
  assert.equal(resBear.bearish.principles.fvgIr.kind, null);
  assert.equal(resBear.bearish.principles.fvgIr.zone, null);
  assert.equal(resBear.bearish.principles.fvgIr.ageDays, null);
  assert.equal(resBear.bearish.principles.fvgIr.reason.includes('FVG'), false);
  assert.equal(resBear.bearish.principles.pd.ok, true);
  assert.equal(resBear.bearish.metCount, 2);
  assert.equal(resBear.bearish.ok, false);

  // 鏡像（未埋め Bullish FVG 42,000〜43,000 滞在のみ・有効 Bullish IR なし・鮮度 1営業日 <= 10）は成立すること
  const fvgBullBars = mirrorBars(fvgBearBars, 90000);
  const resBull = evaluateConfluenceStrict(fvgBullBars);
  assert.equal(resBull.bullish.principles.liquidity.ok, true);
  assert.equal(resBull.bullish.principles.fvgIr.ok, true);
  assert.equal(resBull.bullish.principles.fvgIr.kind, 'Bullish FVG');
  assert.equal(resBull.bullish.principles.fvgIr.level, 42500);
  assert.deepEqual(resBull.bullish.principles.fvgIr.zone, { bottom: 42000, top: 43000 });
  assert.equal(resBull.bullish.principles.fvgIr.formDate, '2026-02-03');
  assert.equal(resBull.bullish.principles.fvgIr.touchDate, '2026-02-05');
  assert.equal(resBull.bullish.principles.fvgIr.ageDays, 1);
  assert.equal(resBull.bullish.principles.pd.ok, true);
  assert.equal(resBull.bullish.metCount, 3);
  assert.equal(resBull.bullish.ok, true);

  // 鮮度境界テスト: formIdx(2026-02-04) から 10営業日目は成立、11営業日目は不成立
  // (FVG 42,000〜43,000 の上 43,200〜43,800 で横ばい推移し新規 FVG/IR を作らず未埋めのまま最終足だけゾーン滞在)
  const buildAgedBullFvgBars = (ageDays, finalLow = 42400) => {
    const base = fvgBullBars.slice(0, 4); // 01-20, 02-02, 02-03(中央), 02-04(formIdx=3)
    const dates = [
      '2026-02-05', '2026-02-06', '2026-02-09', '2026-02-10', '2026-02-12',
      '2026-02-13', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
      '2026-02-20', '2026-02-24'
    ];
    for (let d = 1; d < ageDays; d++) {
      base.push({ date: dates[d - 1], o: 43500, h: 43700, l: 43300, c: 43500 });
    }
    base.push({ date: dates[ageDays - 1], o: 43400, h: 43600, l: finalLow, c: 43350 });
    return base;
  };

  // 10営業日目 (t - formIdx === 10): 鮮度内 → 原則2成立 (Bullish FVG)
  const resAge10 = evaluateConfluenceStrict(buildAgedBullFvgBars(10, 42400));
  assert.equal(resAge10.bullish.principles.fvgIr.ok, true);
  assert.equal(resAge10.bullish.principles.fvgIr.kind, 'Bullish FVG');
  assert.equal(resAge10.bullish.principles.fvgIr.ageDays, 10);
  assert.equal(resAge10.bullish.ok, true);

  // 11営業日目 (t - formIdx === 11): 鮮度超過 → 原則2不成立
  const resAge11 = evaluateConfluenceStrict(buildAgedBullFvgBars(11, 42400));
  assert.equal(resAge11.bullish.principles.fvgIr.ok, false);
  assert.equal(resAge11.bullish.principles.fvgIr.kind, null);
  assert.equal(resAge11.bullish.principles.fvgIr.ageDays, null);
  assert.equal(resAge11.bullish.ok, false);

  // 全埋め (fillPct >= 99.5%、安値 42,000 以下): 鮮度内でも除外 → 原則2不成立
  const resFullFill = evaluateConfluenceStrict(buildAgedBullFvgBars(2, 42000));
  assert.equal(resFullFill.bullish.principles.fvgIr.ok, false);
  assert.equal(resFullFill.bullish.principles.fvgIr.kind, null);
  assert.equal(resFullFill.bullish.ok, false);
});

test('厳密判定単体テスト: 1原則欠け（原則1欠け・原則2欠け・原則3欠け/旧45%閾値廃止）および provisional 除外', () => {
  // 1) 原則1欠け: 02-04 高値 47,200 (pdHigh 47,300 未達) → IRタッチとPremiumは成立するがスイープ不成立
  const missingP1 = buildBearishConfluenceBars({ finalHigh: 47200 });
  const resP1 = evaluateConfluenceStrict(missingP1);
  assert.equal(resP1.bearish.principles.liquidity.ok, false);
  assert.equal(resP1.bearish.principles.fvgIr.ok, true);
  assert.equal(resP1.bearish.principles.pd.ok, true);
  assert.equal(resP1.bearish.metCount, 2);
  assert.equal(resP1.bearish.ok, false);

  // 2) 原則2欠け: 02-03 終値が 02-02 安値を割らず IR 未形成、FVG も無し
  const missingP2 = buildBearishConfluenceBars({ bar02Low: 46700, bar03Close: 46900 });
  const resP2 = evaluateConfluenceStrict(missingP2);
  assert.equal(resP2.bearish.principles.liquidity.ok, true);
  assert.equal(resP2.bearish.principles.fvgIr.ok, false);
  assert.equal(resP2.bearish.principles.pd.ok, true);
  assert.equal(resP2.bearish.metCount, 2);
  assert.equal(resP2.bearish.ok, false);

  // 3) 原則3欠け（旧45%閾値廃止の検証）: 前月レンジ 40,000〜54,000 (Eq=47,000) で 終値 46,500 = 46.4% (Discount)
  //    旧実装(>=45%)なら通ってしまっていたが、厳密判定(>=50%)では不成立になること
  const missingP3 = buildBearishConfluenceBars({ prevMonthHigh: 54000, prevMonthLow: 40000, finalClose: 46500 });
  const resP3 = evaluateConfluenceStrict(missingP3);
  assert.equal(resP3.bearish.principles.liquidity.ok, true);
  assert.equal(resP3.bearish.principles.fvgIr.ok, true);
  assert.equal(resP3.bearish.principles.pd.ok, false);
  assert.ok(resP3.bearish.principles.pd.pct > 45 && resP3.bearish.principles.pd.pct < 50);
  assert.equal(resP3.bearish.metCount, 2);
  assert.equal(resP3.bearish.ok, false);

  // 4) provisional: true バーが末尾にあっても判定に影響しないこと
  const bearBase = buildBearishConfluenceBars();
  const withProv = [
    ...bearBase,
    { date: '2026-02-05', o: 46500, h: 55000, l: 35000, c: 54000, provisional: true }
  ];
  const resWithProv = evaluateConfluenceStrict(withProv);
  assert.equal(resWithProv.date, '2026-02-04');
  assert.equal(resWithProv.bearish.ok, true);
  assert.equal(resWithProv.hasProvisional, true);
});

test('先読み防止テスト: データを途中で切り取っても、および将来データを改変しても、それ以前の成立日判定が変わらない', () => {
  const confirmed = filterConfirmedBars(PROD_DATA).confirmed;
  const fullBt = runBacktest(confirmed);

  const simplify = (sigs) => sigs.map(s => ({
    date: s.date,
    direction: s.direction,
    regime: s.regime,
    sma200: Number.isFinite(s.sma200) ? Number(s.sma200.toFixed(6)) : null,
    p1Kind: s.principles.liquidity.kind,
    p1Level: s.principles.liquidity.level,
    p1SweepDate: s.principles.liquidity.sweepDate,
    p2Kind: s.principles.fvgIr.kind,
    p2Level: s.principles.fvgIr.level,
    p2TouchDate: s.principles.fvgIr.touchDate,
    p3Pct: Number(s.principles.pd.pct.toFixed(6))
  }));

  for (const cutoff of [120, 600, 1400, 2200]) {
    const truncated = confirmed.slice(0, cutoff);
    const cutoffDate = truncated[truncated.length - 1].date;

    const truncBt = runBacktest(truncated);
    const fullBeforeCutoff = fullBt.signals.filter(s => s.date <= cutoffDate);

    assert.deepEqual(
      simplify(truncBt.signals),
      simplify(fullBeforeCutoff),
      `cutoff=${cutoff} (${cutoffDate}) までの成立日と3原則根拠がフル実行と完全一致すること`
    );

    // 将来バーを極端に改変（+50%急騰・-50%暴落）して追加しても cutoff 以前の判定が不変であること
    const perturbed = [
      ...truncated,
      { date: '2027-01-04', o: 90000, h: 99000, l: 88000, c: 95000 },
      { date: '2027-01-05', o: 95000, h: 96000, l: 25000, c: 28000 },
      { date: '2027-01-06', o: 28000, h: 80000, l: 20000, c: 75000 }
    ];
    const pertBt = runBacktest(perturbed);
    const pertBeforeCutoff = pertBt.signals.filter(s => s.date <= cutoffDate);

    assert.deepEqual(
      simplify(pertBeforeCutoff),
      simplify(truncBt.signals),
      `cutoff=${cutoff} の将来データ改変が過去判定へ一切リークしないこと`
    );
  }
});

test('集計計算テスト: 既知の小規模データで方向調整済みリターン・一致率・平均リターン・最大逆行幅が手計算と完全一致する', () => {
  // 1) evaluateForwardOutcomes の手計算検証 (entryClose = 1000)
  const seq = [
    { date: '2026-01-05', o: 990, h: 1010, l: 985, c: 1000 }, // t=0 (signal)
    { date: '2026-01-06', o: 1000, h: 1020, l: 990, c: 1010 }, // t+1: +1.0%, low=990 (-1.0%), high=1020 (+2.0%)
    { date: '2026-01-07', o: 1010, h: 1030, l: 970, c: 995 },  // t+2: low=970 (-3.0%), high=1030 (+3.0%)
    { date: '2026-01-08', o: 995, h: 1040, l: 980, c: 1030 },  // t+3: +3.0%
    { date: '2026-01-09', o: 1030, h: 1060, l: 1010, c: 1050 },// t+4: high=1060 (+6.0%)
    { date: '2026-01-12', o: 1050, h: 1055, l: 1020, c: 1040 } // t+5: +4.0%
  ];

  // Bullish: 1d=+1.0%(hit), 3d=+3.0%(hit), 5d=+4.0%(hit), 5d MAE = (1000-970)/1000 = 3.0%
  const bullOut = evaluateForwardOutcomes(seq, 0, 'Bullish');
  assert.equal(Number(bullOut.outcomes[1].returnPct.toFixed(4)), 1);
  assert.equal(bullOut.outcomes[1].isHit, true);
  assert.equal(Number(bullOut.outcomes[3].returnPct.toFixed(4)), 3);
  assert.equal(Number(bullOut.outcomes[5].returnPct.toFixed(4)), 4);
  assert.equal(Number(bullOut.maxAdverse5dPct.toFixed(4)), 3);
  assert.equal(bullOut.maxAdverse5dDetail.date, '2026-01-07');

  // Bearish: 下落がプラス → 1d=-1.0%(miss), 3d=-3.0%(miss), 5d=-4.0%(miss), 5d MAE = (1060-1000)/1000 = 6.0%
  const bearOut = evaluateForwardOutcomes(seq, 0, 'Bearish');
  assert.equal(Number(bearOut.outcomes[1].returnPct.toFixed(4)), -1);
  assert.equal(bearOut.outcomes[1].isHit, false);
  assert.equal(Number(bearOut.outcomes[3].returnPct.toFixed(4)), -3);
  assert.equal(Number(bearOut.outcomes[5].returnPct.toFixed(4)), -4);
  assert.equal(Number(bearOut.maxAdverse5dPct.toFixed(4)), 6);
  assert.equal(bearOut.maxAdverse5dDetail.date, '2026-01-09');

  // 末尾付近 (t=4) では 1d のみ有効、3d/5d/5d MAE は null
  const tailOut = evaluateForwardOutcomes(seq, 4, 'Bearish');
  assert.ok(tailOut.outcomes[1]);
  // (1050 - 1040) / 1050 * 100 = +0.95238...%
  assert.equal(Number(tailOut.outcomes[1].returnPct.toFixed(4)), 0.9524);
  assert.equal(tailOut.outcomes[1].isHit, true);
  assert.equal(tailOut.outcomes[3], null);
  assert.equal(tailOut.outcomes[5], null);
  assert.equal(tailOut.maxAdverse5dPct, null);

  // 2) summarizeBacktestSignals の手計算検証
  const mockSignals = [
    {
      direction: 'Bullish',
      outcomes: {
        1: { returnPct: 2.0, isHit: true },
        3: { returnPct: 4.0, isHit: true },
        5: { returnPct: 6.0, isHit: true }
      },
      maxAdverse5dPct: 1.0
    },
    {
      direction: 'Bullish',
      outcomes: {
        1: { returnPct: -1.0, isHit: false },
        3: { returnPct: 2.0, isHit: true },
        5: { returnPct: -2.0, isHit: false }
      },
      maxAdverse5dPct: 5.0
    },
    {
      direction: 'Bearish',
      outcomes: {
        1: { returnPct: 3.0, isHit: true },
        3: { returnPct: -1.0, isHit: false },
        5: { returnPct: 4.0, isHit: true }
      },
      maxAdverse5dPct: 2.0
    },
    {
      // 末尾未到達シグナル: 1日のみ集計対象、3/5日・5日MAEは母数除外
      direction: 'Bearish',
      outcomes: {
        1: { returnPct: 0.0, isHit: false },
        3: null,
        5: null
      },
      maxAdverse5dPct: null
    }
  ];

  const sum = summarizeBacktestSignals(mockSignals);

  // Bullish: total=2, 1d hit=1/2 (50%, avg=+0.5%), 3d hit=2/2 (100%, avg=+3.0%), 5d hit=1/2 (50%, avg=+2.0%), MAE avg=3.0%, max=5.0%
  assert.equal(sum.bullish.totalSignals, 2);
  assert.equal(sum.bullish.horizons[1].evaluatedCount, 2);
  assert.equal(sum.bullish.horizons[1].hitRatePct, 50);
  assert.equal(sum.bullish.horizons[1].avgReturnPct, 0.5);
  assert.equal(sum.bullish.horizons[3].hitRatePct, 100);
  assert.equal(sum.bullish.horizons[3].avgReturnPct, 3.0);
  assert.equal(sum.bullish.horizons[5].hitRatePct, 50);
  assert.equal(sum.bullish.horizons[5].avgReturnPct, 2.0);
  assert.equal(sum.bullish.maxAdverse5d.avgPct, 3.0);
  assert.equal(sum.bullish.maxAdverse5d.maxPct, 5.0);

  // Bearish: total=2, 1d hit=1/2 (50%, avg=+1.5%), 3d hit=0/1 (0%, avg=-1.0%), 5d hit=1/1 (100%, avg=+4.0%), MAE avg=2.0%, max=2.0%
  assert.equal(sum.bearish.totalSignals, 2);
  assert.equal(sum.bearish.horizons[1].evaluatedCount, 2);
  assert.equal(sum.bearish.horizons[1].hitRatePct, 50);
  assert.equal(sum.bearish.horizons[1].avgReturnPct, 1.5);
  assert.equal(sum.bearish.horizons[3].evaluatedCount, 1);
  assert.equal(sum.bearish.horizons[3].hitRatePct, 0);
  assert.equal(sum.bearish.horizons[3].avgReturnPct, -1.0);
  assert.equal(sum.bearish.horizons[5].evaluatedCount, 1);
  assert.equal(sum.bearish.horizons[5].hitRatePct, 100);
  assert.equal(sum.bearish.horizons[5].avgReturnPct, 4.0);
  assert.equal(sum.bearish.maxAdverse5d.evaluatedCount, 1);
  assert.equal(sum.bearish.maxAdverse5d.avgPct, 2.0);

  // All: total=4, 1d hit=2/4 (50%, avg=+1.0%), 3d hit=2/3 (66.6667%, avg=5/3), 5d hit=2/3 (66.6667%, avg=8/3), MAE avg=8/3, max=5.0%
  assert.equal(sum.all.totalSignals, 4);
  assert.equal(sum.all.horizons[1].hitRatePct, 50);
  assert.equal(sum.all.horizons[1].avgReturnPct, 1.0);
  assert.equal(sum.all.horizons[3].evaluatedCount, 3);
  assert.equal(Number(sum.all.horizons[3].hitRatePct.toFixed(4)), 66.6667);
  assert.equal(Number(sum.all.horizons[3].avgReturnPct.toFixed(4)), 1.6667);
  assert.equal(sum.all.horizons[5].evaluatedCount, 3);
  assert.equal(Number(sum.all.horizons[5].avgReturnPct.toFixed(4)), 2.6667);
  assert.equal(Number(sum.all.maxAdverse5d.avgPct.toFixed(4)), 2.6667);
  assert.equal(sum.all.maxAdverse5d.maxPct, 5.0);
});

test('本番データ (nikkei225.json) での厳密判定置き換え・スコア不変性・バックテスト性能および逐次等価性検証', () => {
  const smc = analyzeSMC(PROD_DATA);

  // 旧 confluences は廃止され、厳密判定 confluenceStrict に置き換わっていること
  // 2026-12-07 (Phase 3F 非対称定義):
  // - Bearish: 原則1(BSL)・原則2(Bearish IR 60,704.12) の 2/3（原則3 Discount で不成立）
  // - Bullish: 原則2(11/30・確定12/01 の鮮度4日 Bullish FVG 58,738.02〜59,631.89 滞在)・原則3(Discount) の 2/3（原則1 SSLスイープ＋反発確定なしで不成立）
  assert.equal('confluences' in smc, false);
  assert.ok(smc.confluenceStrict);
  assert.equal(smc.confluenceStrict.date, '2026-12-07');
  assert.equal(smc.confluenceStrict.bearish.ok, false);
  assert.equal(smc.confluenceStrict.bearish.metCount, 2);
  assert.equal(smc.confluenceStrict.bearish.principles.liquidity.ok, true);
  assert.equal(smc.confluenceStrict.bearish.principles.fvgIr.ok, true);
  assert.equal(smc.confluenceStrict.bearish.principles.fvgIr.kind, 'Bearish IR');
  assert.equal(smc.confluenceStrict.bearish.principles.pd.ok, false);
  assert.equal(smc.confluenceStrict.bullish.ok, false);
  assert.equal(smc.confluenceStrict.bullish.metCount, 2);
  assert.equal(smc.confluenceStrict.bullish.principles.liquidity.ok, false);
  assert.equal(smc.confluenceStrict.bullish.principles.fvgIr.ok, true);
  assert.equal(smc.confluenceStrict.bullish.principles.fvgIr.kind, 'Bullish FVG');
  assert.deepEqual(smc.confluenceStrict.bullish.principles.fvgIr.zone, { bottom: 58738.02, top: 59631.89 });
  assert.equal(smc.confluenceStrict.bullish.principles.fvgIr.formDate, '2026-11-30');
  assert.equal(smc.confluenceStrict.bullish.principles.fvgIr.touchDate, '2026-12-07');
  assert.equal(smc.confluenceStrict.bullish.principles.fvgIr.ageDays, 4);
  assert.equal(smc.confluenceStrict.bullish.principles.pd.ok, true);

  // バイアススコア・配点枠（Phase 3E CE-D-V1: 最新確定 12-07 は -61、12-04 時点スライスは -63 のまま不変）
  assert.equal(smc.bias.score, -61);
  assert.deepEqual(smc.bias.components.map(c => c.max), [35, 30, 25, 10]);
  const smc1204 = analyzeSMC(PROD_DATA.filter(b => b.date <= '2026-12-04'));
  assert.equal(smc1204.bias.score, -63);

  // 本番10年 (2441本 / 確定足2440本) フルバックテストの再現性（Phase 3F / 候補 BW2 期待値）と計算時間
  const bt = runBacktest(PROD_DATA);
  assert.equal(bt.meta.confirmedCount, 2440);
  assert.equal(bt.meta.hasProvisional, true);
  assert.ok(bt.meta.elapsedMs < 3000, `10年バックテストが3秒以内に完了すること (実測 ${bt.meta.elapsedMs.toFixed(1)}ms)`);
  assert.equal(bt.summary.all.totalSignals, bt.summary.bullish.totalSignals + bt.summary.bearish.totalSignals);
  assert.equal(bt.summary.all.totalSignals, 219);
  assert.equal(bt.summary.bullish.totalSignals, 99);
  assert.equal(bt.summary.bearish.totalSignals, 120);
  assert.equal(Number(bt.summary.bearish.horizons[5].hitRatePct.toFixed(1)), 55.0);
  assert.equal(Number(bt.summary.bearish.horizons[5].avgReturnPct.toFixed(2)), 0.03);
  assert.equal(Number(bt.summary.bullish.horizons[5].hitRatePct.toFixed(1)), 64.6);
  assert.equal(Number(bt.summary.bullish.horizons[5].avgReturnPct.toFixed(2)), 0.73);
  assert.equal(
    bt.signals.filter(s => s.direction === 'Bearish').every(s => s.principles.fvgIr.kind === 'Bearish IR'),
    true,
    'Bearish 成立シグナルの原則2根拠がすべて有効 Bearish IR タッチのみであること'
  );
  const bullSigs = bt.signals.filter(s => s.direction === 'Bullish');
  assert.equal(
    bullSigs.every(
      s => s.principles.fvgIr.kind === 'Bullish IR' ||
        (s.principles.fvgIr.kind === 'Bullish FVG' && Number.isFinite(s.principles.fvgIr.ageDays) && s.principles.fvgIr.ageDays <= 10)
    ),
    true,
    'Bullish 成立シグナルの原則2根拠が有効 Bullish IR または鮮度10日以内の未埋め Bullish FVG のみであること'
  );
  assert.equal(bullSigs.filter(s => s.principles.fvgIr.kind === 'Bullish IR').length, 56);
  assert.equal(bullSigs.filter(s => s.principles.fvgIr.kind === 'Bullish FVG').length, 43);
  assert.equal(bt.latestSignal.date, '2026-11-25');
  assert.equal(bt.latestSignal.direction, 'Bullish');

  // レジーム別集計・営業日数・合計一致の検証
  assert.equal(bt.meta.regimeSmaPeriod, 200);
  assert.deepEqual(bt.meta.regimeDayCounts, { uptrend: 1603, downtrend: 638, unclassified: 199 });
  assert.equal(
    bt.regimeSummary.uptrend.all.totalSignals +
      bt.regimeSummary.downtrend.all.totalSignals +
      bt.regimeSummary.unclassified.all.totalSignals,
    bt.summary.all.totalSignals
  );
  assert.equal(bt.regimeSummary.uptrend.bullish.totalSignals, 44);
  assert.equal(bt.regimeSummary.uptrend.bearish.totalSignals, 88);
  assert.equal(bt.regimeSummary.downtrend.bullish.totalSignals, 49);
  assert.equal(bt.regimeSummary.downtrend.bearish.totalSignals, 16);
  assert.equal(bt.regimeSummary.unclassified.bullish.totalSignals, 6);
  assert.equal(bt.regimeSummary.unclassified.bearish.totalSignals, 16);

  // インクリメンタル最適化と素朴な evaluateConfluenceStrict(slice) の厳密等価性検証（直近500本で全営業日照合）
  const sample500 = PROD_DATA.slice(-500);
  const sampleConfirmed = filterConfirmedBars(sample500).confirmed;
  const optBt = runBacktest(sample500);
  const naiveSigs = [];
  for (let t = 0; t < sampleConfirmed.length; t++) {
    const s = evaluateConfluenceStrict(sampleConfirmed.slice(0, t + 1));
    if (!s.hasSignal) continue;
    for (const dir of s.signals) {
      naiveSigs.push({
        index: t,
        date: sampleConfirmed[t].date,
        direction: dir,
        principles: (dir === 'Bullish' ? s.bullish : s.bearish).principles
      });
    }
  }
  assert.deepEqual(
    optBt.signals.map(s => ({ index: s.index, date: s.date, direction: s.direction, principles: s.principles })),
    naiveSigs,
    'インクリメンタル高速化が evaluateConfluenceStrict 素朴実行と100%完全一致すること'
  );
});

test('レジーム分類単体テスト: 200日SMA上下判定・境界一致・200本未満は分類不能・先読みなし', () => {
  // 205本の合成データ（最初の200本は全て c=10000 → 200本目(t=199)は SMA=10000 かつ 終値=10000 で境界テスト）
  const bars = [];
  for (let i = 0; i < 200; i++) {
    bars.push({ date: `2025-01-${String(i + 1).padStart(3, '0')}`, o: 10000, h: 10100, l: 9900, c: 10000 });
  }
  // t=200: c=10200 → SMA = (199*10000 + 10200)/200 = 10001 → close(10200) >= 10001 → uptrend
  bars.push({ date: '2025-02-001', o: 10000, h: 10300, l: 9950, c: 10200 });
  // t=201: c=9800  → SMA = (198*10000 + 10200 + 9800)/200 = 10000 → close(9800) < 10000 → downtrend
  bars.push({ date: '2025-02-002', o: 10200, h: 10200, l: 9700, c: 9800 });
  // t=202: c=9999  → SMA = (197*10000 + 10200 + 9800 + 9999)/200 = 9999.995 → close(9999) < 9999.995 → downtrend
  bars.push({ date: '2025-02-003', o: 9800, h: 10050, l: 9750, c: 9999 });
  // t=203: c=10000 → SMA = (196*10000 + 10200 + 9800 + 9999 + 10000)/200 = 9999.995 → close(10000) >= 9999.995 → uptrend
  bars.push({ date: '2025-02-004', o: 9999, h: 10050, l: 9950, c: 10000 });

  assert.equal(REGIME_SMA_PERIOD, 200);
  const regimes = classifyRegimes(bars);
  assert.equal(regimes.length, bars.length);

  // 0..198 (200本未満) はすべて分類不能
  for (let i = 0; i < 199; i++) {
    assert.equal(regimes[i].regime, 'unclassified');
    assert.equal(regimes[i].label, '分類不能');
    assert.equal(regimes[i].sma200, null);
    assert.equal(regimes[i].diffPct, null);
  }

  // t=199 (200本目): close === sma200 (10000) は「以上」なので上昇局面
  assert.equal(regimes[199].sma200, 10000);
  assert.equal(regimes[199].regime, 'uptrend');
  assert.equal(regimes[199].label, '上昇局面');
  assert.equal(regimes[199].diffPct, 0);

  // t=200: 上昇局面
  assert.equal(regimes[200].sma200, 10001);
  assert.equal(regimes[200].regime, 'uptrend');

  // t=201: 下落局面
  assert.equal(regimes[201].sma200, 10000);
  assert.equal(regimes[201].regime, 'downtrend');
  assert.equal(regimes[201].label, '下落局面');
  assert.equal(Number(regimes[201].diffPct.toFixed(4)), -2);

  // t=202: 下落局面、t=203: 上昇局面へ復帰
  assert.equal(Number(regimes[202].sma200.toFixed(4)), 9999.995);
  assert.equal(regimes[202].regime, 'downtrend');
  assert.equal(Number(regimes[203].sma200.toFixed(4)), 9999.995);
  assert.equal(regimes[203].regime, 'uptrend');

  // 先読みなし検証: t=202 以降のデータを極端に改変しても t=0..201 の分類と SMA が完全一致すること
  const mutated = bars.map((b, idx) => (idx >= 202 ? { ...b, c: 50000 } : b));
  const mutatedRegimes = classifyRegimes(mutated);
  assert.deepEqual(mutatedRegimes.slice(0, 202), regimes.slice(0, 202));
});

test('ベースライン計算 & レジーム別超過分 手計算照合テスト', () => {
  // period=3 の10本合成データで全営業日ベースラインと超過分を手計算と照合する
  const closes = [100, 100, 100, 110, 110, 100, 80, 80, 100, 90];
  const bars = closes.map((c, i) => ({
    date: `2026-03-${String(i + 1).padStart(2, '0')}`,
    o: c,
    h: c,
    l: c,
    c
  }));

  const regimes = classifyRegimes(bars, 3);
  // 期待レジーム:
  // t=0,1: unclassified (2日)
  // t=2(100>=100), t=3(110>=103.33), t=4(110>=106.67), t=8(100>=86.67), t=9(90>=90): uptrend (5日)
  // t=5(100<106.67), t=6(80<96.67), t=7(80<86.67): downtrend (3日)
  assert.deepEqual(
    regimes.map(r => r.regime),
    [
      'unclassified', 'unclassified',
      'uptrend', 'uptrend', 'uptrend',
      'downtrend', 'downtrend', 'downtrend',
      'uptrend', 'uptrend'
    ]
  );

  const baselines = computeRegimeBaselines(bars, regimes, [1, 3]);
  assert.equal(baselines.unclassified.totalDays, 2);
  assert.equal(baselines.uptrend.totalDays, 5);
  assert.equal(baselines.downtrend.totalDays, 3);

  // 上昇局面 1d (t=2,3,4,8; t=9は末尾で除外): returns = [+10%, 0%, -100/11%, -10%]
  //   Bullish: hit=1/4 (25%), avg = -25/11% (-2.2727%)
  //   Bearish: hit=2/4 (50%), avg = +25/11% (+2.2727%) ※0%はどちらのhitにも入らない
  assert.equal(baselines.uptrend.bullish.horizons[1].evaluatedCount, 4);
  assert.equal(baselines.uptrend.bullish.horizons[1].hitCount, 1);
  assert.equal(baselines.uptrend.bullish.horizons[1].hitRatePct, 25);
  assert.equal(Number(baselines.uptrend.bullish.horizons[1].avgReturnPct.toFixed(6)), Number((-25 / 11).toFixed(6)));
  assert.equal(baselines.uptrend.bearish.horizons[1].evaluatedCount, 4);
  assert.equal(baselines.uptrend.bearish.horizons[1].hitCount, 2);
  assert.equal(baselines.uptrend.bearish.horizons[1].hitRatePct, 50);
  assert.equal(Number(baselines.uptrend.bearish.horizons[1].avgReturnPct.toFixed(6)), Number((25 / 11).toFixed(6)));

  // 上昇局面 3d (t=2,3,4; t=8,9は除外): returns = [0%, -300/11%, -300/11%]
  //   Bullish: hit=0/3 (0%), avg = -200/11%
  //   Bearish: hit=2/3 (66.6667%), avg = +200/11%
  assert.equal(baselines.uptrend.bullish.horizons[3].evaluatedCount, 3);
  assert.equal(baselines.uptrend.bullish.horizons[3].hitCount, 0);
  assert.equal(baselines.uptrend.bullish.horizons[3].hitRatePct, 0);
  assert.equal(Number(baselines.uptrend.bullish.horizons[3].avgReturnPct.toFixed(6)), Number((-200 / 11).toFixed(6)));
  assert.equal(baselines.uptrend.bearish.horizons[3].hitCount, 2);
  assert.equal(Number(baselines.uptrend.bearish.horizons[3].hitRatePct.toFixed(4)), 66.6667);
  assert.equal(Number(baselines.uptrend.bearish.horizons[3].avgReturnPct.toFixed(6)), Number((200 / 11).toFixed(6)));

  // 下落局面 1d (t=5,6,7): returns = [-20%, 0%, +25%]
  //   Bullish: hit=1/3 (33.3333%), avg = +5/3%
  //   Bearish: hit=1/3 (33.3333%), avg = -5/3%
  assert.equal(baselines.downtrend.bullish.horizons[1].evaluatedCount, 3);
  assert.equal(baselines.downtrend.bullish.horizons[1].hitCount, 1);
  assert.equal(Number(baselines.downtrend.bullish.horizons[1].hitRatePct.toFixed(4)), 33.3333);
  assert.equal(Number(baselines.downtrend.bullish.horizons[1].avgReturnPct.toFixed(6)), Number((5 / 3).toFixed(6)));
  assert.equal(baselines.downtrend.bearish.horizons[1].hitCount, 1);
  assert.equal(Number(baselines.downtrend.bearish.horizons[1].avgReturnPct.toFixed(6)), Number((-5 / 3).toFixed(6)));

  // 下落局面 3d (t=5,6; t=7は除外): returns = [0%, +12.5%]
  //   Bullish: hit=1/2 (50%), avg = +6.25%
  //   Bearish: hit=0/2 (0%), avg = -6.25%
  assert.equal(baselines.downtrend.bullish.horizons[3].evaluatedCount, 2);
  assert.equal(baselines.downtrend.bullish.horizons[3].hitRatePct, 50);
  assert.equal(baselines.downtrend.bullish.horizons[3].avgReturnPct, 6.25);
  assert.equal(baselines.downtrend.bearish.horizons[3].hitRatePct, 0);
  assert.equal(baselines.downtrend.bearish.horizons[3].avgReturnPct, -6.25);

  // summarizeByRegime の超過分検証（上昇局面 Bullish 2件、下落局面 Bearish 0件）
  const mockSignals = [
    {
      direction: 'Bullish',
      regime: 'uptrend',
      outcomes: { 1: { returnPct: 10, isHit: true }, 3: { returnPct: 0, isHit: false } },
      maxAdverse5dPct: null
    },
    {
      direction: 'Bullish',
      regime: 'uptrend',
      outcomes: { 1: { returnPct: 0, isHit: false }, 3: { returnPct: -10, isHit: false } },
      maxAdverse5dPct: null
    }
  ];
  const regSum = summarizeByRegime(mockSignals, baselines, [1, 3]);

  // 上昇局面 Bullish 1d: sig = 50% / +5.0%, base = 25% / -25/11%, excess = +25pt / +80/11%
  const upBull1 = regSum.uptrend.bullish.horizons[1];
  assert.equal(upBull1.hitRatePct, 50);
  assert.equal(upBull1.avgReturnPct, 5);
  assert.equal(upBull1.excessHitRatePct, 25);
  assert.equal(Number(upBull1.excessAvgReturnPct.toFixed(6)), Number((80 / 11).toFixed(6)));

  // 下落局面 Bearish (0件): シグナル値・超過分は null だがベースラインは保持される
  const dnBear1 = regSum.downtrend.bearish.horizons[1];
  assert.equal(regSum.downtrend.bearish.totalSignals, 0);
  assert.equal(dnBear1.evaluatedCount, 0);
  assert.equal(dnBear1.hitRatePct, null);
  assert.equal(dnBear1.excessHitRatePct, null);
  assert.equal(dnBear1.excessAvgReturnPct, null);
  assert.equal(dnBear1.baseline.evaluatedCount, 3);
  assert.equal(dnBear1.baseline.hitCount, 1);
});

test('UI レンダリング検証 (Node DOM モック): ダッシュボード厳密判定とバックテストタブ・フィルタがエラーなく描画される', () => {
  // 1) index.html に必要な Phase 3 DOM ID がすべて存在すること
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const requiredIds = [
    'tab-backtest',
    'view-backtest',
    'confluenceVerdictBadge',
    'confluenceLatestSignal',
    'confluenceList',
    'btMetaSummary',
    'btKpiRow',
    'btSummaryTableBody',
    'btRegimeMeta',
    'btRegimeTableBody',
    'btLogCount',
    'btSignalTableBody'
  ];
  for (const id of requiredIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html に id="${id}" が存在すること`);
  }

  // 2) DOM モック環境で renderAll() を PROD_500 で実行し出力内容を検証
  const elements = new Map();
  const makeEl = (id) => ({
    id,
    textContent: '',
    innerHTML: '',
    className: '',
    title: '',
    value: '',
    min: '',
    max: '',
    disabled: false,
    options: [],
    style: {},
    classList: {
      set: new Set(),
      toggle(cls, force) {
        if (force === undefined) {
          if (this.set.has(cls)) this.set.delete(cls);
          else this.set.add(cls);
        } else if (force) {
          this.set.add(cls);
        } else {
          this.set.delete(cls);
        }
      }
    }
  });
  for (const id of [
    ...requiredIds,
    'hdrPrice', 'hdrDiff', 'provisionalBadge', 'provisionalAsOfNote', 'dataAsOfLabel',
    'biasLabel', 'biasProgramBadge', 'biasBarFill', 'biasScoreNum',
    'dolPrimaryName', 'dolPrimaryPrice', 'dolPrimaryDist', 'dolSecondaryNote',
    'pdPercentVal', 'pdEqDiff', 'pdZoneBadge', 'pdLegLabel', 'pdOteStatus',
    'irStatusTitle', 'irStatusSub', 'htfDominanceLabel', 'scoreBreakdownList',
    'bearishProbTag', 'bearishScenarioBody', 'bearishInvalidation',
    'bullishProbTag', 'bullishScenarioBody', 'bullishInvalidation',
    'simPriceDisplay', 'simModeTag', 'simEventSummary',
    'scannerTableBody', 'eqDetectorBox', 'multiRangePdBox', 'ngGuardVerdict'
  ]) {
    elements.set(id, makeEl(id));
  }

  const prevDocument = globalThis.document;
  const prevData = state.data;
  const prevFilter = state.btFilter;
  const prevTab = state.activeTab;

  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => []
  };

  try {
    state.data = PROD_DATA.map(b => ({ ...b }));
    state.activeTab = 'backtest';
    state.btFilter = 'all';
    renderAll();

    // ダッシュボード厳密判定表示（Phase 3F 非対称定義: Bearish は IR のみ、Bullish は IR または鮮度10日以内 FVG）
    assert.ok(html.includes('原則2: IR / 鮮度FVG'));
    assert.ok(html.includes('鮮度10営業日以内'));
    assert.ok(elements.get('confluenceVerdictBadge').textContent.includes('不成立'));
    assert.ok(elements.get('confluenceLatestSignal').innerHTML.includes('2026-11-25'));
    assert.ok(elements.get('confluenceLatestSignal').innerHTML.includes('Bullish'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('Bearish 厳密判定'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('Bullish 厳密判定'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('有効Bearish IRへのタッチ反応のみ'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('有効Bullish IR反応 または 鮮度10営業日以内の未埋めBullish FVG滞在'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('鮮度4営業日の未埋めBullish FVG'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('Discount 50%未満・不成立'));

    // バックテストタブ表示
    assert.ok(elements.get('btMetaSummary').textContent.includes('確定足 2440本'));
    assert.ok(elements.get('btKpiRow').innerHTML.includes('219件'));
    assert.ok(elements.get('btSummaryTableBody').innerHTML.includes('Bullish (買い)'));
    assert.ok(elements.get('btSummaryTableBody').innerHTML.includes('Bearish (売り)'));
    assert.ok(elements.get('btRegimeMeta').innerHTML.includes('上昇局面 1603日 (132件)'));
    assert.ok(elements.get('btRegimeMeta').innerHTML.includes('下落局面 638日 (65件)'));
    assert.ok(elements.get('btRegimeMeta').innerHTML.includes('分類不能 199日 (22件)'));
    assert.ok(elements.get('btRegimeTableBody').innerHTML.includes('上昇局面'));
    assert.ok(elements.get('btRegimeTableBody').innerHTML.includes('下落局面'));
    assert.ok(elements.get('btRegimeTableBody').innerHTML.includes('分類不能'));
    assert.ok(elements.get('btRegimeTableBody').innerHTML.includes('基準'));
    assert.ok(elements.get('btRegimeTableBody').innerHTML.includes('超過'));
    assert.ok(elements.get('btRegimeTableBody').innerHTML.includes('16件'));
    assert.equal(elements.get('btLogCount').textContent, '219件');
    assert.ok(elements.get('btSignalTableBody').innerHTML.includes('2026-11-25'));
    assert.ok(elements.get('btSignalTableBody').innerHTML.includes('Bullish FVG(鮮度'));
    assert.ok(elements.get('btSignalTableBody').innerHTML.includes('Bearish IR'));
    assert.equal(elements.get('btSignalTableBody').innerHTML.includes('Bearish FVG'), false);
    assert.ok(elements.get('btSignalTableBody').innerHTML.includes('>上昇<'));
    assert.ok(elements.get('btSignalTableBody').innerHTML.includes('>下落<'));
    assert.ok(elements.get('btSignalTableBody').innerHTML.includes('>分類不能<'));

    // フィルタを Bullish / Bearish に変更して再描画（キャッシュ利用・99件 / 120件に絞り込み）
    state.btFilter = 'Bullish';
    renderAll();
    assert.equal(elements.get('btLogCount').textContent, '99件');
    state.btFilter = 'Bearish';
    renderAll();
    assert.equal(elements.get('btLogCount').textContent, '120件');
  } finally {
    globalThis.document = prevDocument;
    state.data = prevData;
    state.btFilter = prevFilter;
    state.activeTab = prevTab;
  }
});
