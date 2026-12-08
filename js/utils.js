// ==================== VERIFIED REAL NIKKEI 225 DAILY OHLC DATA ====================
// Sources: Yahoo Finance Japan (998407.O), Google Finance (NI225), Kabutan Daily Close Reports (2026-11-02 to 2026-12-07)
export const INITIAL_NIKKEI_DATA = [
  { date: '2026-11-02', o: 62972.02, h: 63615.32, l: 62712.91, c: 63081.86 },
  { date: '2026-11-04', o: 62973.16, h: 63105.47, l: 60030.10, c: 62188.63 },
  { date: '2026-11-05', o: 62384.73, h: 62653.98, l: 60786.19, c: 61077.90 },
  { date: '2026-11-06', o: 60374.35, h: 60374.35, l: 56745.81, c: 57434.77 },
  { date: '2026-11-09', o: 57960.70, h: 59440.18, l: 57775.16, c: 58775.50 },
  { date: '2026-11-10', o: 59372.28, h: 60743.97, l: 59268.43, c: 60459.58 },
  { date: '2026-11-11', o: 60525.30, h: 61390.79, l: 60318.08, c: 61248.59 },
  { date: '2026-11-12', o: 61475.11, h: 61788.44, l: 60643.79, c: 60819.36 },
  { date: '2026-11-13', o: 61223.41, h: 61902.50, l: 61082.23, c: 61142.35 },
  { date: '2026-11-16', o: 61348.21, h: 61389.35, l: 59630.51, c: 59662.02 },
  { date: '2026-11-17', o: 59295.80, h: 59369.14, l: 58691.11, c: 58860.43 },
  { date: '2026-11-18', o: 59007.40, h: 59630.95, l: 58279.26, c: 59024.28 },
  { date: '2026-11-19', o: 59025.19, h: 59660.61, l: 58750.53, c: 59444.21 },
  { date: '2026-11-20', o: 58551.56, h: 58707.48, l: 56436.65, c: 56436.65 },
  { date: '2026-11-24', o: 57009.99, h: 59262.57, l: 57009.99, c: 58644.63 },
  { date: '2026-11-25', o: 58383.49, h: 58472.56, l: 56502.97, c: 57011.62 },
  { date: '2026-11-26', o: 57429.54, h: 58251.93, l: 57288.10, c: 57499.16 },
  { date: '2026-11-27', o: 57669.79, h: 58738.02, l: 57447.16, c: 58711.11 },
  { date: '2026-11-30', o: 59289.52, h: 60089.26, l: 59279.14, c: 60070.75 },
  { date: '2026-12-01', o: 60045.94, h: 60537.00, l: 59631.89, c: 60355.85 },
  { date: '2026-12-02', o: 60683.65, h: 61764.47, l: 60557.96, c: 60632.73 },
  { date: '2026-12-03', o: 60832.90, h: 61773.01, l: 60704.12, c: 61609.90 },
  { date: '2026-12-04', o: 61662.66, h: 62157.84, l: 59748.54, c: 59944.73 },
  { date: '2026-12-07', o: 60407.23, h: 60737.57, l: 59328.76, c: 59756.85 }
];

export const CHECKLIST_ITEMS = [
  { id: 'chk_htf', text: '月足・週足・日足の上位足FVGとImmediate Rebalanceを確認済み' },
  { id: 'chk_keyliq', text: '前日(pd)・前週(pw)・前月(pm)の高値/安値をチャートに認識済み' },
  { id: 'chk_bias', text: '「次にどのLiquidity/FVGへ引き寄せられるか」Biasが言語化できている' },
  { id: 'chk_pd', text: 'Premiumでショート・Discountでロングの原則に反していない' },
  { id: 'chk_kz', text: 'ICT Killzone内の値動き（前触れフェイク→本命）を待っている' },
  { id: 'chk_noind', text: '移動平均線・RSI・斜めトレンドラインを根拠にしていない' }
];

export function fmtNum(n, dec = 2) {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('ja-JP', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

export function fmtSigned(n, dec = 2) {
  if (!Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : '';
  return sign + fmtNum(n, dec);
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function showToast(msg, type = 'info') {
  if (typeof document === 'undefined') return;
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const el = document.createElement('div');
  const colors = type === 'error'
    ? 'bg-rose-950/95 border-rose-500/50 text-rose-200'
    : 'bg-slate-900/95 border-sky-500/50 text-sky-100';
  el.className = `pointer-events-auto px-3.5 py-2.5 rounded-lg border text-xs font-medium shadow-xl transition-all duration-300 ${colors}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 300);
  }, 2800);
}

export function fallbackCopy(text) {
  if (typeof document === 'undefined') return;
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    showToast('JSONデータをクリップボードにコピーしました');
  } catch (_) {
    showToast('コピーに失敗しました', 'error');
  }
  ta.remove();
}
