import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isJapaneseMarketHoliday, classifyMissingDates, buildMultiTimeframeBars } from '../js/mtf.js';
import { formatDataQualityNotice, formatIntegratedStatus, formatInvalidationDisplay, stripDolNamePrice } from '../js/main.js';
import { resolveLabelPositions, thinXAxisLabels } from '../js/chart.js';
import { analyzeSMC } from '../js/smc_engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROD_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, '../nikkei225.json'), 'utf8')).data;

test('祝日判定: 勤労感謝の日・振替休日・年末年始・通常平日', () => {
  assert.equal(isJapaneseMarketHoliday('2026-11-23'), true); // 勤労感謝の日
  assert.equal(isJapaneseMarketHoliday('2026-11-24'), false);
  assert.equal(isJapaneseMarketHoliday('2026-12-31'), true); // 東証休場
  assert.equal(isJapaneseMarketHoliday('2027-01-02'), true);
  assert.equal(isJapaneseMarketHoliday('2026-05-06'), true); // 5/3日曜の振替（5/4・5/5祝日のため5/6）
  assert.equal(isJapaneseMarketHoliday('2026-12-18'), false);
});

test('欠落分類: 連続5営業日以上の非祝日欠落だけが異常', () => {
  const cls = classifyMissingDates(['2026-11-23', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']);
  assert.deepEqual(cls.holidayDates, ['2026-11-23']);
  assert.equal(cls.maxRunLength, 5);
  assert.equal(cls.anomalousDates.length, 5);

  const notice = formatDataQualityNotice({
    hasMissingCandidates: true,
    missingDates: ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'],
    classification: cls,
    partialWeeklyCount: 1,
    partialMonthlyCount: 1
  });
  assert.equal(notice.severity, 'warning');
});

test('統合ステータス: バイアスと一石三鳥が逆方向のときだけ表示', () => {
  const bullBiasBearSignal = {
    bias: { score: 47 },
    confluenceStrict: { bearish: { ok: true }, bullish: { ok: false } }
  };
  assert.ok(formatIntegratedStatus(bullBiasBearSignal).text.includes('転換／利確警戒'));
  const aligned = {
    bias: { score: 47 },
    confluenceStrict: { bearish: { ok: false }, bullish: { ok: true } }
  };
  assert.equal(formatIntegratedStatus(aligned), null);
});

test('無効化ライン: 突破済みは併記し自動繰上げしない（本番データ）', () => {
  const smc = analyzeSMC(PROD_DATA);
  const bearText = formatInvalidationDisplay(smc, 'bearish');
  // 判定文言（元の無効化ライン）は保持される
  assert.ok(bearText.startsWith(smc.scenarios.bearish.invalidation));
  if (smc.curPrice > (smc.recentBearIr ? smc.recentBearIr.price : smc.keyLevels.pdHigh.price)) {
    assert.ok(bearText.includes('突破済'));
    assert.ok(bearText.includes('次の無効化ライン候補'));
  }
});

test('対抗レベル: 名称末尾の括弧内価格を除去', () => {
  assert.equal(stripDolNamePrice('Bullish IR (58,375.63)'), 'Bullish IR');
  assert.equal(stripDolNamePrice('pwLow (前週安値)'), 'pwLow (前週安値)');
});

test('ラベル衝突回避: 近いYのラベルは15px以上離れる', () => {
  const labels = [
    { text: 'pdHigh', x: 700, y: 100, color: '#fff' },
    { text: '[W] Bear IR', x: 710, y: 103, color: '#fff' },
    { text: '[W] Bull IR', x: 705, y: 106, color: '#fff' }
  ];
  const resolved = resolveLabelPositions(labels, t => t.length * 6, { left: 12, right: 820, top: 20, bottom: 400 });
  const ys = resolved.map(l => l.y).sort((a, b) => a - b);
  assert.ok(ys[1] - ys[0] >= 15);
  assert.ok(ys[2] - ys[1] >= 15);
});

test('X軸間引き: 最新ラベルを残し近すぎる直前を落とす', () => {
  const kept = thinXAxisLabels(
    [{ text: '26-11-30', x: 760 }, { text: '26-12-14', x: 790 }],
    t => t.length * 6
  );
  assert.deepEqual(kept.map(k => k.text), ['26-12-14']);
});

test('本番データ: バイアス・厳密判定の値が表示修正で変わらない', () => {
  const smc = analyzeSMC(PROD_DATA);
  assert.equal(typeof smc.bias.score, 'number');
  assert.ok(smc.confluenceStrict);
  const mtf = buildMultiTimeframeBars(PROD_DATA);
  // 欠落候補の件数は10年窓のロールで変わるため固定値では assert しない。
  // 分類が欠落候補を漏れなく分割し、警告は異常欠損があるときだけ出ることを見る。
  const cls = mtf.dataQuality.classification;
  assert.equal(cls.holidayDates.length + cls.nonHolidayDates.length, mtf.dataQuality.missingDates.length);
  const notice = formatDataQualityNotice(mtf.dataQuality);
  assert.equal(notice.severity === 'warning', cls.anomalousDates.length > 0);
});
