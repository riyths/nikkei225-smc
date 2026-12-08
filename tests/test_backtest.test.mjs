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
  evaluateForwardOutcomes,
  summarizeBacktestSignals,
  runBacktest
} from '../js/backtest.js';
import { state, renderAll } from '../js/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROD_500 = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../nikkei225.json'), 'utf8')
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

test('厳密判定単体テスト: 未埋め FVG ゾーン内滞在による Bearish / Bullish 成立と全埋め後の不成立', () => {
  // 前月 2026-01: 40,000 〜 50,000 (Eq=45,000)
  // 02-02.l=48,000 > 02-04.h=47,000 → Bearish FVG (47,000〜48,000) 形成（02-04で確定）
  // ※02-03.l=46,400 とすることで 02-04.c(46,500) は IR を形成せず、純粋に FVG のみ検証する
  // 02-05: h=47,600 (> pdHigh 47,000 かつ FVG ゾーン 47,000〜48,000 内に滞在・未全埋め), c=46,800 (< 47,000, P/D=68%)
  const fvgBearBars = [
    { date: '2026-01-20', o: 42000, h: 50000, l: 40000, c: 46000 },
    { date: '2026-02-02', o: 48500, h: 48800, l: 48000, c: 48100 },
    { date: '2026-02-03', o: 48000, h: 48100, l: 46400, c: 47300 },
    { date: '2026-02-04', o: 46900, h: 47000, l: 46300, c: 46500 },
    { date: '2026-02-05', o: 46600, h: 47600, l: 46500, c: 46800 }
  ];
  const resBear = evaluateConfluenceStrict(fvgBearBars);
  assert.equal(resBear.bearish.ok, true);
  assert.equal(resBear.bearish.principles.fvgIr.kind, 'Bearish FVG');
  assert.deepEqual(resBear.bearish.principles.fvgIr.zone, { bottom: 47000, top: 48000 });
  assert.equal(resBear.bearish.principles.fvgIr.touchDate, '2026-02-05');

  // 鏡像で未埋め Bullish FVG が成立すること
  const resBull = evaluateConfluenceStrict(mirrorBars(fvgBearBars, 90000));
  assert.equal(resBull.bullish.ok, true);
  assert.equal(resBull.bullish.principles.fvgIr.kind, 'Bullish FVG');
  assert.deepEqual(resBull.bullish.principles.fvgIr.zone, { bottom: 42000, top: 43000 });

  // 02-05 の高値が 48,100 で Bearish FVG 上限 (48,000) を完全に突き抜け全埋めした場合は 原則2 不成立
  const fullyFilled = fvgBearBars.map((b, idx) =>
    idx === 4 ? { ...b, h: 48100, c: 46800 } : b
  );
  const resFilled = evaluateConfluenceStrict(fullyFilled);
  assert.equal(resFilled.bearish.principles.fvgIr.ok, false);
  assert.equal(resFilled.bearish.ok, false);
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
  const confirmed = filterConfirmedBars(PROD_500).confirmed;
  const fullBt = runBacktest(confirmed);

  const simplify = (sigs) => sigs.map(s => ({
    date: s.date,
    direction: s.direction,
    p1Kind: s.principles.liquidity.kind,
    p1Level: s.principles.liquidity.level,
    p1SweepDate: s.principles.liquidity.sweepDate,
    p2Kind: s.principles.fvgIr.kind,
    p2Level: s.principles.fvgIr.level,
    p2TouchDate: s.principles.fvgIr.touchDate,
    p3Pct: Number(s.principles.pd.pct.toFixed(6))
  }));

  for (const cutoff of [120, 250, 380, 460]) {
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

test('本番データ (nikkei225.json) での厳密判定置き換え・スコア不変性・バックテスト性能検証', () => {
  const smc = analyzeSMC(PROD_500);

  // 旧 confluences は廃止され、厳密判定 confluenceStrict に置き換わっていること
  assert.equal('confluences' in smc, false);
  assert.ok(smc.confluenceStrict);
  assert.equal(smc.confluenceStrict.date, '2026-12-04');
  assert.equal(smc.confluenceStrict.bearish.ok, false);
  assert.equal(smc.confluenceStrict.bearish.metCount, 1);
  assert.equal(smc.confluenceStrict.bearish.principles.liquidity.ok, true);
  assert.equal(smc.confluenceStrict.bearish.principles.fvgIr.ok, false);
  assert.equal(smc.confluenceStrict.bearish.principles.pd.ok, false);
  assert.equal(smc.confluenceStrict.bullish.ok, false);
  assert.equal(smc.confluenceStrict.bullish.metCount, 1);
  assert.equal(smc.confluenceStrict.bullish.principles.pd.ok, true);

  // バイアススコア・配点枠は一切変更されていないこと
  assert.equal(smc.bias.score, -71);
  assert.deepEqual(smc.bias.components.map(c => c.max), [35, 30, 25, 10]);

  // 本番500本フルバックテストの再現性と計算時間（数秒以内）
  const bt = runBacktest(PROD_500);
  assert.equal(bt.meta.confirmedCount, 499);
  assert.equal(bt.meta.hasProvisional, true);
  assert.ok(bt.meta.elapsedMs < 3000, `500本バックテストが3秒以内に完了すること (実測 ${bt.meta.elapsedMs.toFixed(1)}ms)`);
  assert.equal(bt.summary.all.totalSignals, bt.summary.bullish.totalSignals + bt.summary.bearish.totalSignals);
  assert.equal(bt.summary.all.totalSignals, 64);
  assert.equal(bt.summary.bullish.totalSignals, 25);
  assert.equal(bt.summary.bearish.totalSignals, 39);
  assert.equal(bt.latestSignal.date, '2026-11-25');
  assert.equal(bt.latestSignal.direction, 'Bullish');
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
    state.data = PROD_500.map(b => ({ ...b }));
    state.activeTab = 'backtest';
    state.btFilter = 'all';
    renderAll();

    // ダッシュボード厳密判定表示
    assert.ok(elements.get('confluenceVerdictBadge').textContent.includes('不成立'));
    assert.ok(elements.get('confluenceLatestSignal').innerHTML.includes('2026-11-25'));
    assert.ok(elements.get('confluenceLatestSignal').innerHTML.includes('Bullish'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('Bearish 厳密判定'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('Bullish 厳密判定'));
    assert.ok(elements.get('confluenceList').innerHTML.includes('Discount 50%未満・不成立'));

    // バックテストタブ表示
    assert.ok(elements.get('btMetaSummary').textContent.includes('確定足 499本'));
    assert.ok(elements.get('btKpiRow').innerHTML.includes('64件'));
    assert.ok(elements.get('btSummaryTableBody').innerHTML.includes('Bullish (買い)'));
    assert.ok(elements.get('btSummaryTableBody').innerHTML.includes('Bearish (売り)'));
    assert.equal(elements.get('btLogCount').textContent, '64件');
    assert.ok(elements.get('btSignalTableBody').innerHTML.includes('2026-11-25'));

    // フィルタを Bullish のみに変更して再描画（キャッシュ利用・25件に絞り込み）
    state.btFilter = 'Bullish';
    renderAll();
    assert.equal(elements.get('btLogCount').textContent, '25件');
  } finally {
    globalThis.document = prevDocument;
    state.data = prevData;
    state.btFilter = prevFilter;
    state.activeTab = prevTab;
  }
});
