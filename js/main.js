import {
  INITIAL_NIKKEI_DATA,
  CHECKLIST_ITEMS,
  fmtNum,
  fmtSigned,
  showToast,
  fallbackCopy
} from './utils.js';
import { analyzeSMC, computeWhatIfPresets } from './smc_engine.js';
import { runBacktest } from './backtest.js';
import {
  DEFAULT_VIEW_COUNT,
  getDefaultViewCountForTimeframe,
  resolveChartTimeframeContext,
  computeViewport,
  resetViewportToLatest,
  zoomViewport,
  panViewport,
  drawChart
} from './chart.js';
import { detectNyDstMode, updateClocksAndKillzones } from './killzone.js';
import { fetchRemoteFeed } from './feed.js';

// ==================== APPLICATION STATE ====================
const initialViewport = resetViewportToLatest(INITIAL_NIKKEI_DATA.length, DEFAULT_VIEW_COUNT);

export const state = {
  data: INITIAL_NIKKEI_DATA.map(d => ({ ...d })),
  activeTab: 'overview',
  timeframe: 'daily', // 'monthly' | 'weekly' | 'daily'
  pdAnchor: 'monthly', // 'monthly' | 'swing' | 'weekly'
  layers: {
    liquidity: true,
    keyLevels: true,
    fvg: true,
    ir: true,
    weeklyFvgIr: true,
    monthlyFvgIr: true,
    htfLiquidity: false,
    pd: true
  },
  bodyOnly: false, // Institutional Liquidity mode (hide wicks)
  simPrice: INITIAL_NIKKEI_DATA[INITIAL_NIKKEI_DATA.length - 1].c,
  isSimulating: false,
  hoverIdx: null,
  viewStart: initialViewport.viewStart,
  viewCount: initialViewport.viewCount,
  scanFilter: 'all',
  btFilter: 'all',
  dstMode: detectNyDstMode(), // America/New_York オフセットから自動判定 (OPEN-7)
  planDirection: 'long', // 'long' | 'short'
  checklist: {},
  feedUrl: './nikkei225.json',
  autoFetch: true,
  lastSyncText: ''
};

let chartMeta = null;
let lastSmc = null;
let lastWhatIf = null;
let lastBacktest = null;
let lastBacktestDataKey = '';
let lastRenderedBacktest = null;
let lastRenderedBtFilter = null;
let lastRenderedBtLogBody = null;
let isDraggingChart = false;
let dragStartX = 0;
let dragStartViewStart = 0;

function computeBarsFingerprint(bars) {
  const arr = bars || [];
  let sumC = 0;
  let provCount = 0;
  for (let i = 0; i < arr.length; i++) {
    const b = arr[i];
    if (!b) continue;
    sumC += Number(b.c) || 0;
    if (b.provisional) provCount += 1;
  }
  const first = arr[0]?.date || '';
  const last = arr[arr.length - 1]?.date || '';
  return `${arr.length}|${provCount}|${first}|${last}|${sumC.toFixed(2)}`;
}

function ensureBacktest(bars) {
  const key = computeBarsFingerprint(bars);
  if (lastBacktest && lastBacktestDataKey === key) {
    return lastBacktest;
  }
  lastBacktest = runBacktest(bars);
  lastBacktestDataKey = key;
  return lastBacktest;
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  ['overview', 'scanner', 'backtest', 'killzone', 'data'].forEach(v => {
    const el = document.getElementById(`view-${v}`);
    if (el) el.classList.toggle('hidden', v !== tab);
  });
  if (tab === 'overview') {
    setTimeout(() => renderChartOnly(), 20);
  }
}

/**
 * localStorage から設定を復元する（PART-6 修正: '0' のときも autoFetch=false を正しく復元）。
 */
export function restoreSettingsFromStorage(targetState, storage) {
  if (!storage) return;
  try {
    const saved = storage.getItem('nk225_smc_chk');
    if (saved) targetState.checklist = JSON.parse(saved);
    const savedUrl = storage.getItem('nk225_smc_feed_url');
    if (savedUrl) targetState.feedUrl = savedUrl;
    const savedAuto = storage.getItem('nk225_smc_auto_fetch');
    if (savedAuto !== null) {
      targetState.autoFetch = savedAuto === '1';
    }
  } catch (_) {
    // ignore storage access errors
  }
}

/**
 * ヘッダー基準日時ラベルを生成する（PART-5 修正: 固定文字列 '12:35 JST' を廃止）。
 */
export function formatDataAsOfLabel(targetState, smc) {
  const last = targetState.data[targetState.data.length - 1];
  const baseDate = (smc && smc.latestConfirmedDate) || (last ? last.date : '—');
  if (targetState.isSimulating) {
    return `SIMULATION (${baseDate}基準)`;
  }
  if (targetState.lastSyncText) {
    return targetState.lastSyncText;
  }
  return `${baseDate} (初期データ)`;
}

function getLatestConfirmedBar(bars) {
  for (let i = bars.length - 1; i >= 0; i--) {
    if (!bars[i].provisional) return bars[i];
  }
  return bars[bars.length - 1];
}

const TIMEFRAME_TITLES = {
  monthly: '日経平均 月足 SMC 構造チャート',
  weekly: '日経平均 週足 SMC 構造チャート',
  daily: '日経平均 日足 SMC 構造チャート'
};

/**
 * データ品質（平日欠落候補）の表示用テキストを生成する（テスト可能な純粋関数）。
 */
export function formatDataQualityNotice(dataQuality) {
  if (!dataQuality || !dataQuality.hasMissingCandidates) {
    return { visible: false, severity: 'none', summary: '', detail: '' };
  }
  const cls = dataQuality.classification || { holidayDates: [], nonHolidayDates: dataQuality.missingDates, anomalousDates: [], maxRunLength: 0 };
  const holidayCount = cls.holidayDates.length;
  const nonHoliday = cls.nonHolidayDates || [];
  const partialText = `partial 週:${dataQuality.partialWeeklyCount} 月:${dataQuality.partialMonthlyCount}`;

  // 異常欠損（祝日を除く連続5営業日以上）だけを警告バナーにする
  if (cls.anomalousDates && cls.anomalousDates.length > 0) {
    const latest = cls.anomalousDates[cls.anomalousDates.length - 1];
    return {
      visible: true,
      severity: 'warning',
      summary: `データ異常欠損の疑い: 祝日を除く連続${cls.maxRunLength}営業日の欠落（直近 ${latest}）`,
      detail: `異常欠落: ${cls.anomalousDates.slice(-5).join(', ')} / ${partialText}`
    };
  }

  // 祝日・休場日のみ（または短い欠落）は折りたたみ情報表示に留める
  if (nonHoliday.length === 0) {
    return {
      visible: true,
      severity: 'info',
      summary: `休場日 ${holidayCount}日（祝日・年末年始、警告なし）`,
      detail: partialText
    };
  }
  const latestNonHoliday = nonHoliday[nonHoliday.length - 1];
  return {
    visible: true,
    severity: 'info',
    summary: `欠落候補 ${nonHoliday.length}日（直近 ${latestNonHoliday}、祝日${holidayCount}日は除外）`,
    detail: `非祝日候補: ${nonHoliday.slice(-5).reverse().join(', ')} / ${partialText}`
  };
}

/**
 * 総合バイアスと「一石三鳥」厳密判定が逆方向の場合の統合ステータス文言を返す。
 * 表示専用であり、バイアス・厳密判定のロジックは変更しない。
 */
export function formatIntegratedStatus(smc) {
  const score = smc?.bias?.score;
  const strict = smc?.confluenceStrict;
  if (!Number.isFinite(score) || !strict) return null;
  if (score >= 16 && strict.bearish?.ok) {
    return {
      text: '⚠ バイアスは上昇だが転換／利確警戒シグナル点灯中（Bearish 一石三鳥 3/3 成立）',
      cls: 'bg-amber-500/15 text-amber-200 border-amber-500/45'
    };
  }
  if (score <= -16 && strict.bullish?.ok) {
    return {
      text: '⚠ バイアスは下落だが反転／買戻し警戒シグナル点灯中（Bullish 一石三鳥 3/3 成立）',
      cls: 'bg-amber-500/15 text-amber-200 border-amber-500/45'
    };
  }
  if (strict.bearish?.ok && strict.bullish?.ok) {
    return {
      text: '⚠ 一石三鳥が両方向で成立中（方向の拮抗に注意）',
      cls: 'bg-amber-500/15 text-amber-200 border-amber-500/45'
    };
  }
  return null;
}

/**
 * シナリオ無効化ラインの表示文言。判定ロジックは変更せず、現在値が既に
 * 突破している場合は「突破済」と次の候補水準を併記する（自動繰上げはしない）。
 */
export function formatInvalidationDisplay(smc, direction) {
  const base = direction === 'bearish'
    ? smc?.scenarios?.bearish?.invalidation
    : smc?.scenarios?.bullish?.invalidation;
  if (!base || !smc?.keyLevels || !Number.isFinite(smc.curPrice)) return base || '';
  const cur = smc.curPrice;
  const kl = smc.keyLevels;

  const candidatesAbove = [
    { label: 'pdHigh', price: kl.pdHigh?.price },
    { label: 'pwHigh', price: kl.pwHigh?.price },
    { label: 'pmHigh', price: kl.pmHigh?.price },
    ...(smc.recentBearIr ? [{ label: '日足Bearish IR', price: smc.recentBearIr.price }] : []),
    ...(smc.mtf?.weekly?.recentBearIr ? [{ label: '[W] Bearish IR', price: smc.mtf.weekly.recentBearIr.price }] : []),
    ...(smc.mtf?.monthly?.recentBearIr ? [{ label: '[M] Bearish IR', price: smc.mtf.monthly.recentBearIr.price }] : []),
    ...(smc.swings || []).filter(s => s.type === 'BSL' && !s.swept).map(s => ({ label: 'BSL', price: s.price }))
  ].filter(c => Number.isFinite(c.price)).sort((a, b) => a.price - b.price);

  const candidatesBelow = [
    { label: 'pdLow', price: kl.pdLow?.price },
    { label: 'pwLow', price: kl.pwLow?.price },
    { label: 'pmLow', price: kl.pmLow?.price },
    ...(smc.recentBullIr ? [{ label: '日足Bullish IR', price: smc.recentBullIr.price }] : []),
    ...(smc.mtf?.weekly?.recentBullIr ? [{ label: '[W] Bullish IR', price: smc.mtf.weekly.recentBullIr.price }] : []),
    ...(smc.mtf?.monthly?.recentBullIr ? [{ label: '[M] Bullish IR', price: smc.mtf.monthly.recentBullIr.price }] : []),
    ...(smc.swings || []).filter(s => s.type === 'SSL' && !s.swept).map(s => ({ label: 'SSL', price: s.price }))
  ].filter(c => Number.isFinite(c.price)).sort((a, b) => b.price - a.price);

  if (direction === 'bearish') {
    const invalidPrice = smc.recentBearIr ? smc.recentBearIr.price : kl.pdHigh?.price;
    if (Number.isFinite(invalidPrice) && cur > invalidPrice) {
      const next = candidatesAbove.find(c => c.price > cur);
      const nextText = next
        ? `次の無効化ライン候補: ${next.label} ${fmtNum(next.price)}`
        : '次の無効化ライン候補: なし（上位水準なし）';
      return `${base}（突破済／現在値 ${fmtNum(cur)}。${nextText}）`;
    }
  } else {
    const invalidPrice = smc.recentBullIr ? smc.recentBullIr.price : kl.pmLow?.price;
    if (Number.isFinite(invalidPrice) && cur < invalidPrice) {
      const next = candidatesBelow.find(c => c.price < cur);
      const nextText = next
        ? `次の無効化ライン候補: ${next.label} ${fmtNum(next.price)}`
        : '次の無効化ライン候補: なし（下位水準なし）';
      return `${base}（突破済／現在値 ${fmtNum(cur)}。${nextText}）`;
    }
  }
  return base;
}

/** DOL名称末尾の括弧内価格を取り除く（価格の二重表示防止）。 */
export function stripDolNamePrice(name) {
  return String(name || '').replace(/\s*\([\d,]+(?:\.\d+)?\)\s*$/, '');
}

function getActiveChartBars() {
  const ctx = resolveChartTimeframeContext(lastSmc, state);
  return ctx.bars || [];
}

function syncViewportControls() {
  const activeBars = getActiveChartBars();
  const total = activeBars.length;
  const vp = computeViewport(total, state.viewStart, state.viewCount);
  state.viewStart = vp.start;
  state.viewCount = vp.count;

  const titleEl = document.getElementById('chartTitleLabel');
  if (titleEl) {
    titleEl.textContent = TIMEFRAME_TITLES[state.timeframe] || TIMEFRAME_TITLES.daily;
  }

  document.querySelectorAll('.tf-tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.timeframe === state.timeframe);
  });

  const panSlider = document.getElementById('chartPanSlider');
  if (panSlider) {
    panSlider.min = '0';
    panSlider.max = String(vp.maxStart);
    panSlider.value = String(vp.start);
    panSlider.disabled = vp.maxStart === 0;
  }

  const infoEl = document.getElementById('chartRangeInfo');
  if (infoEl && total > 0) {
    const firstBar = activeBars[vp.start];
    const lastBar = activeBars[vp.end - 1];
    const firstDate = (state.timeframe === 'monthly' ? firstBar?.period : firstBar?.date) || '';
    const lastDate = (state.timeframe === 'monthly' ? lastBar?.period : lastBar?.date) || '';
    const hasIncomplete = state.timeframe !== 'daily' && Boolean(lastSmc?.mtf?.[state.timeframe]?.hasIncomplete);
    const incompleteNote = hasIncomplete ? ' ※最新バーは進行中（HTF判定除外）' : '';
    infoEl.textContent = `表示: ${vp.count}本 / 全${total}本 (${firstDate} 〜 ${lastDate})${incompleteNote}`;
  } else if (infoEl) {
    infoEl.textContent = '表示: 0本 / 全0本';
  }

  const defaultCnt = getDefaultViewCountForTimeframe(state.timeframe);
  document.querySelectorAll('[data-view-preset]').forEach(btn => {
    const preset = btn.dataset.viewPreset;
    const isActive = preset === 'all'
      ? vp.count === total && total > defaultCnt
      : Number(preset) === vp.count || (preset === 'all' && vp.count === total);
    btn.classList.toggle('active', isActive);
  });
}

function updateChartReadout(smc) {
  const { timeframe, bars: activeBars, struct } = resolveChartTimeframeContext(smc, state);
  if (!activeBars || activeBars.length === 0) return;
  const idx = state.hoverIdx !== null && state.hoverIdx < activeBars.length
    ? state.hoverIdx
    : activeBars.length - 1;
  const hb = activeBars[idx];
  if (!hb) return;

  const setTxt = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };
  const dateLabel = timeframe === 'monthly'
    ? `${hb.period || hb.date.slice(0, 7)} (${hb.barCount}本)`
    : (timeframe === 'weekly'
      ? `${hb.date}週 (${hb.barCount}本)`
      : hb.date);
  setTxt('roDate', dateLabel);
  setTxt('roO', fmtNum(hb.o));
  setTxt('roH', fmtNum(hb.h));
  setTxt('roL', fmtNum(hb.l));
  setTxt('roC', fmtNum(hb.c));

  const tags = [];
  if (hb.provisional) tags.push('場中未確定');
  if (hb.incomplete) tags.push('進行中・HTF判定除外');
  if (hb.partial && hb.missingDates && hb.missingDates.length > 0) {
    tags.push(`欠落候補: ${hb.missingDates.join(', ')}`);
  }
  if (struct) {
    const matchSwing = (struct.swings || []).find(s => s.idx === idx);
    const matchFvg = (struct.fvgs || []).find(f => f.idx === idx);
    const matchIr = (struct.irs || []).find(r => r.idx === idx);
    if (matchSwing) tags.push(matchSwing.type);
    if (matchFvg) tags.push(matchFvg.type);
    if (matchIr) tags.push(matchIr.type);
  }
  setTxt('roTag', tags.length ? `[${tags.join(' / ')}]` : '');
}

function renderDataQualityBanner(smc) {
  const banner = document.getElementById('dataQualityBanner');
  if (!banner) return;
  const notice = formatDataQualityNotice(smc && smc.mtf ? smc.mtf.dataQuality : null);
  banner.classList.toggle('hidden', !notice.visible);
  if (notice.visible) {
    const sumEl = document.getElementById('dataQualitySummary');
    const detEl = document.getElementById('dataQualityDetail');
    if (sumEl) sumEl.textContent = notice.summary;
    if (detEl) detEl.textContent = notice.detail;
    banner.open = notice.severity === 'warning';
    banner.className = notice.severity === 'warning'
      ? 'mt-2 px-3 py-1.5 rounded-lg bg-amber-950/35 border border-amber-500/35 text-[11px] text-amber-200'
      : 'mt-2 px-3 py-1 rounded-lg bg-slate-900/50 border border-slate-800 text-[11px] text-slate-400';
    banner.title = notice.severity === 'warning'
      ? `祝日・休場日を除く連続5営業日以上の欠落を異常欠損として警告しています。${notice.detail}`
      : `祝日・年末年始休場日は警告から除外しています。クリックで詳細を表示。${notice.detail}`;
  }
}

export function renderChartOnly() {
  if (!lastSmc) return;
  syncViewportControls();
  updateChartReadout(lastSmc);
  if (state.activeTab === 'overview') {
    const canvas = document.getElementById('smcChartCanvas');
    chartMeta = drawChart(canvas, lastSmc, state);
  }
}

// ==================== UI RENDERERS ====================
export function renderAll(options = {}) {
  const evalPrice = state.isSimulating ? state.simPrice : undefined;
  const smc = analyzeSMC(state.data, evalPrice, {
    bodyOnly: state.bodyOnly,
    pdAnchor: state.pdAnchor,
    isSimulating: state.isSimulating
  });
  lastSmc = smc;
  if (options.resetViewport) {
    resetViewportForData(options.preferredCount);
  }

  const last = state.data[state.data.length - 1];
  const prev = state.data[state.data.length - 2] || last;
  const isLatestProvisional = Boolean(last && last.provisional);

  // Header price (通常時は最新バー価格を表示し、場中未確定ならバッジを付与)
  const displayPrice = state.isSimulating ? state.simPrice : last.c;
  const diff = displayPrice - prev.c;
  const diffPct = prev.c ? (diff / prev.c) * 100 : 0;
  const hdrPriceEl = document.getElementById('hdrPrice');
  if (hdrPriceEl) hdrPriceEl.textContent = fmtNum(displayPrice);
  const hdrDiff = document.getElementById('hdrDiff');
  if (hdrDiff) {
    hdrDiff.textContent = `${fmtSigned(diff)} (${fmtSigned(diffPct)}%)`;
    hdrDiff.className = `font-mono-num text-xs font-semibold ${diff >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
  }

  // OPEN-3: 場中未確定バッジ表示
  const provBadge = document.getElementById('provisionalBadge');
  if (provBadge) {
    provBadge.classList.toggle('hidden', !isLatestProvisional || state.isSimulating);
    if (isLatestProvisional) {
      provBadge.title = `当日バー(${last.date})は15:30 JST前の場中未確定データです。SMC構造検出は確定足(${smc.latestConfirmedDate}まで)のみで計算しています。`;
    }
  }
  const provNote = document.getElementById('provisionalAsOfNote');
  if (provNote) {
    provNote.classList.toggle('hidden', !isLatestProvisional || state.isSimulating);
    if (isLatestProvisional) {
      provNote.textContent = `場中未確定 (SMC判定: ${smc.latestConfirmedDate}確定足まで)`;
    }
  }

  // PART-5: 基準日時（固定文字列 12:35 JST を廃止）
  const asOfEl = document.getElementById('dataAsOfLabel');
  if (asOfEl) {
    asOfEl.textContent = formatDataAsOfLabel(state, smc);
  }

  if (!smc.activePd || !smc.dol) {
    renderChartOnly();
    return;
  }

  // KPI 1: Bias
  const biasLabel = document.getElementById('biasLabel');
  const biasBadge = document.getElementById('biasProgramBadge');
  const biasBar = document.getElementById('biasBarFill');
  if (biasLabel) biasLabel.textContent = smc.bias.label;
  const biasScoreNum = document.getElementById('biasScoreNum');
  if (biasScoreNum) biasScoreNum.textContent = `${fmtSigned(smc.bias.score, 0)} / 100`;
  if (biasBadge) biasBadge.textContent = smc.bias.program;

  if (biasLabel && biasBadge && biasBar) {
    if (smc.bias.score <= -16) {
      biasLabel.className = 'text-2xl font-extrabold tracking-tight text-rose-400';
      biasBadge.className = 'text-[11px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap shrink-0 bg-rose-500/15 text-rose-300 border border-rose-500/35';
      const w = Math.abs(smc.bias.score) / 2;
      biasBar.style.left = `${50 - w}%`;
      biasBar.style.width = `${w}%`;
      biasBar.className = 'absolute inset-y-0 bg-rose-500 transition-all duration-300 rounded-full';
    } else if (smc.bias.score >= 16) {
      biasLabel.className = 'text-2xl font-extrabold tracking-tight text-emerald-400';
      biasBadge.className = 'text-[11px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap shrink-0 bg-emerald-500/15 text-emerald-300 border border-emerald-500/35';
      const w = smc.bias.score / 2;
      biasBar.style.left = '50%';
      biasBar.style.width = `${w}%`;
      biasBar.className = 'absolute inset-y-0 bg-emerald-500 transition-all duration-300 rounded-full';
    } else {
      biasLabel.className = 'text-2xl font-extrabold tracking-tight text-amber-300';
      biasBadge.className = 'text-[11px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap shrink-0 bg-amber-500/15 text-amber-300 border border-amber-500/35';
      const w = Math.max(Math.abs(smc.bias.score) / 2, 2);
      biasBar.style.left = smc.bias.score < 0 ? `${50 - w}%` : '50%';
      biasBar.style.width = `${w}%`;
      biasBar.className = 'absolute inset-y-0 bg-amber-400 transition-all duration-300 rounded-full';
    }
  }

  // 統合ステータス（バイアスと一石三鳥が逆方向の場合のみ表示。判定は不変）
  const integratedEl = document.getElementById('integratedStatusBadge');
  if (integratedEl) {
    const integrated = formatIntegratedStatus(smc);
    integratedEl.classList.toggle('hidden', !integrated);
    if (integrated) {
      integratedEl.textContent = integrated.text;
      integratedEl.className = `mt-2.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold leading-snug ${integrated.cls}`;
    }
  }

  // KPI 2: Draw on Liquidity
  const pDol = smc.dol.primary;
  const sDol = smc.dol.secondary;
  const pDist = pDol.price - smc.curPrice;
  const pDistPct = (pDist / smc.curPrice) * 100;
  const sDistPct = ((sDol.price - smc.curPrice) / smc.curPrice) * 100;
  const dolPrimaryName = document.getElementById('dolPrimaryName');
  const dolPrimaryPrice = document.getElementById('dolPrimaryPrice');
  const dolDistEl = document.getElementById('dolPrimaryDist');
  const dolSecEl = document.getElementById('dolSecondaryNote');
  if (dolPrimaryName) dolPrimaryName.textContent = stripDolNamePrice(pDol.name);
  if (dolPrimaryPrice) dolPrimaryPrice.textContent = fmtNum(pDol.price);
  if (dolDistEl) {
    dolDistEl.textContent = `${fmtSigned(pDist)} (${fmtSigned(pDistPct)}%)`;
    dolDistEl.className = `font-mono-num text-xs ${pDist >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
  }
  if (dolSecEl) {
    dolSecEl.textContent = `対抗レベル: ${stripDolNamePrice(sDol.name)} ${fmtNum(sDol.price)} (${fmtSigned(sDistPct)}%)`;
    dolSecEl.title = dolSecEl.textContent;
  }

  // KPI 3: Premium / Discount
  const pd = smc.activePd;
  const pdPercentVal = document.getElementById('pdPercentVal');
  const pdEqDiff = document.getElementById('pdEqDiff');
  const pdBadge = document.getElementById('pdZoneBadge');
  const pdLegLabel = document.getElementById('pdLegLabel');
  const pdOteStatus = document.getElementById('pdOteStatus');
  if (pdPercentVal) pdPercentVal.textContent = `${fmtNum(pd.pct, 1)}%`;
  if (pdEqDiff) pdEqDiff.textContent = `Eq ${fmtNum(pd.eq)} 比 ${fmtSigned(smc.curPrice - pd.eq)}`;
  if (pdBadge) {
    pdBadge.textContent = pd.zone;
    pdBadge.className = pd.zone === 'Premium'
      ? 'text-[11px] font-semibold px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-300 border border-rose-500/35'
      : 'text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35';
  }
  if (pdLegLabel) pdLegLabel.textContent = `基準: ${pd.name}`;
  if (pdOteStatus) pdOteStatus.textContent = pd.oteState;

  // P/D Anchor Select labels (PART-1: 固定文字列を検出レンジから動的更新)
  const pdSelectEl = document.getElementById('pdAnchorSelect');
  if (pdSelectEl && smc.pdRanges) {
    const optLabels = {
      monthly: `P/D基準: ${smc.pdRanges.monthly.name} (${fmtNum(smc.pdRanges.monthly.high, 0)} / ${fmtNum(smc.pdRanges.monthly.low, 0)})`,
      swing: `P/D基準: ${smc.pdRanges.swing.name} (${fmtNum(smc.pdRanges.swing.low, 0)} → ${fmtNum(smc.pdRanges.swing.high, 0)})`,
      weekly: `P/D基準: ${smc.pdRanges.weekly.name} (${fmtNum(smc.pdRanges.weekly.high, 0)} / ${fmtNum(smc.pdRanges.weekly.low, 0)})`
    };
    Array.from(pdSelectEl.options).forEach(opt => {
      if (optLabels[opt.value]) opt.textContent = optLabels[opt.value];
    });
  }

  // KPI 4: IR & Sweep (PART-1/3: Bearish IR / Bullish IR および Bull/Bear FVG を対称表示)
  const bearIr = smc.recentBearIr;
  const bullIr = smc.recentBullIr;
  const latestIr = (bearIr && bullIr)
    ? (bullIr.idx >= bearIr.idx ? bullIr : bearIr)
    : (bearIr || bullIr || null);
  const irTitle = document.getElementById('irStatusTitle');
  const irSub = document.getElementById('irStatusSub');
  const findBarByDate = (dateStr) => state.data.find(b => b.date === dateStr) || null;
  if (latestIr && latestIr.type === 'Bearish IR') {
    const testBar = findBarByDate(latestIr.testDate);
    if (!latestIr.broken) {
      if (irTitle) {
        irTitle.textContent = `日足Bearish IR 有効 (${fmtNum(latestIr.price)})`;
        irTitle.className = 'text-sm font-bold text-amber-300';
      }
      if (irSub) {
        const testInfo = testBar
          ? `${latestIr.testDate}高値 ${fmtNum(testBar.h)} で検証後に反落。`
          : `${latestIr.testDate}にレジスタンス検証済。`;
        const sweepInfo = smc.keyLevels.pwLow.swept
          ? 'pwLowまでスイープ済。'
          : (smc.keyLevels.pdLow.swept ? 'pdLowスイープ済、pwLow接近中。' : '下値Liquidity到達待ち。');
        irSub.textContent = `${testInfo}${sweepInfo}`;
      }
    } else {
      if (irTitle) {
        irTitle.textContent = `Bearish IR 上抜け無効化 (${fmtNum(latestIr.price)})`;
        irTitle.className = 'text-sm font-bold text-emerald-300';
      }
      if (irSub) {
        irSub.textContent = `${latestIr.date}形成のBearish IRを突破。pdHigh/pwHigh方向へのBuy Program優位に変化。`;
      }
    }
  } else if (latestIr && latestIr.type === 'Bullish IR') {
    const testBar = findBarByDate(latestIr.testDate);
    if (!latestIr.broken) {
      if (irTitle) {
        irTitle.textContent = `日足Bullish IR 有効 (${fmtNum(latestIr.price)})`;
        irTitle.className = 'text-sm font-bold text-emerald-300';
      }
      if (irSub) {
        const testInfo = testBar
          ? `${latestIr.testDate}安値 ${fmtNum(testBar.l)} で検証後に反発。`
          : `${latestIr.testDate}にサポート検証済。`;
        const sweepInfo = smc.keyLevels.pwHigh.swept
          ? 'pwHighまでスイープ済。'
          : (smc.keyLevels.pdHigh.swept ? 'pdHighスイープ済、pwHigh接近中。' : '上値Liquidity到達待ち。');
        irSub.textContent = `${testInfo}${sweepInfo}`;
      }
    } else {
      if (irTitle) {
        irTitle.textContent = `Bullish IR 下抜け無効化 (${fmtNum(latestIr.price)})`;
        irTitle.className = 'text-sm font-bold text-rose-300';
      }
      if (irSub) {
        irSub.textContent = `${latestIr.date}形成のBullish IRを割れ。pdLow/pwLow方向へのSell Program優位に変化。`;
      }
    }
  } else {
    if (irTitle) {
      irTitle.textContent = '直近の日足IRは未検出';
      irTitle.className = 'text-sm font-bold text-slate-300';
    }
    if (irSub) {
      irSub.textContent = `最新確定足(${smc.latestConfirmedDate})時点で直近3本内の日足IRは形成されていません。`;
    }
  }
  const htfDom = document.getElementById('htfDominanceLabel');
  if (htfDom) {
    const mStruct = smc.mtf && smc.mtf.monthly;
    const wStruct = smc.mtf && smc.mtf.weekly;
    const activeMonthlyIr = mStruct
      ? [mStruct.recentBearIr, mStruct.recentBullIr].find(r => r && !r.broken && r.held)
      : null;
    const activeWeeklyIr = wStruct
      ? [wStruct.recentBearIr, wStruct.recentBullIr].find(r => r && !r.broken && r.held)
      : null;
    if (activeMonthlyIr) {
      htfDom.textContent = `[月足] ${activeMonthlyIr.type} ${fmtNum(activeMonthlyIr.price, 0)}`;
    } else if (activeWeeklyIr) {
      htfDom.textContent = `[週足] ${activeWeeklyIr.type} ${fmtNum(activeWeeklyIr.price, 0)}`;
    } else if (wStruct && (wStruct.activeUnfilledBullFvg || wStruct.activeUnfilledBearFvg)) {
      const wList = [wStruct.activeUnfilledBullFvg, wStruct.activeUnfilledBearFvg].filter(Boolean);
      const nearestW = wList.sort((a, b) => Math.abs(a.ce - smc.curPrice) - Math.abs(b.ce - smc.curPrice))[0];
      htfDom.textContent = `[週足] ${nearestW.type === 'Bullish FVG' ? 'Bull FVG' : 'Bear FVG'} ${fmtNum(nearestW.bottom, 0)}〜${fmtNum(nearestW.top, 0)}`;
    } else {
      const fvgList = [smc.activeUnfilledBullFvg, smc.activeUnfilledBearFvg].filter(Boolean);
      if (fvgList.length > 0) {
        const nearest = fvgList.sort((a, b) => Math.abs(a.ce - smc.curPrice) - Math.abs(b.ce - smc.curPrice))[0];
        const prefix = nearest.type === 'Bullish FVG' ? 'Bull FVG' : 'Bear FVG';
        htfDom.textContent = `${prefix} ${fmtNum(nearest.bottom, 0)}〜${fmtNum(nearest.top, 0)}`;
      } else {
        htfDom.textContent = '未埋め上位足FVG/IRなし';
      }
    }
  }

  // Data Quality Notice (欠落候補バナー)
  renderDataQualityBanner(smc);

  // Score Breakdown
  const breakdownEl = document.getElementById('scoreBreakdownList');
  if (breakdownEl) {
    breakdownEl.innerHTML = smc.bias.components.map(c => {
      const pct = Math.min(100, (Math.abs(c.score) / c.max) * 100);
      const color = c.score > 0 ? 'bg-emerald-500' : (c.score < 0 ? 'bg-rose-500' : 'bg-slate-500');
      const txtCol = c.score > 0 ? 'text-emerald-400' : (c.score < 0 ? 'text-rose-400' : 'text-slate-400');
      return `
        <div class="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/80">
          <div class="flex items-center justify-between text-xs mb-1">
            <span class="font-semibold text-slate-200">${c.name}</span>
            <span class="font-mono-num font-bold ${txtCol}">${fmtSigned(c.score, 0)} / ±${c.max}</span>
          </div>
          <div class="h-1.5 rounded-full bg-slate-800 overflow-hidden mb-1.5">
            <div class="h-full ${color} rounded-full transition-all duration-300" style="width:${pct}%"></div>
          </div>
          <p class="text-[11px] text-slate-400 leading-snug">${c.note}</p>
        </div>
      `;
    }).join('');
  }

  // Scenarios
  const setTxt = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };
  setTxt('bearishProbTag', smc.scenarios.bearish.tag);
  setTxt('bearishScenarioBody', smc.scenarios.bearish.body);
  setTxt('bearishInvalidation', formatInvalidationDisplay(smc, 'bearish'));
  setTxt('bullishProbTag', smc.scenarios.bullish.tag);
  setTxt('bullishScenarioBody', smc.scenarios.bullish.body);
  setTxt('bullishInvalidation', formatInvalidationDisplay(smc, 'bullish'));

  // Confluence Strict Checklist (DECISIONS.md Phase 3 厳密判定) & Backtest Cache
  const backtest = ensureBacktest(state.data);
  renderStrictConfluence(smc, backtest);

  // Simulator Readout & Dynamic What-If Presets (PART-1: ハードコード価格・ラベル撤去)
  const latestConfirmed = getLatestConfirmedBar(state.data);
  const liveBasePrice = latestConfirmed ? latestConfirmed.c : smc.curPrice;
  lastWhatIf = computeWhatIfPresets(smc, state.data, liveBasePrice);

  document.querySelectorAll('.sim-preset-btn').forEach(btn => {
    const key = btn.dataset.simPreset;
    if (lastWhatIf.presets[key]) {
      btn.textContent = lastWhatIf.presets[key].label;
    }
  });
  const simSlider = document.getElementById('simPriceSlider');
  if (simSlider) {
    simSlider.min = String(lastWhatIf.slider.min);
    simSlider.max = String(lastWhatIf.slider.max);
    if (!state.isSimulating) {
      simSlider.value = String(Math.round(liveBasePrice));
    }
  }
  const tickIds = ['simTickMin', 'simTickLow', 'simTickHigh', 'simTickMax'];
  tickIds.forEach((id, idx) => {
    const el = document.getElementById(id);
    if (el && lastWhatIf.slider.ticks[idx]) {
      el.textContent = lastWhatIf.slider.ticks[idx];
    }
  });

  setTxt('simPriceDisplay', fmtNum(smc.curPrice));
  const simTag = document.getElementById('simModeTag');
  if (simTag) {
    simTag.textContent = state.isSimulating ? 'SIM' : 'LIVE';
    simTag.className = state.isSimulating
      ? 'text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 font-semibold'
      : 'text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300';
  }
  setTxt(
    'simEventSummary',
    `想定価格 ${fmtNum(smc.curPrice)} 円時点：方向判定は「${smc.bias.label} (${fmtSigned(smc.bias.score, 0)})」、${pd.name}の ${fmtNum(pd.pct, 1)}% (${pd.zone}) に位置。最優先ターゲットは ${pDol.name} (${fmtNum(pDol.price)}) です。`
  );

  // Render Chart + Viewport Controls + Readout
  renderChartOnly();

  // Render Scanner Tab
  renderScanner(smc);

  // Render Backtest & Signal Log Tab
  renderBacktestView(backtest);

  // Render NG Entry Guard (Killzone Tab)
  renderNgGuard(smc);
}

function renderStrictConfluence(smc, backtest) {
  const strict = smc?.confluenceStrict;
  const badgeEl = document.getElementById('confluenceVerdictBadge');
  const latestEl = document.getElementById('confluenceLatestSignal');
  const confEl = document.getElementById('confluenceList');

  if (badgeEl && strict) {
    if (strict.primaryDirection === 'Bullish') {
      badgeEl.textContent = 'Bullish 成立 (3/3)';
      badgeEl.className = 'text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 whitespace-nowrap';
    } else if (strict.primaryDirection === 'Bearish') {
      badgeEl.textContent = 'Bearish 成立 (3/3)';
      badgeEl.className = 'text-[11px] font-semibold px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40 whitespace-nowrap';
    } else if (strict.primaryDirection === 'Both') {
      badgeEl.textContent = '両方向成立';
      badgeEl.className = 'text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 whitespace-nowrap';
    } else {
      badgeEl.textContent = `不成立 (${strict.date || '—'})`;
      badgeEl.className = 'text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 border border-slate-700 whitespace-nowrap';
    }
  }

  if (latestEl) {
    const latest = backtest?.latestSignal || null;
    if (latest) {
      const isBull = latest.direction === 'Bullish';
      const dirCls = isBull ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold';
      const out5 = latest.outcomes?.[5];
      const out1 = latest.outcomes?.[1];
      const perfText = out5
        ? `翌5日 ${fmtSigned(out5.returnPct, 2)}%`
        : (out1 ? `翌1日 ${fmtSigned(out1.returnPct, 2)}%` : '結果確定待ち');
      const perfCls = (out5 || out1)
        ? ((out5 || out1).returnPct > 0 ? 'text-emerald-400' : 'text-rose-400')
        : 'text-slate-400';
      latestEl.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-1.5">
          <div>
            <span class="text-slate-400">直近の成立シグナル:</span>
            <span class="font-mono-num text-slate-100 font-semibold ml-1">${latest.date}</span>
            <span class="${dirCls} ml-1">${latest.direction}</span>
            <span class="font-mono-num ${perfCls} ml-1">(${perfText})</span>
          </div>
          <button type="button" data-jump-tab="backtest" class="text-[10px] font-semibold px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/35 transition">
            全${backtest.signals.length}件ログ
          </button>
        </div>
      `;
    } else {
      latestEl.innerHTML = '<span class="text-slate-400">直近の成立シグナル: データ期間内に厳密成立日なし</span>';
    }
  }

  if (confEl && strict) {
    const renderDirCard = (dirObj, accent) => {
      const pList = [
        dirObj.principles.liquidity,
        dirObj.principles.fvgIr,
        dirObj.principles.pd
      ];
      const headerBorder = dirObj.ok
        ? (accent === 'rose' ? 'border-rose-500/50 bg-rose-950/20' : 'border-emerald-500/50 bg-emerald-950/20')
        : 'border-slate-800 bg-slate-900/55';
      const dirBadge = dirObj.ok
        ? (accent === 'rose' ? 'bg-rose-500/20 text-rose-200 border-rose-500/40' : 'bg-emerald-500/20 text-emerald-200 border-emerald-500/40')
        : 'bg-slate-800 text-slate-400 border-slate-700';
      const titleCol = accent === 'rose' ? 'text-rose-300' : 'text-emerald-300';
      const okIconCls = accent === 'rose' ? 'bg-rose-500/20 text-rose-300' : 'bg-emerald-500/20 text-emerald-300';

      return `
        <div class="rounded-lg p-2.5 border ${headerBorder} space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold ${titleCol}">${dirObj.direction} 厳密判定</span>
            <span class="font-mono-num text-[10px] font-semibold px-1.5 py-0.5 rounded border ${dirBadge}">
              ${dirObj.ok ? '成立' : '不成立'} (${dirObj.metCount}/3)
            </span>
          </div>
          <div class="space-y-1.5">
            ${pList.map(p => `
              <div class="flex items-start gap-2">
                <span class="mt-0.5 w-4 h-4 rounded-full flex items-center justify-center shrink-0 text-[10px] font-bold ${p.ok ? okIconCls : 'bg-slate-800 text-slate-500'}">
                  ${p.ok ? '✓' : '×'}
                </span>
                <div class="min-w-0">
                  <div class="text-[11px] font-semibold ${p.ok ? 'text-slate-100' : 'text-slate-400'}">${p.title}</div>
                  <div class="text-[10px] text-slate-400 leading-snug">${p.reason}</div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    };

    confEl.innerHTML =
      renderDirCard(strict.bearish, 'rose') +
      renderDirCard(strict.bullish, 'emerald');
  }
}

function fmtPctCell(val, signed = false) {
  if (!Number.isFinite(val)) return '—';
  return `${signed ? fmtSigned(val, 2) : fmtNum(val, 1)}%`;
}

function renderBacktestView(backtest) {
  if (!backtest) return;
  const logBodyEl = document.getElementById('btSignalTableBody');
  if (
    lastRenderedBacktest === backtest &&
    lastRenderedBtFilter === state.btFilter &&
    lastRenderedBtLogBody === logBodyEl
  ) {
    return;
  }
  lastRenderedBacktest = backtest;
  lastRenderedBtFilter = state.btFilter;
  lastRenderedBtLogBody = logBodyEl;
  const { meta, signals, summary, regimeSummary } = backtest;

  const metaEl = document.getElementById('btMetaSummary');
  if (metaEl) {
    metaEl.textContent = `確定足 ${meta.confirmedCount}本 (${meta.startDate || '—'} 〜 ${meta.endDate || '—'}) / 計算 ${fmtNum(meta.elapsedMs, 0)}ms`;
  }

  const kpiEl = document.getElementById('btKpiRow');
  if (kpiEl) {
    const bull5 = summary.bullish.horizons[5];
    const bear5 = summary.bearish.horizons[5];
    const allMae = summary.all.maxAdverse5d;
    kpiEl.innerHTML = `
      <div class="panel rounded-xl p-4">
        <div class="text-xs text-slate-400">総成立シグナル数（厳密3原則）</div>
        <div class="mt-1.5 flex items-baseline gap-2">
          <span class="font-mono-num text-2xl font-bold text-white">${summary.all.totalSignals}件</span>
          <span class="text-xs font-mono-num text-emerald-400">Bull ${summary.bullish.totalSignals}</span>
          <span class="text-xs font-mono-num text-rose-400">Bear ${summary.bearish.totalSignals}</span>
        </div>
        <div class="mt-2 text-[11px] text-slate-400">全確定足 ${meta.confirmedCount} 営業日から先読みなしで抽出</div>
      </div>
      <div class="panel rounded-xl p-4">
        <div class="text-xs text-emerald-300 font-medium">Bullish 翌5営業日パフォーマンス</div>
        <div class="mt-1.5 flex items-baseline gap-2">
          <span class="font-mono-num text-2xl font-bold text-emerald-400">${fmtPctCell(bull5?.hitRatePct)}</span>
          <span class="font-mono-num text-sm font-semibold ${(bull5?.avgReturnPct ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'}">${fmtPctCell(bull5?.avgReturnPct, true)}</span>
        </div>
        <div class="mt-2 text-[11px] text-slate-400 font-mono-num">一致 ${bull5?.hitCount ?? 0} / ${bull5?.evaluatedCount ?? 0}件 (平均逆行 ${fmtPctCell(summary.bullish.maxAdverse5d.avgPct)})</div>
      </div>
      <div class="panel rounded-xl p-4">
        <div class="text-xs text-rose-300 font-medium">Bearish 翌5営業日パフォーマンス</div>
        <div class="mt-1.5 flex items-baseline gap-2">
          <span class="font-mono-num text-2xl font-bold text-rose-400">${fmtPctCell(bear5?.hitRatePct)}</span>
          <span class="font-mono-num text-sm font-semibold ${(bear5?.avgReturnPct ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'}">${fmtPctCell(bear5?.avgReturnPct, true)}</span>
        </div>
        <div class="mt-2 text-[11px] text-slate-400 font-mono-num">一致 ${bear5?.hitCount ?? 0} / ${bear5?.evaluatedCount ?? 0}件 (平均逆行 ${fmtPctCell(summary.bearish.maxAdverse5d.avgPct)})</div>
      </div>
      <div class="panel rounded-xl p-4">
        <div class="text-xs text-slate-400">成立後5営業日 最大逆行幅 (MAE)</div>
        <div class="mt-1.5 flex items-baseline gap-2">
          <span class="font-mono-num text-2xl font-bold text-amber-300">${fmtPctCell(allMae.avgPct)}</span>
          <span class="text-xs text-slate-400">最大 <strong class="font-mono-num text-rose-300">${fmtPctCell(allMae.maxPct)}</strong></span>
        </div>
        <div class="mt-2 text-[11px] text-slate-400 font-mono-num">5営業日到達済 ${allMae.evaluatedCount}件の日中不利方向最大変動</div>
      </div>
    `;
  }

  const sumBody = document.getElementById('btSummaryTableBody');
  if (sumBody) {
    const groups = [
      { label: '全体 (All)', badgeCls: 'bg-sky-500/15 text-sky-300 border-sky-500/35', data: summary.all },
      { label: 'Bullish (買い)', badgeCls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35', data: summary.bullish },
      { label: 'Bearish (売り)', badgeCls: 'bg-rose-500/15 text-rose-300 border-rose-500/35', data: summary.bearish }
    ];
    const renderHorizonCell = (hStat) => {
      if (!hStat || hStat.evaluatedCount === 0) {
        return '<td class="py-2.5 px-3 font-mono-num text-right text-slate-500">—</td>';
      }
      const retCls = hStat.avgReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400';
      return `
        <td class="py-2.5 px-3 font-mono-num text-right">
          <span class="font-bold text-slate-100">${fmtNum(hStat.hitRatePct, 1)}%</span>
          <span class="mx-1 text-slate-600">/</span>
          <span class="${retCls}">${fmtSigned(hStat.avgReturnPct, 2)}%</span>
          <span class="text-[10px] text-slate-400 ml-1">(${hStat.hitCount}/${hStat.evaluatedCount})</span>
        </td>
      `;
    };
    sumBody.innerHTML = groups.map(g => {
      const mae = g.data.maxAdverse5d;
      const maeText = mae.evaluatedCount > 0
        ? `${fmtNum(mae.avgPct, 2)}% <span class="text-slate-500">/</span> <span class="text-rose-300">${fmtNum(mae.maxPct, 2)}%</span>`
        : '—';
      return `
        <tr class="hover:bg-slate-900/50 transition">
          <td class="py-2.5 px-3"><span class="text-[11px] font-semibold px-2 py-0.5 rounded border ${g.badgeCls}">${g.label}</span></td>
          <td class="py-2.5 px-3 font-mono-num text-right font-bold text-slate-100">${g.data.totalSignals}件</td>
          ${renderHorizonCell(g.data.horizons[1])}
          ${renderHorizonCell(g.data.horizons[3])}
          ${renderHorizonCell(g.data.horizons[5])}
          <td class="py-2.5 px-3 font-mono-num text-right text-amber-300">${maeText}</td>
        </tr>
      `;
    }).join('');
  }

  const regimeMetaEl = document.getElementById('btRegimeMeta');
  if (regimeMetaEl && regimeSummary) {
    const up = regimeSummary.uptrend;
    const dn = regimeSummary.downtrend;
    const un = regimeSummary.unclassified;
    regimeMetaEl.innerHTML = `
      <span class="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">上昇局面 ${up.totalDays}日 (${up.all.totalSignals}件)</span>
      <span class="px-2 py-0.5 rounded bg-rose-500/10 border border-rose-500/30 text-rose-300">下落局面 ${dn.totalDays}日 (${dn.all.totalSignals}件)</span>
      <span class="px-2 py-0.5 rounded bg-slate-800/80 border border-slate-700 text-slate-400">分類不能 ${un.totalDays}日 (${un.all.totalSignals}件)</span>
    `;
  }

  const regimeBody = document.getElementById('btRegimeTableBody');
  if (regimeBody && regimeSummary) {
    const regimeDefs = [
      { key: 'uptrend', title: '上昇局面', sub: '終値 ≧ 200日SMA', badgeCls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35', rowCls: '' },
      { key: 'downtrend', title: '下落局面', sub: '終値 ＜ 200日SMA', badgeCls: 'bg-rose-500/15 text-rose-300 border-rose-500/35', rowCls: '' },
      { key: 'unclassified', title: '分類不能', sub: '200本未満・分離集計', badgeCls: 'bg-slate-800 text-slate-300 border-slate-700', rowCls: 'bg-slate-900/30 text-slate-400' }
    ];
    const dirDefs = [
      { key: 'bullish', label: 'Bullish', badgeCls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35' },
      { key: 'bearish', label: 'Bearish', badgeCls: 'bg-rose-500/15 text-rose-300 border-rose-500/35' }
    ];

    const renderRegimeHorizonCell = (hStat) => {
      const base = hStat?.baseline;
      const baseText = base && base.evaluatedCount > 0
        ? `基準 ${fmtNum(base.hitRatePct, 1)}% / ${fmtSigned(base.avgReturnPct, 2)}% <span class="text-slate-500">(${base.hitCount}/${base.evaluatedCount})</span>`
        : '基準 —';

      if (!hStat || hStat.evaluatedCount === 0) {
        return `
          <td class="py-2.5 px-3 font-mono-num text-right align-top">
            <div class="text-slate-500">— <span class="text-[10px]">(0件)</span></div>
            <div class="text-[10px] text-slate-500 mt-0.5">${baseText}</div>
          </td>
        `;
      }

      const retCls = hStat.avgReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400';
      const exHitCls = Number.isFinite(hStat.excessHitRatePct)
        ? (hStat.excessHitRatePct >= 0 ? 'text-emerald-300' : 'text-rose-300')
        : 'text-slate-500';
      const exRetCls = Number.isFinite(hStat.excessAvgReturnPct)
        ? (hStat.excessAvgReturnPct >= 0 ? 'text-emerald-300' : 'text-rose-300')
        : 'text-slate-500';
      const excessText = (Number.isFinite(hStat.excessHitRatePct) && Number.isFinite(hStat.excessAvgReturnPct))
        ? `超過 <span class="${exHitCls}">${fmtSigned(hStat.excessHitRatePct, 1)}pt</span> / <span class="${exRetCls}">${fmtSigned(hStat.excessAvgReturnPct, 2)}%</span>`
        : '超過 —';

      return `
        <td class="py-2.5 px-3 font-mono-num text-right align-top">
          <div>
            <span class="font-bold text-slate-100">${fmtNum(hStat.hitRatePct, 1)}%</span>
            <span class="mx-1 text-slate-600">/</span>
            <span class="${retCls}">${fmtSigned(hStat.avgReturnPct, 2)}%</span>
            <span class="text-[10px] text-slate-400 ml-1">(${hStat.hitCount}/${hStat.evaluatedCount})</span>
          </div>
          <div class="text-[10px] text-slate-400 mt-0.5">${baseText}</div>
          <div class="text-[10px] text-slate-400">${excessText}</div>
        </td>
      `;
    };

    const rowsHtml = [];
    for (const rDef of regimeDefs) {
      const rData = regimeSummary[rDef.key];
      if (!rData) continue;
      dirDefs.forEach((dDef, idx) => {
        const dData = rData[dDef.key];
        const borderTop = idx === 0 && rDef.key === 'unclassified' ? 'border-t-2 border-slate-700/80' : '';
        rowsHtml.push(`
          <tr class="hover:bg-slate-900/50 transition ${rDef.rowCls} ${borderTop}">
            <td class="py-2.5 px-3 align-top whitespace-nowrap">
              ${idx === 0
                ? `<div class="flex items-center gap-1.5">
                     <span class="text-[11px] font-semibold px-2 py-0.5 rounded border ${rDef.badgeCls}">${rDef.title}</span>
                     <span class="font-mono-num text-[10px] text-slate-400">${rData.totalDays}日</span>
                   </div>
                   <div class="text-[10px] text-slate-500 mt-0.5">${rDef.sub}</div>`
                : `<span class="text-[10px] text-slate-600 pl-2">└ 同上</span>`
              }
            </td>
            <td class="py-2.5 px-3 align-top whitespace-nowrap">
              <span class="text-[10px] font-semibold px-2 py-0.5 rounded border ${dDef.badgeCls}">${dDef.label}</span>
            </td>
            <td class="py-2.5 px-3 font-mono-num text-right font-bold align-top whitespace-nowrap ${dData.totalSignals === 0 ? 'text-slate-500' : 'text-slate-100'}">${dData.totalSignals}件</td>
            ${renderRegimeHorizonCell(dData.horizons[1])}
            ${renderRegimeHorizonCell(dData.horizons[3])}
            ${renderRegimeHorizonCell(dData.horizons[5])}
          </tr>
        `);
      });
    }
    regimeBody.innerHTML = rowsHtml.join('');
  }

  const filtered = state.btFilter === 'all'
    ? signals
    : signals.filter(s => s.direction === state.btFilter);
  const countEl = document.getElementById('btLogCount');
  if (countEl) countEl.textContent = `${filtered.length}件`;

  const logBody = document.getElementById('btSignalTableBody');
  if (logBody) {
    if (filtered.length === 0) {
      logBody.innerHTML = '<tr><td colspan="11" class="py-6 text-center text-slate-400">該当する厳密成立シグナルはありません。</td></tr>';
      return;
    }
    const fmtOutcomeTd = (out) => {
      if (!out || !Number.isFinite(out.returnPct)) {
        return '<td class="py-2 px-3 font-mono-num text-right text-slate-500">—</td>';
      }
      const cls = out.returnPct > 0 ? 'text-emerald-400' : (out.returnPct < 0 ? 'text-rose-400' : 'text-slate-300');
      return `<td class="py-2 px-3 font-mono-num text-right font-semibold ${cls}" title="${out.targetDate} 終値 ${fmtNum(out.targetClose)}">${fmtSigned(out.returnPct, 2)}%</td>`;
    };
    const renderRegimeBadge = (s) => {
      const reg = s.regime || 'unclassified';
      if (reg === 'uptrend') {
        const tip = Number.isFinite(s.sma200)
          ? `上昇局面: 終値 ${fmtNum(s.close)} ≧ 200日SMA ${fmtNum(s.sma200)} (${fmtSigned(s.smaDiffPct, 2)}%)`
          : '上昇局面';
        return `<span class="text-[10px] font-semibold px-2 py-0.5 rounded border bg-emerald-500/10 text-emerald-300 border-emerald-500/30 whitespace-nowrap" title="${tip}">上昇</span>`;
      }
      if (reg === 'downtrend') {
        const tip = Number.isFinite(s.sma200)
          ? `下落局面: 終値 ${fmtNum(s.close)} ＜ 200日SMA ${fmtNum(s.sma200)} (${fmtSigned(s.smaDiffPct, 2)}%)`
          : '下落局面';
        return `<span class="text-[10px] font-semibold px-2 py-0.5 rounded border bg-rose-500/10 text-rose-300 border-rose-500/30 whitespace-nowrap" title="${tip}">下落</span>`;
      }
      return '<span class="text-[10px] font-semibold px-2 py-0.5 rounded border bg-slate-800/80 text-slate-400 border-slate-700 whitespace-nowrap" title="分類不能: 確定足が200本未満のため200日SMA算出対象外">分類不能</span>';
    };
    logBody.innerHTML = filtered.slice().reverse().map(s => {
      const isBull = s.direction === 'Bullish';
      const dirBadge = isBull
        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
        : 'bg-rose-500/15 text-rose-300 border-rose-500/35';
      const p1 = s.principles.liquidity;
      const p2 = s.principles.fvgIr;
      const p3 = s.principles.pd;
      const p1Text = `${p1.kind} ${fmtNum(p1.level, 0)} (${p1.sweepDate?.slice(5) || ''})`;
      const p2Text = p2.zone
        ? `${p2.kind}${Number.isFinite(p2.ageDays) ? `(鮮度${p2.ageDays}日)` : ''} ${fmtNum(p2.zone.bottom, 0)}〜${fmtNum(p2.zone.top, 0)} (${p2.touchDate?.slice(5) || ''})`
        : `${p2.kind} ${fmtNum(p2.level, 0)} (${p2.touchDate?.slice(5) || ''})`;
      const p3Text = `${p3.month} ${fmtNum(p3.pct, 1)}% (${p3.zone})`;
      const maeCell = Number.isFinite(s.maxAdverse5dPct)
        ? `<td class="py-2 px-3 font-mono-num text-right text-amber-300">${fmtNum(s.maxAdverse5dPct, 2)}%</td>`
        : '<td class="py-2 px-3 font-mono-num text-right text-slate-500">—</td>';
      return `
        <tr class="hover:bg-slate-900/50 transition">
          <td class="py-2 px-3 font-mono-num font-semibold text-slate-100 whitespace-nowrap">${s.date}</td>
          <td class="py-2 px-3"><span class="text-[10px] font-semibold px-2 py-0.5 rounded border ${dirBadge}">${s.direction}</span></td>
          <td class="py-2 px-3">${renderRegimeBadge(s)}</td>
          <td class="py-2 px-3 font-mono-num text-right text-slate-200">${fmtNum(s.close)}</td>
          <td class="py-2 px-3 text-slate-300" title="${p1.reason}">${p1Text}</td>
          <td class="py-2 px-3 text-slate-300" title="${p2.reason}">${p2Text}</td>
          <td class="py-2 px-3 font-mono-num text-slate-300 whitespace-nowrap" title="${p3.reason}">${p3Text}</td>
          ${fmtOutcomeTd(s.outcomes[1])}
          ${fmtOutcomeTd(s.outcomes[3])}
          ${fmtOutcomeTd(s.outcomes[5])}
          ${maeCell}
        </tr>
      `;
    }).join('');
  }
}

function renderScanner(smc) {
  const rows = [];
  // Key Levels
  Object.values(smc.keyLevels).forEach(k => {
    rows.push({
      cat: 'key', badge: 'KEY LIQ', badgeCls: 'bg-sky-500/15 text-sky-300 border-sky-500/35',
      name: k.label, date: k.date, levelText: fmtNum(k.price),
      dist: k.price - smc.curPrice,
      status: k.swept ? 'スイープ済' : '未消化（ターゲット候補）',
      note: k.swept ? '損切り吸収後の反転・利確反応に注意' : 'アルゴリズムが強く意識する特別Liquidity'
    });
  });
  // Higher Timeframe (月足・週足) Unfilled FVGs & Recent IRs
  const pushHtfRows = (struct, tfLabel, badgeBorderCls) => {
    if (!struct) return;
    (struct.unfilledFvgs || []).slice().reverse().forEach(f => {
      rows.push({
        cat: 'fvg',
        badge: `${tfLabel} ${f.type === 'Bullish FVG' ? 'BULL FVG' : 'BEAR FVG'}`,
        badgeCls: badgeBorderCls,
        name: `[${tfLabel}] ${f.type} (CE ${fmtNum(f.ce)})`,
        date: f.date,
        levelText: `${fmtNum(f.bottom)} 〜 ${fmtNum(f.top)}`,
        dist: f.ce - smc.curPrice,
        status: `${f.status} (${Math.round(f.fillPct)}%)`,
        note: `上位足(${tfLabel})の未解消不均衡。下位足より強い支配力`
      });
    });
    [struct.recentBearIr, struct.recentBullIr].filter(Boolean).forEach(r => {
      rows.push({
        cat: 'ir',
        badge: `${tfLabel} ${r.type}`,
        badgeCls: badgeBorderCls,
        name: `[${tfLabel}] ${r.type} (3本目検証: ${r.testDate})`,
        date: r.date,
        levelText: fmtNum(r.price),
        dist: r.price - smc.curPrice,
        status: r.broken ? '突破/無効化' : (r.held ? '精密反応・有効' : '検証待ち'),
        note: `上位足(${tfLabel})のImmediate Rebalance。上位足支配の最重要ライン`
      });
    });
  };
  if (smc.mtf) {
    pushHtfRows(smc.mtf.monthly, '月足', 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40');
    pushHtfRows(smc.mtf.weekly, '週足', 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40');
  }

  // Daily FVGs
  smc.fvgs.slice().reverse().forEach(f => {
    rows.push({
      cat: 'fvg', badge: f.type === 'Bullish FVG' ? 'BULL FVG' : 'BEAR FVG',
      badgeCls: f.type === 'Bullish FVG' ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35' : 'bg-rose-500/15 text-rose-300 border-rose-500/35',
      name: `${f.type} (CE ${fmtNum(f.ce)})`, date: f.date,
      levelText: `${fmtNum(f.bottom)} 〜 ${fmtNum(f.top)}`,
      dist: f.ce - smc.curPrice,
      status: `${f.status} (${Math.round(f.fillPct)}%)`,
      note: f.status === '全埋め' ? '均衡完了済' : '未解消の不均衡。上位足サポレジ/磁石として機能'
    });
  });
  // Immediate Rebalance
  smc.irs.slice(-5).reverse().forEach(r => {
    rows.push({
      cat: 'ir', badge: r.type,
      badgeCls: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
      name: `日足 ${r.type} (3本目検証: ${r.testDate})`, date: r.date,
      levelText: fmtNum(r.price),
      dist: r.price - smc.curPrice,
      status: r.broken ? '突破/無効化' : (r.held ? '精密反応・有効' : '形成中'),
      note: r.type === 'Bearish IR' ? '直前足安値が3本目のレジスタンスとして機能' : '直前足高値が3本目のサポートとして機能'
    });
  });
  // Swings
  smc.swings.slice().reverse().forEach(s => {
    rows.push({
      cat: 'liquidity', badge: s.type,
      badgeCls: s.type === 'BSL' ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35' : 'bg-pink-500/15 text-pink-300 border-pink-500/35',
      name: `${s.type === 'BSL' ? 'Swing High (買いストップ)' : 'Swing Low (売りストップ)'}`,
      date: s.date, levelText: fmtNum(s.price),
      dist: s.price - smc.curPrice,
      status: s.swept ? (s.isShallow ? 'Shallow Run (浅い)' : 'スイープ済') : '未消化',
      note: s.isShallow ? '水準超過幅0.25%未満の浅いスイープ（再アタック優位性は日経日足では未確認）' : (s.swept ? '流動性回収済' : '未回収の流動性プール')
    });
  });

  const filtered = state.scanFilter === 'all' ? rows : rows.filter(r => r.cat === state.scanFilter);
  const tbody = document.getElementById('scannerTableBody');
  if (tbody) {
    tbody.innerHTML = filtered.map(r => {
      const distPct = (r.dist / smc.curPrice) * 100;
      const distCls = r.dist >= 0 ? 'text-emerald-400' : 'text-rose-400';
      return `
        <tr class="hover:bg-slate-900/50 transition">
          <td class="py-2.5 px-3"><span class="text-[10px] font-semibold px-2 py-0.5 rounded border ${r.badgeCls}">${r.badge}</span></td>
          <td class="py-2.5 px-3 font-medium text-slate-200">${r.name}</td>
          <td class="py-2.5 px-3 font-mono-num text-slate-400">${r.date}</td>
          <td class="py-2.5 px-3 font-mono-num text-right text-slate-100">${r.levelText}</td>
          <td class="py-2.5 px-3 font-mono-num text-right ${distCls}">${fmtSigned(r.dist, 0)} (${fmtSigned(distPct)}%)</td>
          <td class="py-2.5 px-3 text-slate-300">${r.status}</td>
          <td class="py-2.5 px-3 text-slate-400">${r.note}</td>
        </tr>
      `;
    }).join('');
  }

  // EQH/EQL Box
  const eqBox = document.getElementById('eqDetectorBox');
  if (eqBox) {
    if (smc.eqPools.length === 0) {
      eqBox.innerHTML = '<div class="text-slate-400">現在データ範囲内で0.25%以内のEqual High/Lowは検出されていません。</div>';
    } else {
      eqBox.innerHTML = smc.eqPools.slice(-10).reverse().map(eq => `
        <div class="p-2.5 rounded-lg bg-slate-900/70 border border-rose-500/30 flex items-center justify-between gap-2">
          <div>
            <div class="font-bold text-rose-300">${eq.type} 検出 (${eq.dates})</div>
            <div class="text-[11px] text-slate-400 mt-0.5">2点差わずか ${fmtNum(eq.diff)} 円。単一Liquidityより強い磁石として機能。</div>
          </div>
          <div class="font-mono-num font-bold text-slate-100 shrink-0">${fmtNum(eq.price)}</div>
        </div>
      `).join('');
    }
  }

  // Multi-range PD Box
  const pdBox = document.getElementById('multiRangePdBox');
  if (pdBox) {
    pdBox.innerHTML = Object.values(smc.pdRanges).map(p => `
      <div class="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800 space-y-1">
        <div class="flex items-center justify-between">
          <span class="font-semibold text-slate-200">${p.name}</span>
          <span class="font-mono-num font-bold ${p.zone === 'Premium' ? 'text-rose-400' : 'text-emerald-400'}">${fmtNum(p.pct, 1)}% (${p.zone})</span>
        </div>
        <div class="grid grid-cols-3 gap-2 text-[11px] font-mono-num text-slate-400">
          <span>Eq: <strong class="text-slate-200">${fmtNum(p.eq, 0)}</strong></span>
          <span>売OTE: <strong class="text-rose-300">${fmtNum(p.bearOteLow, 0)}〜${fmtNum(p.bearOteHigh, 0)}</strong></span>
          <span>買OTE: <strong class="text-emerald-300">${fmtNum(p.bullOteLow, 0)}〜${fmtNum(p.bullOteHigh, 0)}</strong></span>
        </div>
      </div>
    `).join('');
  }
}

function renderNgGuard(smc) {
  const verdictEl = document.getElementById('ngGuardVerdict');
  if (!verdictEl) return;
  const pd = smc.activePd;
  const warnings = [];
  if (state.planDirection === 'long') {
    if (pd.zone === 'Premium') warnings.push(`【NG警告】現在地は ${pd.name} の Premium(${fmtNum(pd.pct, 1)}%) です。Premiumでの追っかけロングはアルゴリズムの売り養分になりやすい高リスク行動です。`);
    if (smc.bias.score <= -20) warnings.push(`【逆行注意】アルゴリズム方向想定が Bearish(${fmtSigned(smc.bias.score, 0)}) です。pwLow(${fmtNum(smc.keyLevels.pwLow.price)})スイープや下位足MSシフト確認前の飛び乗りロングは危険です。`);
    if (smc.recentBearIr && !smc.recentBearIr.broken && smc.curPrice < smc.recentBearIr.price) {
      warnings.push(`【上位足IR】日足Bearish IR(${fmtNum(smc.recentBearIr.price)})が頭上に控えています。`);
    }
    if (smc.activeUnfilledBearFvg && smc.curPrice >= smc.activeUnfilledBearFvg.ce && smc.curPrice <= smc.activeUnfilledBearFvg.top) {
      warnings.push(`【上位足FVGレジスタンス】日足Bearish FVGの50%(CE ${fmtNum(smc.activeUnfilledBearFvg.ce)})以上まで到達しています（CE到達自体の反落優位性は日経日足では未確認）。`);
    }
  } else {
    if (pd.zone === 'Discount') warnings.push(`【NG警告】現在地は ${pd.name} の Discount(${fmtNum(pd.pct, 1)}%) です。Discountでの追っかけショートは遅すぎる典型的なNGエントリーです。`);
    if (smc.bias.score >= 20) warnings.push(`【逆行注意】アルゴリズム方向想定が Bullish(${fmtSigned(smc.bias.score, 0)}) です。pwHigh(${fmtNum(smc.keyLevels.pwHigh.price)})スイープや下位足MSシフト確認前の逆張りショートは危険です。`);
    if (smc.recentBullIr && !smc.recentBullIr.broken && smc.curPrice > smc.recentBullIr.price) {
      warnings.push(`【上位足IR】日足Bullish IR(${fmtNum(smc.recentBullIr.price)})が直下のサポートとして控えています。`);
    }
    if (smc.activeUnfilledBullFvg && smc.curPrice <= smc.activeUnfilledBullFvg.ce && smc.curPrice >= smc.activeUnfilledBullFvg.bottom) {
      warnings.push(`【上位足FVGサポート】日足Bullish FVGの50%(CE ${fmtNum(smc.activeUnfilledBullFvg.ce)})以下まで到達しています（CE到達自体の反転優位性は日経日足では未確認）。`);
    }
  }

  if (warnings.length > 0) {
    verdictEl.className = 'rounded-lg p-3 border border-rose-500/45 bg-rose-950/30 text-rose-200 text-xs space-y-1.5 leading-relaxed';
    verdictEl.innerHTML = warnings.map(w => `<div>• ${w}</div>`).join('');
  } else {
    verdictEl.className = 'rounded-lg p-3 border border-emerald-500/45 bg-emerald-950/30 text-emerald-200 text-xs leading-relaxed';
    verdictEl.textContent = `✓ 現在地は ${state.planDirection === 'long' ? 'ロング' : 'ショート'} 検討における致命的なNG条件（P/D逆行・主要IR衝突）には該当していません。Killzone内の下位足FVG/MSシフトを待ってください。`;
  }
}

function renderChecklist() {
  const container = document.getElementById('disciplineChecklist');
  if (!container) return;
  let checkedCount = 0;
  container.innerHTML = CHECKLIST_ITEMS.map(item => {
    const checked = Boolean(state.checklist[item.id]);
    if (checked) checkedCount++;
    return `
      <label class="flex items-start gap-2.5 p-2 rounded-lg bg-slate-900/70 border border-slate-800 hover:border-slate-700 cursor-pointer transition">
        <input type="checkbox" data-chk="${item.id}" ${checked ? 'checked' : ''} class="mt-0.5 rounded border-slate-600 bg-slate-950 text-sky-500 focus:ring-0" />
        <span class="text-xs ${checked ? 'text-slate-400 line-through' : 'text-slate-200'}">${item.text}</span>
      </label>
    `;
  }).join('');
  const progress = document.getElementById('checklistProgress');
  if (progress) progress.textContent = `${checkedCount} / ${CHECKLIST_ITEMS.length}`;
}

function resetViewportForData(preferredCount) {
  const activeBars = getActiveChartBars();
  const count = preferredCount || getDefaultViewCountForTimeframe(state.timeframe);
  const next = resetViewportToLatest(activeBars.length, count);
  state.viewStart = next.viewStart;
  state.viewCount = next.viewCount;
  state.hoverIdx = null;
}

// ==================== EVENT WIRING ====================
function setupEvents() {
  // Tab switching
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
    });
  });

  // Dashboard -> Backtest Tab shortcut (delegated)
  const latestSignalBox = document.getElementById('confluenceLatestSignal');
  if (latestSignalBox) {
    latestSignalBox.addEventListener('click', (e) => {
      const jumpBtn = e.target.closest('[data-jump-tab]');
      if (jumpBtn) {
        switchTab(jumpBtn.dataset.jumpTab);
      }
    });
  }

  // Backtest Log Direction Filters
  document.querySelectorAll('.bt-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.btFilter = btn.dataset.btFilter;
      document.querySelectorAll('.bt-filter-btn').forEach(b => b.classList.toggle('active', b.dataset.btFilter === state.btFilter));
      if (lastBacktest) renderBacktestView(lastBacktest);
    });
  });

  // P/D Anchor Select
  const pdSelect = document.getElementById('pdAnchorSelect');
  if (pdSelect) {
    pdSelect.addEventListener('change', (e) => {
      state.pdAnchor = e.target.value;
      renderAll();
    });
  }

  // Timeframe Tabs (月足 / 週足 / 日足)
  document.querySelectorAll('.tf-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tf = btn.dataset.timeframe;
      if (!tf || tf === state.timeframe) return;
      state.timeframe = tf;
      resetViewportForData(getDefaultViewCountForTimeframe(tf));
      renderChartOnly();
    });
  });

  // Layer Toggles
  document.querySelectorAll('[data-layer]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.layer;
      state.layers[key] = !state.layers[key];
      btn.classList.toggle('active', state.layers[key]);
      renderChartOnly();
    });
  });

  // Body-only Institutional Liquidity Toggle
  const btnBodyOnly = document.getElementById('btnBodyOnly');
  if (btnBodyOnly) {
    btnBodyOnly.addEventListener('click', (e) => {
      state.bodyOnly = !state.bodyOnly;
      e.currentTarget.classList.toggle('active', state.bodyOnly);
      showToast(state.bodyOnly ? 'ヒゲ非表示（Institutional Liquidity）モード ON' : '通常ローソク足表示に戻しました');
      renderAll();
    });
  }

  // Chart Viewport Controls (表示本数・ズーム・スクロール分離 / PART-4 / 時間足対応)
  document.querySelectorAll('[data-view-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.viewPreset;
      const total = getActiveChartBars().length;
      const count = preset === 'all' ? total : Number(preset);
      resetViewportForData(count);
      renderChartOnly();
    });
  });

  const btnZoomIn = document.getElementById('btnZoomIn');
  if (btnZoomIn) {
    btnZoomIn.addEventListener('click', () => {
      const total = getActiveChartBars().length;
      const next = zoomViewport(total, state.viewStart, state.viewCount, 0.75, 1);
      state.viewStart = next.viewStart;
      state.viewCount = next.viewCount;
      renderChartOnly();
    });
  }
  const btnZoomOut = document.getElementById('btnZoomOut');
  if (btnZoomOut) {
    btnZoomOut.addEventListener('click', () => {
      const total = getActiveChartBars().length;
      const next = zoomViewport(total, state.viewStart, state.viewCount, 1.35, 1);
      state.viewStart = next.viewStart;
      state.viewCount = next.viewCount;
      renderChartOnly();
    });
  }
  const btnPanLatest = document.getElementById('btnPanLatest');
  if (btnPanLatest) {
    btnPanLatest.addEventListener('click', () => {
      const total = getActiveChartBars().length;
      const next = resetViewportToLatest(total, state.viewCount);
      state.viewStart = next.viewStart;
      state.viewCount = next.viewCount;
      renderChartOnly();
    });
  }
  const panSlider = document.getElementById('chartPanSlider');
  if (panSlider) {
    panSlider.addEventListener('input', (e) => {
      state.viewStart = Number(e.target.value);
      renderChartOnly();
    });
  }

  // What-If Slider
  const slider = document.getElementById('simPriceSlider');
  if (slider) {
    slider.addEventListener('input', (e) => {
      state.simPrice = Number(e.target.value);
      state.isSimulating = true;
      renderAll();
    });
  }

  // What-If Presets (PART-1: computeWhatIfPresets の動的算出値を使用)
  document.querySelectorAll('.sim-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.simPreset;
      const liveBar = getLatestConfirmedBar(state.data);
      const livePrice = liveBar ? liveBar.c : state.data[state.data.length - 1].c;
      const whatIf = lastWhatIf || (lastSmc ? computeWhatIfPresets(lastSmc, state.data, livePrice) : null);
      if (p === 'live') {
        state.isSimulating = false;
        state.simPrice = livePrice;
      } else if (whatIf && whatIf.presets[p]) {
        state.isSimulating = true;
        state.simPrice = whatIf.presets[p].price;
      }
      if (slider) slider.value = String(Math.round(state.simPrice));
      renderAll();
    });
  });

  // Canvas Mouse Hover Crosshair, Wheel Zoom, and Drag Pan
  const canvas = document.getElementById('smcChartCanvas');
  if (canvas) {
    canvas.addEventListener('mousedown', (e) => {
      const total = getActiveChartBars().length;
      if (!chartMeta || total <= state.viewCount) return;
      isDraggingChart = true;
      dragStartX = e.clientX;
      dragStartViewStart = state.viewStart;
    });

    window.addEventListener('mouseup', () => {
      isDraggingChart = false;
    });

    canvas.addEventListener('mousemove', (e) => {
      if (!chartMeta) return;
      if (isDraggingChart) {
        const dx = e.clientX - dragStartX;
        const deltaBars = -Math.round(dx / Math.max(chartMeta.stepX, 2));
        const next = panViewport(getActiveChartBars().length, dragStartViewStart, state.viewCount, deltaBars);
        if (next.viewStart !== state.viewStart) {
          state.viewStart = next.viewStart;
          renderChartOnly();
        }
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const localIdx = Math.floor((mx - chartMeta.pad.left) / chartMeta.stepX);
      if (localIdx >= 0 && localIdx < chartMeta.n) {
        const origIdx = chartMeta.start + localIdx;
        if (origIdx !== state.hoverIdx) {
          state.hoverIdx = origIdx;
          renderChartOnly();
        }
      }
    });

    canvas.addEventListener('mouseleave', () => {
      isDraggingChart = false;
      if (state.hoverIdx !== null) {
        state.hoverIdx = null;
        renderChartOnly();
      }
    });

    canvas.addEventListener('wheel', (e) => {
      if (!chartMeta) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const ratio = (mx - chartMeta.pad.left) / Math.max(chartMeta.plotW, 1);
      const factor = e.deltaY < 0 ? 0.82 : 1.22;
      const next = zoomViewport(getActiveChartBars().length, state.viewStart, state.viewCount, factor, ratio);
      state.viewStart = next.viewStart;
      state.viewCount = next.viewCount;
      renderChartOnly();
    }, { passive: false });
  }

  // Scanner Filters
  document.querySelectorAll('.scan-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.scanFilter = btn.dataset.scanFilter;
      document.querySelectorAll('.scan-filter-btn').forEach(b => b.classList.toggle('active', b.dataset.scanFilter === state.scanFilter));
      if (lastSmc) renderScanner(lastSmc);
    });
  });

  // Plan Direction (NG Guard)
  const btnPlanLong = document.getElementById('btnPlanLong');
  const btnPlanShort = document.getElementById('btnPlanShort');
  if (btnPlanLong && btnPlanShort) {
    btnPlanLong.addEventListener('click', () => {
      state.planDirection = 'long';
      btnPlanLong.className = 'px-3 py-2 rounded-lg border border-emerald-500/50 bg-emerald-500/15 text-emerald-300 text-xs font-bold transition';
      btnPlanShort.className = 'px-3 py-2 rounded-lg border border-slate-700 bg-slate-900 text-slate-400 text-xs font-bold transition';
      if (lastSmc) renderNgGuard(lastSmc);
    });
    btnPlanShort.addEventListener('click', () => {
      state.planDirection = 'short';
      btnPlanShort.className = 'px-3 py-2 rounded-lg border border-rose-500/50 bg-rose-500/15 text-rose-300 text-xs font-bold transition';
      btnPlanLong.className = 'px-3 py-2 rounded-lg border border-slate-700 bg-slate-900 text-slate-400 text-xs font-bold transition';
      if (lastSmc) renderNgGuard(lastSmc);
    });
  }

  // Discipline Checklist Delegation
  const checklistEl = document.getElementById('disciplineChecklist');
  if (checklistEl) {
    checklistEl.addEventListener('change', (e) => {
      if (e.target.dataset.chk) {
        state.checklist[e.target.dataset.chk] = e.target.checked;
        try { localStorage.setItem('nk225_smc_chk', JSON.stringify(state.checklist)); } catch (_) {}
        renderChecklist();
      }
    });
  }

  // Add Single Bar
  const btnAddBar = document.getElementById('btnAddBar');
  if (btnAddBar) {
    btnAddBar.addEventListener('click', () => {
      const date = document.getElementById('inDate').value.trim();
      const o = parseFloat(document.getElementById('inOpen').value);
      const h = parseFloat(document.getElementById('inHigh').value);
      const l = parseFloat(document.getElementById('inLow').value);
      const c = parseFloat(document.getElementById('inClose').value);
      if (!date || !Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) {
        showToast('日付と始値・高値・安値・終値をすべて正しく入力してください', 'error');
        return;
      }
      if (h < Math.max(o, c) || l > Math.min(o, c)) {
        showToast('高値/安値の整合性が取れていません', 'error');
        return;
      }
      state.data.push({ date, o, h, l, c });
      state.isSimulating = false;
      state.simPrice = c;
      state.lastSyncText = `${date} (手動追加)`;
      if (slider) slider.value = String(Math.round(c));
      showToast(`${date} のローソク足を追加しSMCを再計算しました`);
      renderAll({ resetViewport: true, preferredCount: state.viewCount });
    });
  }

  // Bulk CSV/JSON Import
  const btnImportBulk = document.getElementById('btnImportBulk');
  if (btnImportBulk) {
    btnImportBulk.addEventListener('click', () => {
      const raw = document.getElementById('bulkDataInput').value.trim();
      if (!raw) {
        showToast('CSVまたはJSONデータを入力してください', 'error');
        return;
      }
      try {
        let parsed = [];
        if (raw.startsWith('[')) {
          const arr = JSON.parse(raw);
          parsed = arr.map(x => {
            const bar = {
              date: String(x.date || x.Date),
              o: Number(x.o ?? x.open ?? x.Open),
              h: Number(x.h ?? x.high ?? x.High),
              l: Number(x.l ?? x.low ?? x.Low),
              c: Number(x.c ?? x.close ?? x.Close)
            };
            if (x.provisional === true) bar.provisional = true;
            return bar;
          });
        } else {
          const lines = raw.split(/\r?\n/).filter(line => line.trim());
          for (const line of lines) {
            const parts = line.split(/[,\t]/).map(s => s.trim());
            if (parts.length >= 5 && !isNaN(Number(parts[1]))) {
              parsed.push({
                date: parts[0],
                o: Number(parts[1]),
                h: Number(parts[2]),
                l: Number(parts[3]),
                c: Number(parts[4])
              });
            }
          }
        }
        parsed = parsed.filter(d => d.date && Number.isFinite(d.o) && Number.isFinite(d.h) && Number.isFinite(d.l) && Number.isFinite(d.c));
        if (parsed.length < 5) {
          showToast('SMC構造の検出には最低5営業日以上の有効なOHLCデータが必要です', 'error');
          return;
        }
        state.data = parsed;
        state.isSimulating = false;
        const latestConfirmed = getLatestConfirmedBar(parsed);
        state.simPrice = latestConfirmed.c;
        state.lastSyncText = `${parsed[parsed.length - 1].date} (手動取込)`;
        if (slider) slider.value = String(Math.round(state.simPrice));
        showToast(`${parsed.length}日分のデータを読み込み、SMCを再計算しました`);
        renderAll({ resetViewport: true });
      } catch (err) {
        showToast('データの解析に失敗しました。形式を確認してください', 'error');
      }
    });
  }

  // Reset to Initial Verified Data
  const btnResetData = document.getElementById('btnResetData');
  if (btnResetData) {
    btnResetData.addEventListener('click', () => {
      state.data = INITIAL_NIKKEI_DATA.map(d => ({ ...d }));
      state.isSimulating = false;
      state.simPrice = state.data[state.data.length - 1].c;
      state.lastSyncText = '';
      if (slider) {
        slider.value = String(Math.round(state.simPrice));
      }
      showToast('初期実データ（2026/11/02〜12/07）へ復元しました');
      renderAll({ resetViewport: true });
    });
  }

  // Export JSON to Clipboard
  const btnExportJson = document.getElementById('btnExportJson');
  if (btnExportJson) {
    btnExportJson.addEventListener('click', () => {
      const text = JSON.stringify(state.data, null, 2);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => showToast('JSONデータをクリップボードにコピーしました')).catch(() => fallbackCopy(text));
      } else {
        fallbackCopy(text);
      }
    });
  }

  window.addEventListener('resize', () => {
    if (state.activeTab === 'overview') renderChartOnly();
  });
}

function setupSyncEvents() {
  const inUrl = document.getElementById('inFeedUrl');
  const chkAuto = document.getElementById('chkAutoFetch');
  if (inUrl) inUrl.value = state.feedUrl;
  if (chkAuto) chkAuto.checked = state.autoFetch;

  const onDataLoaded = () => {
    renderAll({ resetViewport: true });
  };

  const btnSaveAndFetch = document.getElementById('btnSaveAndFetch');
  if (btnSaveAndFetch) {
    btnSaveAndFetch.addEventListener('click', () => {
      state.feedUrl = (document.getElementById('inFeedUrl').value || '').trim();
      state.autoFetch = document.getElementById('chkAutoFetch').checked;
      try {
        localStorage.setItem('nk225_smc_feed_url', state.feedUrl);
        localStorage.setItem('nk225_smc_auto_fetch', state.autoFetch ? '1' : '0');
      } catch (_) {}
      fetchRemoteFeed(state, { onDataLoaded }, false);
    });
  }

  if (chkAuto) {
    chkAuto.addEventListener('change', (e) => {
      state.autoFetch = e.target.checked;
      try {
        localStorage.setItem('nk225_smc_auto_fetch', state.autoFetch ? '1' : '0');
      } catch (_) {}
      showToast(state.autoFetch ? '起動時の自動データ取得をONにしました' : '起動時の自動データ取得をOFFにしました');
    });
  }

  const btnHeaderSync = document.getElementById('btnHeaderSync');
  if (btnHeaderSync) {
    btnHeaderSync.addEventListener('click', () => {
      fetchRemoteFeed(state, { onDataLoaded }, false);
    });
  }
}

// ==================== INIT ====================
export function initApp() {
  restoreSettingsFromStorage(state, typeof localStorage !== 'undefined' ? localStorage : null);

  if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
  setupEvents();
  setupSyncEvents();
  renderChecklist();
  updateClocksAndKillzones(state);
  setInterval(() => updateClocksAndKillzones(state), 1000);
  renderAll();
  if (state.autoFetch && state.feedUrl) {
    fetchRemoteFeed(state, {
      onDataLoaded: () => {
        renderAll({ resetViewport: true });
      }
    }, true);
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', initApp);
}
