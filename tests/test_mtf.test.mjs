import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  detectMissingWeekdays,
  aggregateWeeklyBars,
  aggregateMonthlyBars,
  buildMultiTimeframeBars,
  getCalendarWeekEndWeekday,
  getCalendarMonthEndWeekday
} from '../js/mtf.js';
import {
  analyzeSMC,
  analyzeTimeframeStructure,
  evaluateHtfMtfAdjustment
} from '../js/smc_engine.js';
import { drawChart, resolveChartTimeframeContext } from '../js/chart.js';
import { formatDataQualityNotice } from '../js/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_11_12 = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/nikkei225_2026_11_12.json'), 'utf8')
).data;
const FIXTURE_10_12 = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/nikkei225_2026_10_12.json'), 'utf8')
).data;
// 本番データのスナップショット（2026-12-08 時点、最終足 provisional）。
// nikkei225.json は毎日更新されるため、特定日時点の値を assert するテストは
// ライブファイルではなくこのフィクスチャを読むこと（更新のたびに壊れるため）。
const PROD_DATA = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/nikkei225_prod_2026-12-08.json'), 'utf8')
).data;

/**
 * モック Canvas / 2D Context を生成して描画呼び出しを記録するヘルパー。
 */
function createMockCanvas(width = 900, height = 420) {
  const fillTexts = [];
  const strokeRects = [];
  const fillRects = [];
  const lineDashes = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    scale() {},
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    rect() {},
    clip() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    stroke() {},
    fill() {},
    setLineDash(d) {
      lineDashes.push([...d]);
    },
    fillRect(x, y, w, h) {
      fillRects.push({ x, y, w, h, fillStyle: this.fillStyle });
    },
    strokeRect(x, y, w, h) {
      strokeRects.push({ x, y, w, h, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
    },
    fillText(text, x, y) {
      fillTexts.push({ text: String(text), x, y, fillStyle: this.fillStyle });
    },
    measureText(text) {
      return { width: String(text).length * 6 };
    }
  };
  const canvas = {
    width: 0,
    height: 0,
    parentElement: {
      getBoundingClientRect: () => ({ width, height })
    },
    getContext: (type) => (type === '2d' ? ctx : null)
  };
  return { canvas, fillTexts, strokeRects, fillRects, lineDashes };
}

test('TODO-3 集約正確性: FIXTURE_11_12 の日足24本から週足6本が手計算と完全一致する（本数・高安・始終）', () => {
  const { bars: weekly } = aggregateWeeklyBars(FIXTURE_11_12);
  assert.equal(weekly.length, 6);

  // 第1週 (2026-11-02〜11-06, 11/03 祝日飛び → 4本, partial: true)
  assert.deepEqual(
    {
      date: weekly[0].date,
      barCount: weekly[0].barCount,
      o: weekly[0].o,
      h: weekly[0].h,
      l: weekly[0].l,
      c: weekly[0].c,
      partial: weekly[0].partial,
      missingDates: weekly[0].missingDates
    },
    {
      date: '2026-11-02',
      barCount: 4,
      o: 62972.02,
      h: 63615.32,
      l: 56745.81,
      c: 57434.77,
      partial: true,
      missingDates: ['2026-11-03']
    }
  );

  // 第2週 (2026-11-09〜11-13, 5本, partial: false)
  assert.equal(weekly[1].date, '2026-11-09');
  assert.equal(weekly[1].barCount, 5);
  assert.equal(weekly[1].o, 57960.7);
  assert.equal(weekly[1].h, 61902.5);
  assert.equal(weekly[1].l, 57775.16);
  assert.equal(weekly[1].c, 61142.35);
  assert.equal(weekly[1].partial, false);

  // 第5週 (2026-11-30〜12-04, 5本, partial: false)
  assert.equal(weekly[4].date, '2026-11-30');
  assert.equal(weekly[4].barCount, 5);
  assert.equal(weekly[4].o, 59289.52);
  assert.equal(weekly[4].h, 62157.84);
  assert.equal(weekly[4].l, 59279.14);
  assert.equal(weekly[4].c, 59944.73);
  assert.equal(weekly[4].partial, false);

  // 第6週 (2026-12-07 月曜1本のみ)
  assert.equal(weekly[5].date, '2026-12-07');
  assert.equal(weekly[5].barCount, 1);
  assert.equal(weekly[5].o, 60407.23);
  assert.equal(weekly[5].h, 60737.57);
  assert.equal(weekly[5].l, 59328.76);
  assert.equal(weekly[5].c, 59756.85);
});

test('TODO-3 集約正確性: FIXTURE_10_12 から月足3本が手計算と完全一致し、provisional バーは集約から除外される', () => {
  const withProvisional = [
    ...FIXTURE_10_12,
    { date: '2026-12-08', o: 55000, h: 75000, l: 50000, c: 55000, provisional: true }
  ];
  const { bars: monthly } = aggregateMonthlyBars(withProvisional);
  assert.equal(monthly.length, 3);

  // 2026-10 (21本)
  assert.equal(monthly[0].date, '2026-10-01');
  assert.equal(monthly[0].period, '2026-10');
  assert.equal(monthly[0].barCount, 21);
  assert.equal(monthly[0].o, 67106.52);
  assert.equal(monthly[0].h, 70798.62);
  assert.equal(monthly[0].l, 61462.61);
  assert.equal(monthly[0].c, 63290.11);
  assert.equal(monthly[0].partial, true);
  assert.deepEqual(monthly[0].missingDates, ['2026-10-12']);

  // 2026-11 (19本)
  assert.equal(monthly[1].date, '2026-11-01');
  assert.equal(monthly[1].barCount, 19);
  assert.equal(monthly[1].o, 62972.02);
  assert.equal(monthly[1].h, 63615.32);
  assert.equal(monthly[1].l, 56436.65);
  assert.equal(monthly[1].c, 60070.75);
  assert.equal(monthly[1].partial, true);
  assert.deepEqual(monthly[1].missingDates, ['2026-11-03', '2026-11-23']);

  // 2026-12 (5本: 12-08 provisional の 75000 / 50000 が混入していないこと)
  assert.equal(monthly[2].date, '2026-12-01');
  assert.equal(monthly[2].barCount, 5);
  assert.equal(monthly[2].o, 60045.94);
  assert.equal(monthly[2].h, 62157.84);
  assert.equal(monthly[2].l, 59328.76);
  assert.equal(monthly[2].c, 59756.85);
});

test('TODO-3 欠落検知: 本番長期データおよび 2026-12-07 欠落合成フィクスチャで partial が立ち欠落日が返る', () => {
  // 1) 本番長期データ (10年取得では 2026-12-07 が含まれ欠落解消、祝日等を含む平日欠落候補を検知)
  const mtfProd = buildMultiTimeframeBars(PROD_DATA);
  assert.equal(mtfProd.dataQuality.hasMissingCandidates, true);
  assert.equal(mtfProd.dataQuality.missingDates.includes('2026-12-07'), false, '10年取得データには 2026-12-07 が含まれること');
  assert.equal(mtfProd.dataQuality.missingDates.length, 168);
  assert.equal(mtfProd.dataQuality.latestMissingDate, '2026-11-23');

  const novMonth = mtfProd.monthly.bars.find(b => b.period === '2026-11');
  assert.ok(novMonth);
  assert.equal(novMonth.partial, true);
  assert.deepEqual(novMonth.missingDates, ['2026-11-03', '2026-11-23']);

  // 本番データの欠落候補は全て祝日・休場日のため警告にはならず折りたたみ情報表示
  const notice = formatDataQualityNotice(mtfProd.dataQuality);
  assert.equal(notice.visible, true);
  assert.equal(notice.severity, 'info');
  assert.ok(notice.summary.includes('休場日'));
  assert.equal(mtfProd.dataQuality.classification.nonHolidayDates.length, 0);

  // 1-b) 本番データから 2026-12-07 を抜いたケース（12-04 確定 → 12-08 provisional）で 2026-12-07 欠落を検知すること
  const prodWithout1207 = PROD_DATA.filter(b => b.date !== '2026-12-07');
  const mtfWithout1207 = buildMultiTimeframeBars(prodWithout1207);
  assert.ok(mtfWithout1207.dataQuality.missingDates.includes('2026-12-07'));
  assert.equal(mtfWithout1207.dataQuality.latestMissingDate, '2026-12-07');
  const decMonthMissing = mtfWithout1207.monthly.bars.find(b => b.period === '2026-12');
  assert.ok(decMonthMissing && decMonthMissing.partial === true);
  assert.deepEqual(decMonthMissing.missingDates, ['2026-12-07']);
  assert.ok(formatDataQualityNotice(mtfWithout1207.dataQuality).summary.includes('2026-12-07'));

  // 2) 12-04 確定 → 12-08 確定のフィクスチャでは 2026-12-07 週と 2026-12 月の両方に partial が立つ
  const fixtureWithGap = [
    { date: '2026-12-03', o: 60832.9, h: 61773.01, l: 60704.12, c: 61609.9 },
    { date: '2026-12-04', o: 61662.66, h: 62157.84, l: 59748.54, c: 59944.73 },
    { date: '2026-12-08', o: 59080.78, h: 59189.04, l: 58608.7, c: 58896.6 }
  ];
  const mtfGap = buildMultiTimeframeBars(fixtureWithGap);
  assert.deepEqual(mtfGap.dataQuality.missingDates, ['2026-12-07']);
  const week1207 = mtfGap.weekly.bars.find(b => b.period === '2026-12-07');
  const month12 = mtfGap.monthly.bars.find(b => b.period === '2026-12');
  assert.ok(week1207 && week1207.partial === true);
  assert.deepEqual(week1207.missingDates, ['2026-12-07']);
  assert.ok(month12 && month12.partial === true);
  assert.deepEqual(month12.missingDates, ['2026-12-07']);

  // 3) 欠落なしの連続平日5本では partial: false / hasMissingCandidates: false
  const noGap = [
    { date: '2026-11-30', o: 100, h: 110, l: 95, c: 105 },
    { date: '2026-12-01', o: 105, h: 112, l: 101, c: 108 },
    { date: '2026-12-02', o: 108, h: 115, l: 104, c: 110 },
    { date: '2026-12-03', o: 110, h: 116, l: 107, c: 112 },
    { date: '2026-12-04', o: 112, h: 118, l: 109, c: 115 }
  ];
  const detNoGap = detectMissingWeekdays(noGap);
  assert.equal(detNoGap.missingDates.length, 0);
  const mtfNoGap = buildMultiTimeframeBars(noGap);
  assert.equal(mtfNoGap.dataQuality.hasMissingCandidates, false);
  assert.equal(mtfNoGap.weekly.bars[0].partial, false);
  assert.equal(formatDataQualityNotice(mtfNoGap.dataQuality).visible, false);
});

test('TODO-4 上位足検出アンカー: 完成した週足 FVG/IR および 月足 FVG/IR が正確に検出され、進行中期間は除外される', () => {
  // FIXTURE_10_12 (最終確定日 2026-12-07 月):
  // - 週足 2026-12-07(月) と 月足 2026-12 は進行中 (incomplete: true) のため判定から除外
  // - 完成済み週足 2026-10-12 Bearish FVG・2026-11-16 Bearish IR は検出される
  // - 進行中足に依存する 週足 2026-11-30 Bullish FVG・月足 2026-11-01 Bearish IR は検出されない
  const smc10 = analyzeSMC(FIXTURE_10_12);
  assert.equal(smc10.mtf.weekly.bars.length, 11);
  assert.equal(smc10.mtf.weekly.completedCount, 10);
  assert.equal(smc10.mtf.weekly.hasIncomplete, true);
  assert.equal(smc10.mtf.monthly.bars.length, 3);
  assert.equal(smc10.mtf.monthly.completedCount, 2);
  assert.equal(smc10.mtf.monthly.hasIncomplete, true);

  const weeklyBearFvg = smc10.mtf.weekly.fvgs.find(
    f => f.type === 'Bearish FVG' && f.date === '2026-10-12'
  );
  assert.ok(weeklyBearFvg, '完成週足 2026-10-12 Bearish FVG が検出されること');
  assert.equal(weeklyBearFvg.bottom, 65404.63);
  assert.equal(weeklyBearFvg.top, 68150.02);
  assert.equal(weeklyBearFvg.status, '未埋め');

  const weeklyBullFvgIncomplete = smc10.mtf.weekly.fvgs.find(
    f => f.type === 'Bullish FVG' && f.date === '2026-11-30'
  );
  assert.equal(weeklyBullFvgIncomplete, undefined, '進行中週(2026-12-07)を3本目に使う 週足 2026-11-30 Bullish FVG は除外されること');

  const monthlyBearIrIncomplete = smc10.mtf.monthly.irs.find(
    r => r.type === 'Bearish IR' && r.date === '2026-11-01'
  );
  assert.equal(monthlyBearIrIncomplete, undefined, '進行中月(2026-12)を3本目に使う 月足 2026-11-01 Bearish IR は除外されること');

  // 本番長期データ (10年2441本 / 最終確定日 2026-12-07 月 / 12-08 は provisional):
  // - 週足 2026-12-07(月) は進行中(522本中521本完成)、月足 2026-12 は進行中(121本中120本完成)
  const smcProd = analyzeSMC(PROD_DATA);
  assert.equal(smcProd.mtf.monthly.bars.length, 121);
  assert.equal(smcProd.mtf.monthly.completedCount, 120);
  assert.equal(smcProd.mtf.monthly.hasIncomplete, true);
  assert.equal(smcProd.mtf.weekly.bars.length, 522);
  assert.equal(smcProd.mtf.weekly.completedCount, 521);
  assert.equal(smcProd.mtf.weekly.hasIncomplete, true);

  const monthlyBullFvg = smcProd.mtf.monthly.fvgs.find(
    f => f.type === 'Bullish FVG' && f.date === '2025-10-01'
  );
  assert.ok(monthlyBullFvg, '完成月足 2025-10-01 Bullish FVG が検出されること');
  assert.equal(monthlyBullFvg.bottom, 45852.75);
  assert.equal(monthlyBullFvg.top, 48235.3);
  assert.equal(monthlyBullFvg.status, '未埋め');

  // 進行中月(2026-12)を3本目に使う月足 Bearish IR (2026-11-01) は除外される
  assert.equal(smcProd.mtf.monthly.recentBearIr, null);

  // 完成週足で構成される 週足 Bearish IR (2026-11-16, 3本目 2026-11-23) は検出される
  const prodWeeklyBearIr = smcProd.mtf.weekly.recentBearIr;
  assert.ok(prodWeeklyBearIr);
  assert.equal(prodWeeklyBearIr.date, '2026-11-16');
  assert.equal(prodWeeklyBearIr.price, 57775.16);
  assert.equal(prodWeeklyBearIr.broken, true);
});

test('HTF スコア反映: 配点総枠(35/30/25/10)を維持したまま完成済み月足・週足 FVG/IR が HTF 枠へ対称反映される', () => {
  // 1) FIXTURE_10_12: 進行中月(2026-12)・進行中週(2026-12-07)を除外 ->
  //    完成週足 Bearish IR (57,775.16) 突破 (+2) のみが反映 (-6 → -4, 総合 -56 [Phase 3E CE-D-V1で吸引-8廃止])
  const smc10 = analyzeSMC(FIXTURE_10_12);
  assert.deepEqual(
    smc10.bias.components.map(c => c.max),
    [35, 30, 25, 10]
  );
  assert.equal(smc10.mtf.htfAdjustment.baseScore, -6);
  assert.equal(smc10.mtf.htfAdjustment.delta, 2);
  assert.equal(smc10.bias.components[3].score, -4);
  assert.equal(smc10.bias.score, -56);

  // 2) FIXTURE_10_12 の上下鏡像 (中心 60,000円: M=120000) で HTF 枠・補正・総合スコアが完全符号反転すること
  const M = 120000;
  const mirrored10 = FIXTURE_10_12.map(b => ({
    date: b.date,
    o: Number((M - b.o).toFixed(2)),
    h: Number((M - b.l).toFixed(2)),
    l: Number((M - b.h).toFixed(2)),
    c: Number((M - b.c).toFixed(2))
  }));
  const smc10Mir = analyzeSMC(mirrored10);
  assert.equal(smc10Mir.mtf.htfAdjustment.baseScore, 6);
  assert.equal(smc10Mir.mtf.htfAdjustment.delta, -2);
  assert.equal(smc10Mir.bias.components[3].score, 4);
  assert.equal(smc10Mir.bias.score, 56);

  // 3) 本番長期データ (最終確定 2026-12-07): 進行中月(2026-12)・進行中週(2026-12-07)除外、
  //    完成週足 Bearish IR 突破 (+2) のみ適用 -> HTF -6 + (+2) = -4, 総合 -61 (Phase 3E CE-D-V1で吸引-8廃止)
  const smcProd = analyzeSMC(PROD_DATA);
  assert.equal(smcProd.mtf.htfAdjustment.baseScore, -6);
  assert.equal(smcProd.mtf.htfAdjustment.delta, 2);
  assert.equal(smcProd.bias.components[3].score, -4);
  assert.equal(smcProd.bias.score, -61);

  // 3-b) 同長期データを 2026-12-04 まででカットした場合は Phase 3E CE-D-V1 の 12-04 アンカー (-63) と完全一致
  const smcProd1204 = analyzeSMC(PROD_DATA.filter(b => b.date <= '2026-12-04'));
  assert.equal(smcProd1204.mtf.htfAdjustment.baseScore, -8);
  assert.equal(smcProd1204.mtf.htfAdjustment.delta, 2);
  assert.equal(smcProd1204.bias.components[3].score, -6);
  assert.equal(smcProd1204.bias.score, -63);

  // 4) evaluateHtfMtfAdjustment の FVG ゾーン内 CE 反発/吸引ルール検証（月足 ±4/±2、週足 ±3/±1）
  const synthMonthly = analyzeTimeframeStructure([
    { date: '2026-01-01', o: 40000, h: 41000, l: 39500, c: 40800 },
    { date: '2026-02-01', o: 40800, h: 44000, l: 40500, c: 43800 },
    { date: '2026-03-01', o: 43800, h: 45000, l: 43000, c: 44500 }
  ], 41500, { timeframe: 'monthly' });
  // 月足 Bullish FVG: 41000〜43000, CE=42000
  assert.equal(synthMonthly.unfilledFvgs.length, 1);
  // CE 以下 (41500) → +4
  assert.equal(evaluateHtfMtfAdjustment(null, synthMonthly, 41500).delta, 4);
  // CE 超 (42500) → -2
  assert.equal(evaluateHtfMtfAdjustment(null, synthMonthly, 42500).delta, -2);
  // ゾーン外 (44500) → 0
  assert.equal(evaluateHtfMtfAdjustment(null, synthMonthly, 44500).delta, 0);
});

test('時間足タブ切替 & 日足上位足オーバーレイ: モック Canvas で月足/週足/日足すべてエラーなく描画される', () => {
  const smc = analyzeSMC(PROD_DATA);
  const baseLayers = {
    liquidity: true,
    keyLevels: true,
    fvg: true,
    ir: true,
    weeklyFvgIr: true,
    monthlyFvgIr: true,
    htfLiquidity: true,
    pd: true
  };

  // 1) 日足タブ + 上位足オーバーレイ ON（本番長期データでも初期表示は直近60本を維持し、完成週足 Bearish IR が描画される）
  const dailyMock = createMockCanvas();
  const dailyState = {
    data: PROD_DATA,
    timeframe: 'daily',
    layers: { ...baseLayers },
    bodyOnly: false,
    isSimulating: false,
    hoverIdx: null,
    viewStart: Infinity,
    viewCount: 60
  };
  const metaDaily = drawChart(dailyMock.canvas, smc, dailyState);
  assert.equal(metaDaily.timeframe, 'daily');
  assert.equal(metaDaily.total, PROD_DATA.length);
  assert.equal(metaDaily.n, 60);
  const dailyTexts = dailyMock.fillTexts.map(t => t.text).join(' | ');
  assert.ok(dailyTexts.includes('[W] Bear IR'), '日足チャート上に完成週足 Bearish IR オーバーレイが描画されること');
  assert.equal(dailyTexts.includes('[M] Bear IR'), false, '進行中月(2026-12)依存の月足 Bearish IR は描画されないこと');

  // オーバーレイ OFF で [M]/[W] ラベルが消えること
  const dailyOffMock = createMockCanvas();
  const dailyOffState = {
    ...dailyState,
    layers: { ...baseLayers, weeklyFvgIr: false, monthlyFvgIr: false, htfLiquidity: false }
  };
  drawChart(dailyOffMock.canvas, smc, dailyOffState);
  const dailyOffTexts = dailyOffMock.fillTexts.map(t => t.text).join(' | ');
  assert.equal(dailyOffTexts.includes('[M]'), false);
  assert.equal(dailyOffTexts.includes('[W]'), false);

  // 2) 週足タブ（最新週 2026-12-07 月曜1本は進行中ラベルが付く）
  const weeklyMock = createMockCanvas();
  const weeklyState = {
    data: PROD_DATA,
    timeframe: 'weekly',
    layers: { ...baseLayers },
    bodyOnly: false,
    isSimulating: false,
    hoverIdx: null,
    viewStart: Infinity,
    viewCount: 52
  };
  const metaWeekly = drawChart(weeklyMock.canvas, smc, weeklyState);
  assert.equal(metaWeekly.timeframe, 'weekly');
  assert.equal(metaWeekly.total, 522);
  assert.equal(metaWeekly.n, 52);
  const weeklyCtx = resolveChartTimeframeContext(smc, weeklyState);
  assert.equal(weeklyCtx.bars.length, 522);
  const weeklyTexts = weeklyMock.fillTexts.map(t => t.text).join(' | ');
  assert.ok(weeklyTexts.includes('進行中'), '月曜1本のみの最新週(2026-12-07)に「進行中」ラベルが付くこと');

  // 3) 月足タブ（進行中月 2026-12 も表示用バーとして描画され「進行中」ラベルが付く）
  const monthlyMock = createMockCanvas();
  const monthlyState = {
    data: PROD_DATA,
    timeframe: 'monthly',
    layers: { ...baseLayers },
    bodyOnly: false,
    isSimulating: false,
    hoverIdx: null,
    viewStart: Infinity,
    viewCount: 26
  };
  const metaMonthly = drawChart(monthlyMock.canvas, smc, monthlyState);
  assert.equal(metaMonthly.timeframe, 'monthly');
  assert.equal(metaMonthly.total, 121);
  assert.equal(metaMonthly.n, 26);
  const monthlyTexts = monthlyMock.fillTexts.map(t => t.text).join(' | ');
  assert.ok(monthlyTexts.includes('2026-12'), '月足X軸に YYYY-MM 形式ラベルが描画されること');
  assert.ok(monthlyTexts.includes('進行中'), '進行中の最新月足バー(2026-12)に「進行中」ラベルが描画されること');
  assert.ok(monthlyTexts.includes('Bull FVG'), '完成月足の Bullish FVG が月足チャートに描画されること');
  assert.equal(monthlyTexts.includes('Bearish IR'), false, '進行中月に依存する月足 Bearish IR は描画されないこと');
});

test('Phase 2 追加決定: 進行中フラグ(incomplete)の境界条件（週の途中/金曜完成・月の途中/月末平日完成・過去期間・provisional）', () => {
  assert.equal(getCalendarWeekEndWeekday('2026-11-30'), '2026-12-04');
  assert.equal(getCalendarWeekEndWeekday('2026-12-07'), '2026-12-11');
  // 2026-10-31 は土曜なので最終平日は 10-30(金)
  assert.equal(getCalendarMonthEndWeekday('2026-10'), '2026-10-30');
  // 2026-11-30 は月曜なので最終平日は 11-30(月)
  assert.equal(getCalendarMonthEndWeekday('2026-11'), '2026-11-30');
  // 2026-12-31 は木曜なので最終平日は 12-31(木)
  assert.equal(getCalendarMonthEndWeekday('2026-12'), '2026-12-31');

  // 1) FIXTURE_11_12 (最終確定 2026-12-07 月): 最新週(12-07)と最新月(2026-12)のみ incomplete: true、過去はすべて false
  const mtf1112 = buildMultiTimeframeBars(FIXTURE_11_12);
  assert.deepEqual(
    mtf1112.weekly.bars.map(b => b.incomplete),
    [false, false, false, false, false, true]
  );
  assert.deepEqual(
    mtf1112.monthly.bars.map(b => b.incomplete),
    [false, true]
  );

  // 2) 金曜確定 (2026-12-04) + 翌週 provisional (2026-12-08) の場合:
  //    provisional は最新確定日を進めないが、12-04 が金曜なので 2026-11-30 週は完成(false)、2026-12 月は進行中(true)
  const prodFriConfirmed = PROD_DATA.filter(b => b.date !== '2026-12-07');
  const mtfProdFri = buildMultiTimeframeBars(prodFriConfirmed);
  assert.equal(mtfProdFri.weekly.bars.every(b => b.incomplete === false), true);
  assert.equal(mtfProdFri.monthly.bars.slice(0, -1).every(b => b.incomplete === false), true);
  assert.equal(mtfProdFri.monthly.bars[mtfProdFri.monthly.bars.length - 1].period, '2026-12');
  assert.equal(mtfProdFri.monthly.bars[mtfProdFri.monthly.bars.length - 1].incomplete, true);

  // 2-b) 月曜確定 (2026-12-07) + 火曜 provisional (2026-12-08) の本番データそのままでは
  //      最新週 (2026-12-07) と最新月 (2026-12) の両方が進行中 (incomplete: true)
  const mtfProd = buildMultiTimeframeBars(PROD_DATA);
  assert.equal(mtfProd.weekly.bars.slice(0, -1).every(b => b.incomplete === false), true);
  assert.equal(mtfProd.weekly.bars[mtfProd.weekly.bars.length - 1].period, '2026-12-07');
  assert.equal(mtfProd.weekly.bars[mtfProd.weekly.bars.length - 1].incomplete, true);
  assert.equal(mtfProd.monthly.bars.slice(0, -1).every(b => b.incomplete === false), true);
  assert.equal(mtfProd.monthly.bars[mtfProd.monthly.bars.length - 1].period, '2026-12');
  assert.equal(mtfProd.monthly.bars[mtfProd.monthly.bars.length - 1].incomplete, true);

  // 3) 木曜確定 (2026-12-03) + 金曜 provisional (2026-12-04):
  //    金曜がまだ未確定なので 2026-11-30 週は incomplete: true
  const thuConfirmedFriProv = [
    ...FIXTURE_11_12.filter(b => b.date <= '2026-12-03'),
    { ...FIXTURE_11_12.find(b => b.date === '2026-12-04'), provisional: true }
  ];
  const wThu = aggregateWeeklyBars(thuConfirmedFriProv);
  assert.equal(wThu.bars[wThu.bars.length - 1].period, '2026-11-30');
  assert.equal(wThu.bars[wThu.bars.length - 1].incomplete, true);
  assert.equal(wThu.bars.slice(0, -1).every(b => b.incomplete === false), true);

  // 4) 月末が土曜の月 (2026-10) で 10-30(金) が最終確定なら 2026-10 は完成 (incomplete: false)
  const octComplete = FIXTURE_10_12.filter(b => b.date <= '2026-10-30');
  const mOctComplete = aggregateMonthlyBars(octComplete);
  assert.equal(mOctComplete.bars.length, 1);
  assert.equal(mOctComplete.bars[0].period, '2026-10');
  assert.equal(mOctComplete.bars[0].incomplete, false);

  // 5) 10-29(木) までなら 10-30(金) が残っているため 2026-10 は進行中 (incomplete: true)
  const octInProgress = FIXTURE_10_12.filter(b => b.date <= '2026-10-29');
  const mOctInProgress = aggregateMonthlyBars(octInProgress);
  assert.equal(mOctInProgress.bars[0].incomplete, true);
});

test('Phase 2 追加決定: 進行中の週・月は HTF 検出/補正から除外され、期間完成後は従来どおり検出・補正が効く', () => {
  // 1) 月足: FIXTURE_10_12 は 2026-12 が進行中のため 月足 Bearish IR (61,462.61) は未検出・補正なし
  const smcInProgress = analyzeSMC(FIXTURE_10_12);
  assert.equal(smcInProgress.mtf.monthly.recentBearIr, null);
  assert.equal(
    smcInProgress.mtf.htfAdjustment.notes.some(n => n.includes('月足Bearish IR')),
    false
  );

  // 2026-12-31(木)の確定足を追加して 2026-12 月を完成させると、月足 Bearish IR (61,462.61) が検出され -4 補正が効く
  const fixtureDecCompleted = [
    ...FIXTURE_10_12,
    { date: '2026-12-31', o: 59800, h: 60100, l: 59500, c: 59756.85 }
  ];
  const smcDecCompleted = analyzeSMC(fixtureDecCompleted);
  assert.equal(smcDecCompleted.mtf.monthly.hasIncomplete, false);
  assert.equal(smcDecCompleted.mtf.monthly.completedCount, 3);
  assert.ok(smcDecCompleted.mtf.monthly.recentBearIr, '2026-12 完成後は月足 Bearish IR が検出されること');
  assert.equal(smcDecCompleted.mtf.monthly.recentBearIr.price, 61462.61);
  assert.equal(smcDecCompleted.mtf.monthly.recentBearIr.held, true);
  assert.equal(smcDecCompleted.mtf.monthly.recentBearIr.broken, false);
  assert.ok(
    smcDecCompleted.mtf.htfAdjustment.notes.some(n => n.includes('月足Bearish IR(61,462.61)がレジスタンスとして有効(-4)')),
    '完成月足 Bearish IR の -4 補正が適用されること'
  );

  // 2) 週足: FIXTURE_10_12 に 2026-12-11(金) を追加して 12-07 週を完成させると、週足 2026-11-30 Bullish FVG が検出される
  const fixtureWeekCompleted = [
    ...FIXTURE_10_12,
    { date: '2026-12-11', o: 59800, h: 60500, l: 59400, c: 60100 }
  ];
  const smcWeekCompleted = analyzeSMC(fixtureWeekCompleted);
  assert.equal(smcWeekCompleted.mtf.weekly.hasIncomplete, false);
  const completedWeeklyBullFvg = smcWeekCompleted.mtf.weekly.fvgs.find(
    f => f.type === 'Bullish FVG' && f.date === '2026-11-30'
  );
  assert.ok(completedWeeklyBullFvg, '12-07週が完成すると 2026-11-30 週足 Bullish FVG が検出されること');
  assert.equal(completedWeeklyBullFvg.bottom, 59262.57);
  assert.equal(completedWeeklyBullFvg.top, 59328.76);

  // 3) analyzeTimeframeStructure / evaluateHtfMtfAdjustment 単体レベルでも incomplete バーが除外されること
  const barsWithIncomplete = [
    { date: '2026-01-01', o: 40000, h: 41000, l: 39500, c: 40800, incomplete: false },
    { date: '2026-02-01', o: 40800, h: 44000, l: 40500, c: 43800, incomplete: false },
    { date: '2026-03-01', o: 43800, h: 45000, l: 43000, c: 44500, incomplete: true }
  ];
  const structIncomplete = analyzeTimeframeStructure(barsWithIncomplete, 41500, { timeframe: 'monthly' });
  assert.equal(structIncomplete.bars.length, 3, '表示用 bars は進行中バーを含む3本を保持');
  assert.equal(structIncomplete.completedCount, 2, '判定対象は完成バー2本のみ');
  assert.equal(structIncomplete.fvgs.length, 0, '3本目が進行中のため FVG は未検出');
  assert.equal(structIncomplete.irs.length, 0, '3本目が進行中のため IR は未検出');
  assert.equal(evaluateHtfMtfAdjustment(null, structIncomplete, 41500).delta, 0);

  // 3本目が完成 (incomplete: false) になれば従来どおり FVG 検出と +4 補正が効く
  const barsAllComplete = barsWithIncomplete.map(b => ({ ...b, incomplete: false }));
  const structComplete = analyzeTimeframeStructure(barsAllComplete, 41500, { timeframe: 'monthly' });
  assert.equal(structComplete.completedCount, 3);
  assert.equal(structComplete.unfilledFvgs.length, 1);
  assert.equal(evaluateHtfMtfAdjustment(null, structComplete, 41500).delta, 4);

  // evaluateHtfMtfAdjustment へ incomplete な IR/FVG を直接渡しても防御的に無視される
  const forgedStruct = {
    bars: barsWithIncomplete,
    recentBearIr: {
      type: 'Bearish IR',
      date: '2026-02-01',
      testDate: '2026-03-01',
      price: 42000,
      tested: true,
      held: true,
      broken: false
    },
    unfilledFvgs: [
      {
        type: 'Bullish FVG',
        date: '2026-02-01',
        confirmDate: '2026-03-01',
        bottom: 41000,
        top: 43000,
        ce: 42000
      }
    ]
  };
  assert.equal(evaluateHtfMtfAdjustment(null, forgedStruct, 41500).delta, 0);
});
