import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  analyzeSMC,
  filterConfirmedBars,
  getCalendarWeekStart,
  getPreviousYearMonth,
  selectCalendarPrevPeriods,
  computeWhatIfPresets
} from '../js/smc_engine.js';
import { buildKeyLevelDrawList } from '../js/chart.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_11_12 = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/nikkei225_2026_11_12.json'), 'utf8')
).data;
const FIXTURE_10_12 = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/nikkei225_2026_10_12.json'), 'utf8')
).data;

test('既知実データ (2026-11-02〜12-07) の主要 SMC アンカー検出', () => {
  const smc = analyzeSMC(FIXTURE_11_12);

  assert.equal(smc.confirmedCount, 24);
  assert.equal(smc.hasProvisional, false);
  assert.equal(smc.latestConfirmedDate, '2026-12-07');
  assert.equal(smc.curPrice, 59756.85);

  // 特別 Liquidity: pd / pw / pm
  assert.equal(smc.keyLevels.pdHigh.price, 62157.84);
  assert.equal(smc.keyLevels.pdLow.price, 59748.54);
  assert.equal(smc.keyLevels.pdLow.swept, true);
  assert.equal(smc.keyLevels.pdHigh.swept, false);

  assert.equal(smc.keyLevels.pwHigh.price, 62157.84);
  assert.equal(smc.keyLevels.pwLow.price, 59279.14);
  assert.equal(smc.keyLevels.pwLow.swept, false);

  assert.equal(smc.keyLevels.pmHigh.price, 63615.32);
  assert.equal(smc.keyLevels.pmLow.price, 56436.65);

  // 11/30 Bullish FVG: 58,738.02 〜 59,631.89
  const bullFvg1130 = smc.fvgs.find(
    f => f.type === 'Bullish FVG' && f.date === '2026-11-30'
  );
  assert.ok(bullFvg1130, '11/30 Bullish FVG が検出されること');
  assert.equal(bullFvg1130.bottom, 58738.02);
  assert.equal(bullFvg1130.top, 59631.89);
  assert.equal(Number(bullFvg1130.ce.toFixed(3)), 59184.955);
  assert.equal(bullFvg1130.status, '一部埋め');
  assert.equal(smc.activeUnfilledBullFvg.date, '2026-11-30');

  // 12/04 Bearish IR: 60,704.12
  const bearIr1204 = smc.irs.find(
    r => r.type === 'Bearish IR' && r.date === '2026-12-04'
  );
  assert.ok(bearIr1204, '12/04 Bearish IR が検出されること');
  assert.equal(bearIr1204.price, 60704.12);
  assert.equal(bearIr1204.testDate, '2026-12-07');
  assert.equal(bearIr1204.tested, true);
  assert.equal(bearIr1204.held, true);
  assert.equal(bearIr1204.broken, false);
  assert.equal(bearIr1204.isRecent, true);
  assert.equal(smc.recentBearIr.price, 60704.12);
});

test('既知実データ (2026-11-02〜12-07) のバイアススコアと4枠内訳（現行アンカー）', () => {
  const smc = analyzeSMC(FIXTURE_11_12);

  // 2026-12-07(月)は進行中週(incomplete: true)のためHTF判定から除外され、
  // 完成週足5本(11/02〜11/30)の直近Bearish IR(2026-11-16, 57,775.16, 突破済)が +2 反映される:
  // Phase 3E (CE-D-V1) により日足Bullish FVG(11/30)のCE吸引(-8・1.5%マージン)を廃止し FVG/IR = -18、
  // HTF = base(-6) + delta(+2) = -4、総合 = -30 + -18 + -4 + -4 = -56
  assert.equal(smc.bias.score, -56);
  assert.equal(smc.bias.label, 'Strong Bearish');
  assert.equal(smc.bias.program, 'Sell Program 優位');

  assert.equal(smc.bias.components.length, 4);
  const [cLiq, cFvgIr, cPd, cHtf] = smc.bias.components;
  assert.equal(cLiq.max, 35);
  assert.equal(cFvgIr.max, 30);
  assert.equal(cPd.max, 25);
  assert.equal(cHtf.max, 10);

  assert.equal(cLiq.score, -30);
  assert.equal(cFvgIr.score, -18);
  assert.equal(cFvgIr.note.includes('吸引中'), false);
  assert.equal(cPd.score, -4);
  assert.equal(cHtf.score, -4);
});

test('OPEN-3: provisional バーは SMC 検出から除外され、確定足のみの結果と一致する', () => {
  const base = analyzeSMC(FIXTURE_11_12);
  const withProvisional = [
    ...FIXTURE_11_12,
    { date: '2026-12-08', o: 59000, h: 59200, l: 58500, c: 58800, provisional: true }
  ];

  const filtered = filterConfirmedBars(withProvisional);
  assert.equal(filtered.confirmed.length, FIXTURE_11_12.length);
  assert.equal(filtered.hasProvisional, true);

  const smc = analyzeSMC(withProvisional);
  assert.equal(smc.hasProvisional, true);
  assert.equal(smc.confirmedCount, 24);
  assert.equal(smc.latestConfirmedDate, '2026-12-07');
  assert.equal(smc.keyLevels.pdLow.price, base.keyLevels.pdLow.price);
  assert.equal(smc.keyLevels.pwLow.price, base.keyLevels.pwLow.price);
  assert.equal(smc.bias.score, base.bias.score);
});

test('ヒゲ非表示 (bodyOnly) モードは始値・終値ベースでスイングを検出する', () => {
  const wickMode = analyzeSMC(FIXTURE_11_12, undefined, { bodyOnly: false });
  const bodyMode = analyzeSMC(FIXTURE_11_12, undefined, { bodyOnly: true });

  const bslWick = wickMode.swings.find(s => s.type === 'BSL' && s.date === '2026-11-13');
  assert.ok(bslWick);
  assert.equal(bslWick.price, 61902.5);

  // bodyOnly の全スイング価格が該当足の max(o,c) または min(o,c) に一致すること
  for (const s of bodyMode.swings) {
    const bar = FIXTURE_11_12[s.idx];
    const expected = s.type === 'BSL' ? Math.max(bar.o, bar.c) : Math.min(bar.o, bar.c);
    assert.equal(s.price, expected);
  }
});

test('データ不足 (3本未満) でも例外を投げず安全に Neutral を返す', () => {
  const res = analyzeSMC(FIXTURE_11_12.slice(0, 2));
  assert.equal(res.bias.score, 0);
  assert.equal(res.bias.label, 'Neutral');
  assert.equal(res.swings.length, 0);
  assert.equal(res.fvgs.length, 0);
});

test('PART-2: 暦ベース前週(pw)・前月(pm)算出 — 2026-12-07(月)基準では11/30〜12/04(5本)と2026-11(19本)', () => {
  assert.equal(getCalendarWeekStart('2026-12-07'), '2026-12-07');
  assert.equal(getCalendarWeekStart('2026-12-04'), '2026-11-30');
  assert.equal(getPreviousYearMonth('2026-12'), '2026-11');
  assert.equal(getPreviousYearMonth('2026-01'), '2025-12');

  const periods = selectCalendarPrevPeriods(FIXTURE_11_12);
  assert.equal(periods.prevWeekBars.length, 5);
  assert.equal(periods.prevWeekBars[0].date, '2026-11-30');
  assert.equal(periods.prevWeekBars[4].date, '2026-12-04');
  assert.equal(periods.prevWeekLabel, '2026-11-30〜12-04');

  assert.equal(periods.prevMonthBars.length, 19);
  assert.equal(periods.prevMonthBars[0].date, '2026-11-02');
  assert.equal(periods.prevMonthBars[18].date, '2026-11-30');
  assert.equal(periods.prevMonthYM, '2026-11');
});

test('PART-2: 複数月データ(2026-10〜12-07)でも前月pmは2026-11のみを対象とし10月高値に汚染されない', () => {
  const smc = analyzeSMC(FIXTURE_10_12);
  // 2026-10の高値(70,798.62)ではなく2026-11の高値(63,615.32)が採用されること
  assert.equal(smc.keyLevels.pmHigh.price, 63615.32);
  assert.equal(smc.keyLevels.pmLow.price, 56436.65);
  assert.equal(smc.keyLevels.pmHigh.date, '2026-11');
  assert.equal(smc.keyLevels.pmHigh.barCount, 19);

  // 月足 P/D レンジも前暦月(2026-11)に連動する
  assert.equal(smc.pdRanges.monthly.high, 63615.32);
  assert.equal(smc.pdRanges.monthly.low, 56436.65);
  assert.equal(Number(smc.pdRanges.monthly.pct.toFixed(2)), 46.25);

  // 前週も2026-11-30〜12-04の5本
  assert.equal(smc.keyLevels.pwHigh.price, 62157.84);
  assert.equal(smc.keyLevels.pwLow.price, 59279.14);
  assert.equal(smc.keyLevels.pwLow.barCount, 5);
});

test('PART-2: 週中・金曜確定足(2026-12-04)基準では前暦週(11/24〜11/27, 4本)の高安が算出される', () => {
  const upToDec04 = FIXTURE_10_12.filter(b => b.date <= '2026-12-04');
  const periods = selectCalendarPrevPeriods(upToDec04);
  assert.equal(periods.prevWeekBars.length, 4);
  assert.deepEqual(
    periods.prevWeekBars.map(b => b.date),
    ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27']
  );

  const smc = analyzeSMC(upToDec04);
  assert.equal(smc.keyLevels.pwHigh.price, 59262.57);
  assert.equal(smc.keyLevels.pwLow.price, 56502.97);
  assert.equal(smc.keyLevels.pwHigh.date, '2026-11-24〜11-27');
  assert.equal(smc.keyLevels.pwHigh.barCount, 4);
  assert.equal(smc.keyLevels.pwHigh.swept, true);

  // 前月(2026-11)は19本
  assert.equal(smc.keyLevels.pmHigh.price, 63615.32);
  assert.equal(smc.keyLevels.pmLow.price, 56436.65);
  assert.equal(smc.keyLevels.pmHigh.date, '2026-11');
});

test('PART-2: 年跨ぎ(1月確定足)では前年12月が前暦月として選択される', () => {
  const crossYearBars = [
    { date: '2025-11-28', o: 40000, h: 45000, l: 39000, c: 41000 },
    { date: '2025-12-26', o: 41000, h: 42000, l: 40500, c: 41500 },
    { date: '2025-12-29', o: 41500, h: 42500, l: 41200, c: 42200 },
    { date: '2025-12-30', o: 42200, h: 42800, l: 41800, c: 42400 },
    { date: '2026-01-05', o: 42500, h: 43000, l: 42100, c: 42600 }
  ];
  const smc = analyzeSMC(crossYearBars);
  // 前暦月は 2025-12 のみ（2025-11 の高値45000は含まれない）
  assert.equal(smc.keyLevels.pmHigh.price, 42800);
  assert.equal(smc.keyLevels.pmLow.price, 40500);
  assert.equal(smc.keyLevels.pmHigh.date, '2025-12');
  assert.equal(smc.keyLevels.pmHigh.barCount, 3);
  // 前暦週は 2025-12-29(月)〜12-30(火) の2本
  assert.equal(smc.keyLevels.pwHigh.price, 42800);
  assert.equal(smc.keyLevels.pwLow.price, 41200);
  assert.equal(smc.keyLevels.pwHigh.barCount, 2);
});

test('PART-1: 別価格帯(38,000〜42,000円)の合成データで 60,000 / 60,704.12 / 11月 等の固定値が一切混入しない', () => {
  const synthBars = [
    { date: '2025-07-10', o: 39000, h: 40000, l: 38500, c: 39600 },
    { date: '2025-07-11', o: 39600, h: 41000, l: 39200, c: 40800 },
    { date: '2025-07-25', o: 40800, h: 42000, l: 40200, c: 41500 },
    { date: '2025-08-04', o: 41400, h: 41800, l: 40600, c: 40900 },
    { date: '2025-08-05', o: 40900, h: 41100, l: 39800, c: 40100 },
    { date: '2025-08-06', o: 40100, h: 40400, l: 39500, c: 39700 },
    { date: '2025-08-07', o: 39700, h: 40000, l: 39100, c: 39300 },
    { date: '2025-08-08', o: 39300, h: 39600, l: 38800, c: 39000 },
    { date: '2025-08-11', o: 39000, h: 39200, l: 38400, c: 38600 }
  ];
  const smc = analyzeSMC(synthBars);
  const serialized = JSON.stringify(smc);
  for (const forbidden of ['60,704', '60704', '58,738', '58738', '60,000', '11/20', '11/25', '12/04', '12/07', '11月']) {
    assert.equal(serialized.includes(forbidden), false, `固定文字列 ${forbidden} が混入していないこと`);
  }

  // Component 4 は 60,000 固定ではなく前月均衡(pmEq)ベースで評価されること
  const htfComp = smc.bias.components[3];
  assert.equal(htfComp.max, 10);
  assert.ok(htfComp.score < 0, '前月均衡割れ・下落継続のため HTF スコアは負になること');

  // What-If プリセットも合成データの価格帯に追従すること
  const whatIf = computeWhatIfPresets(smc, synthBars, 38600);
  assert.equal(whatIf.presets.live.price, 38600);
  assert.ok(whatIf.presets.pwLow.price < smc.keyLevels.pwLow.price);
  assert.ok(whatIf.slider.min < 38400 && whatIf.slider.max > 42000);
  assert.equal(JSON.stringify(whatIf).includes('59,150'), false);
  assert.equal(JSON.stringify(whatIf).includes('60,850'), false);
});

test('PART-3: 上下鏡像データで全4枠スコアと総合スコアが完全に符号反転（Bull/Bear 完全対称）', () => {
  const M = 120000;
  const mirrored = FIXTURE_11_12.map(b => ({
    date: b.date,
    o: Number((M - b.o).toFixed(2)),
    h: Number((M - b.l).toFixed(2)),
    l: Number((M - b.h).toFixed(2)),
    c: Number((M - b.c).toFixed(2))
  }));

  const orig = analyzeSMC(FIXTURE_11_12);
  const mir = analyzeSMC(mirrored);

  assert.equal(orig.bias.score, -56);
  assert.equal(mir.bias.score, 56);
  assert.equal(mir.bias.label, 'Strong Bullish');
  assert.equal(mir.bias.program, 'Buy Program 優位');

  // 4枠それぞれの配点枠が変わらず、スコアが完全反転すること
  for (let i = 0; i < 4; i++) {
    assert.equal(mir.bias.components[i].max, orig.bias.components[i].max);
    assert.equal(mir.bias.components[i].score, -orig.bias.components[i].score);
  }

  // 検出要素も対称に反転していること（Bearish IR -> Bullish IR, Bullish FVG -> Bearish FVG）
  assert.ok(mir.recentBullIr, '鏡像データで Bullish IR が検出されること');
  assert.equal(mir.recentBullIr.date, '2026-12-04');
  assert.equal(mir.recentBullIr.price, Number((M - 60704.12).toFixed(2)));
  assert.equal(mir.recentBullIr.broken, false);

  assert.ok(mir.activeUnfilledBearFvg, '鏡像データで未埋め Bearish FVG が検出されること');
  assert.equal(mir.activeUnfilledBearFvg.date, '2026-11-30');
});

test('PART-3: Bullish IR のサポート有効(+18) / 下抜け無効化(-18, HTF -8) と Bearish FVG の CE-D-V1 (吸引廃止0・反落-12・全埋め-10) が対称動作する', () => {
  const M = 120000;
  const mirrored = FIXTURE_11_12.map(b => ({
    date: b.date,
    o: Number((M - b.o).toFixed(2)),
    h: Number((M - b.l).toFixed(2)),
    l: Number((M - b.h).toFixed(2)),
    c: Number((M - b.c).toFixed(2))
  }));

  // 通常: Bullish IR (59,295.88) 上 + Bearish FVG (60,368.11〜61,261.98, CE=60,815.05) の下(1.5%マージン) -> +18 + 0 = +18 (V1で吸引+8廃止)
  const baseMir = analyzeSMC(mirrored);
  assert.equal(baseMir.bias.components[1].score, 18);
  assert.equal(baseMir.bias.components[1].note.includes('吸引中'), false);

  // What-If: Bearish FVG ゾーン内の CE 未満 (60,600) でも V1 により吸引(+8)は発火せず +18 + 0 = +18
  const atBearFvgBelowCe = analyzeSMC(mirrored, 60600, { isSimulating: true });
  assert.equal(atBearFvgBelowCe.bias.components[1].score, 18);
  assert.equal(atBearFvgBelowCe.bias.components[1].note.includes('吸引中'), false);

  // What-If: Bearish FVG の CE 以上 (61,000) まで上昇 -> Bullish IR有効(+18) + Bearish FVG反落帯(-12) = +6
  const atBearFvgAboveCe = analyzeSMC(mirrored, 61000, { isSimulating: true });
  assert.equal(atBearFvgAboveCe.bias.components[1].score, 6);

  // What-If: Bullish FVG 側でも CE 超ゾーン内 (59,400) は 0 点(-18)、CE 以下 (59,000) は +12(-6) で完全対称
  const atBullFvgAboveCe = analyzeSMC(FIXTURE_11_12, 59400, { isSimulating: true });
  assert.equal(atBullFvgAboveCe.bias.components[1].score, -18);
  assert.equal(atBullFvgAboveCe.bias.components[1].note.includes('吸引中'), false);
  const atBullFvgBelowCe = analyzeSMC(FIXTURE_11_12, 59000, { isSimulating: true });
  assert.equal(atBullFvgBelowCe.bias.components[1].score, -6);

  // What-If: Bullish IR (59,295.88) を下抜け (59,000) -> FVG/IR -18, HTF = base(-8) + 完成週足Bullish IR下抜け(-2) = -10
  const breakBullIr = analyzeSMC(mirrored, 59000, { isSimulating: true });
  assert.equal(breakBullIr.bias.components[1].score, -18);
  assert.equal(breakBullIr.bias.components[3].score, -10);
});

test('PART-3: チャート Key Levels は pd/pw/pm 全6水準を動的に描画対象とし同値水準・EQH/EQL を自動統合する', () => {
  // 12/07 データでは pdHigh === pwHigh (62,157.84)、pmLow 付近に EQL がある
  const smc = analyzeSMC(FIXTURE_11_12);
  const drawList = buildKeyLevelDrawList(smc.keyLevels, smc.eqPools);
  const allTags = drawList.map(d => d.tag).join(' | ');

  assert.ok(allTags.includes('pmHigh'));
  assert.ok(allTags.includes('pwHigh'));
  assert.ok(allTags.includes('pdHigh'));
  assert.ok(allTags.includes('pdLow'), '従来省略されていた pdLow も描画対象に含まれること');
  assert.ok(allTags.includes('pwLow'));
  assert.ok(allTags.includes('pmLow'));

  // pdHigh と pwHigh が同値なので 1 本に統合される
  const mergedHigh = drawList.find(d => d.tag.includes('pwHigh') && d.tag.includes('pdHigh'));
  assert.ok(mergedHigh);
  assert.equal(mergedHigh.price, 62157.84);

  // EQL が pmLow と一致するので EQL 注記が動的に付く
  const pmLowItem = drawList.find(d => d.tag.includes('pmLow'));
  assert.ok(pmLowItem.tag.includes('EQL'));

  // 全6水準がすべて異なる価格かつ EQ なしの場合は 6 本すべて独立描画され、EQL 注記は付かない
  const distinctList = buildKeyLevelDrawList({
    pmHigh: { price: 45000, swept: false },
    pwHigh: { price: 44000, swept: false },
    pdHigh: { price: 43000, swept: false },
    pdLow: { price: 42000, swept: false },
    pwLow: { price: 41000, swept: false },
    pmLow: { price: 40000, swept: false }
  }, []);
  assert.equal(distinctList.length, 6);
  assert.equal(distinctList.some(d => d.tag.includes('EQL') || d.tag.includes('EQH')), false);
});
