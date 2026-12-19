// ==================== KILLZONE & TIME FIRST MODULE (OPEN-7 COMPLIANT) ====================

/**
 * America/New_York の現在オフセットから夏時間 ('summer', UTC-4 / EDT) または冬時間 ('winter', UTC-5 / EST) を自動判定する。
 */
export function detectNyDstMode(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      timeZoneName: 'shortOffset'
    }).formatToParts(now);
    const tzPart = parts.find(p => p.type === 'timeZoneName')?.value || '';
    // 例: "GMT-4" -> 夏時間, "GMT-5" -> 冬時間
    const m = tzPart.match(/GMT([+-]\d+)/);
    if (m) {
      const offsetHours = Number(m[1]);
      return offsetHours === -4 ? 'summer' : 'winter';
    }
  } catch (_) {
    // fallback below
  }

  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      timeZoneName: 'short'
    }).formatToParts(now);
    const tzName = parts.find(p => p.type === 'timeZoneName')?.value || '';
    if (tzName.includes('EDT')) return 'summer';
    if (tzName.includes('EST')) return 'winter';
  } catch (_) {
    // fallback below
  }

  // 最終フォールバック: NYとUTCの時差を数値計算
  const utcDate = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' }));
  const nyDate = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const diffHours = Math.round((nyDate.getTime() - utcDate.getTime()) / 3600000);
  return diffHours === -4 ? 'summer' : 'winter';
}

export function getNyDstLabel(dstMode) {
  return dstMode === 'summer' ? '夏時間 (EDT / UTC-4)' : '冬時間 (EST / UTC-5)';
}

export function getKillzones(dstMode) {
  const shift = dstMode === 'summer' ? -1 : 0;
  const fmtH = (h) => `${String((h + 24) % 24).padStart(2, '0')}:00`;
  return [
    {
      id: 'asian',
      name: 'Asian Killzone',
      shortName: 'Asian KZ',
      ny: '19:00 - 00:00 NY',
      startH: 9 + shift,
      endH: 14 + shift,
      jstText: `${fmtH(9 + shift)} - ${fmtH(14 + shift)} JST`,
      color: 'bg-emerald-500/35 border-emerald-400/60',
      textCol: 'text-emerald-300',
      lane: 'top',
      nikkeiNote: '東証現物・日経225先物日中の主力時間帯と完全一致。前日高安(pdH/pdL)のスイープ多発。'
    },
    {
      id: 'london',
      name: 'London Killzone',
      shortName: 'London KZ',
      ny: '02:00 - 05:00 NY',
      startH: 16 + shift,
      endH: 19 + shift,
      jstText: `${fmtH(16 + shift)} - ${fmtH(19 + shift)} JST`,
      color: 'bg-sky-500/35 border-sky-400/60',
      textCol: 'text-sky-300',
      lane: 'top',
      nikkeiNote: '日経225先物ナイトセッション序盤(17:00〜)。欧州勢参入でアジアレンジのフェイク発生。'
    },
    {
      id: 'ny',
      name: 'NY Killzone (米株先物含む)',
      shortName: 'NY KZ',
      ny: '07:00 - 11:00 NY',
      startH: 21 + shift,
      endH: 25 + shift,
      jstText: `${fmtH(21 + shift)} - ${fmtH(1 + shift)} JST`,
      color: 'bg-amber-500/35 border-amber-400/60',
      textCol: 'text-amber-300',
      lane: 'top',
      nikkeiNote: '日経225先物ナイトの最大ボラティリティ帯。米経済指標・NASDAQ連動で本命方向へ拡張。'
    },
    {
      id: 'lc',
      name: 'London Close Killzone',
      shortName: 'London Close',
      ny: '10:00 - 12:00 NY',
      startH: 24 + shift,
      endH: 26 + shift,
      jstText: `${fmtH(24 + shift)} - ${fmtH(2 + shift)} JST`,
      color: 'bg-purple-500/35 border-purple-400/60',
      textCol: 'text-purple-300',
      lane: 'overlap',
      nikkeiNote: 'NY前半の動きに対する利確・反転リトレースメントが起きやすい時間帯（NY Killzone後半と1時間重複）。'
    }
  ];
}

/**
 * 現在の JST 時刻（0〜24 の小数）に該当する全 Killzone を返す（NY × London Close 重複帯は両方返す）。
 */
export function getActiveKillzones(curDecH, kzs) {
  const h = ((curDecH % 24) + 24) % 24;
  return kzs.filter(k => {
    const startNorm = ((k.startH % 24) + 24) % 24;
    const dur = k.endH - k.startH;
    const endNorm = startNorm + dur;
    if (endNorm <= 24) {
      return h >= startNorm && h < endNorm;
    }
    return h >= startNorm || h < (endNorm - 24);
  });
}

export function formatActiveKillzonesDisplay(activeKzs) {
  if (!activeKzs || activeKzs.length === 0) {
    return {
      isActive: false,
      badgeText: 'Killzone外 (様子見)',
      detailText: 'Killzone外：ICT原則では新規エントリー非推奨（シナリオ準備時間）'
    };
  }
  if (activeKzs.length === 1) {
    const kz = activeKzs[0];
    return {
      isActive: true,
      badgeText: kz.name,
      detailText: `稼働中: ${kz.name} (${kz.jstText})`
    };
  }
  // OPEN-7 決定: NY Killzone と London Close が重なる時間帯は両方を併記
  return {
    isActive: true,
    badgeText: activeKzs.map(k => k.shortName || k.name).join(' + '),
    detailText: `稼働中（重複）: ${activeKzs.map(k => `${k.name} (${k.jstText})`).join(' / ')}`
  };
}

export function updateClocksAndKillzones(state, now = new Date()) {
  const dstMode = detectNyDstMode(now);
  if (state) state.dstMode = dstMode;

  const jstStr = now.toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false });
  const nyStr = now.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false });
  const jstHour = Number(now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Tokyo', hour: '2-digit', hour12: false }));
  const jstMin = Number(now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Tokyo', minute: '2-digit', hour12: false }));
  const curDecH = (jstHour % 24) + jstMin / 60;

  if (typeof document === 'undefined') {
    const kzs = getKillzones(dstMode);
    const activeKzs = getActiveKillzones(curDecH, kzs);
    return { dstMode, kzs, activeKzs, display: formatActiveKillzonesDisplay(activeKzs) };
  }

  const elJst = document.getElementById('clockJst');
  const elNy = document.getElementById('clockNy');
  if (elJst) elJst.textContent = jstStr;
  if (elNy) elNy.textContent = nyStr;

  const dstBadge = document.getElementById('dstAutoBadge');
  if (dstBadge) {
    dstBadge.textContent = `DST自動判定: ${getNyDstLabel(dstMode)}`;
  }

  const kzs = getKillzones(dstMode);
  const activeKzs = getActiveKillzones(curDecH, kzs);
  const activeIds = new Set(activeKzs.map(k => k.id));
  const display = formatActiveKillzonesDisplay(activeKzs);

  const hdrBadge = document.getElementById('hdrKillzoneBadge');
  const hdrText = document.getElementById('hdrKillzoneText');
  const detailEl = document.getElementById('activeKzDetail');
  if (display.isActive) {
    if (hdrText) hdrText.textContent = display.badgeText;
    if (hdrBadge) {
      hdrBadge.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-medium';
    }
    if (detailEl) detailEl.textContent = display.detailText;
  } else {
    if (hdrText) hdrText.textContent = display.badgeText;
    if (hdrBadge) {
      hdrBadge.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800/80 border border-slate-700 text-slate-300 text-xs font-medium';
    }
    if (detailEl) detailEl.textContent = display.detailText;
  }

  // Nikkei session status
  let nkSess = '東証休場時間帯';
  if (curDecH >= 9 && curDecH < 11.5) nkSess = '東証現物 前場 (09:00-11:30) / 先物日中';
  else if (curDecH >= 11.5 && curDecH < 12.5) nkSess = '東証昼休み / 先物日中取引中';
  else if (curDecH >= 12.5 && curDecH < 15.5) nkSess = '東証現物 後場 (12:30-15:30) / 先物日中';
  else if (curDecH >= 17 || curDecH < 6) nkSess = '日経225先物 ナイトセッション (17:00-06:00)';
  const sessEl = document.getElementById('nikkeiSessionStatus');
  if (sessEl) sessEl.textContent = nkSess;

  // Render 24h timeline bar (重複する London Close は下段レーンに表示し重なりを視認可能に)
  const bar = document.getElementById('kzTimelineBar');
  if (bar) {
    let html = '';
    // Nikkei Cash band 09:00-15:30（コントラストを上げて判読可能に）
    html += `<div class="absolute bottom-0 h-3 bg-slate-600/90 border-t border-slate-400/70 text-[9px] font-semibold text-slate-50 px-1 truncate" title="東証現物 09:00-15:30 JST" style="left:${(9 / 24) * 100}%;width:${(6.5 / 24) * 100}%">東証現物</div>`;
    kzs.forEach(k => {
      const s = ((k.startH % 24) + 24) % 24;
      const dur = k.endH - k.startH;
      const posCls = k.lane === 'overlap' ? 'top-4 h-5' : 'top-0 h-5';
      const fullLabel = k.shortName || k.name.split(' ')[0];
      const seg = (leftH, widthH, withLabel) => {
        // 狭いセグメント（24時跨ぎの端など）は略称にし、全文は title で示す
        const label = !withLabel ? '' : (widthH / 24 < 0.11 ? fullLabel.replace('London Close', 'LC').replace(' KZ', '') : fullLabel);
        return `<div class="absolute ${posCls} border ${k.color} flex items-center justify-center text-[8px] sm:text-[9px] font-semibold ${k.textCol} truncate px-0.5" title="${k.name} (${k.jstText})" style="left:${(leftH / 24) * 100}%;width:${(widthH / 24) * 100}%">${label}</div>`;
      };
      if (s + dur <= 24) {
        html += seg(s, dur, true);
      } else {
        const part1 = 24 - s;
        const part2 = dur - part1;
        // ラベルは広い方のセグメントへ（00:00付近の窮屈さ回避）
        html += seg(s, part1, part1 >= part2);
        html += seg(0, part2, part2 > part1);
      }
    });
    // Current JST marker
    html += `<div class="absolute inset-y-0 w-0.5 bg-white shadow-[0_0_8px_#fff] z-10" style="left:${(curDecH / 24) * 100}%"></div>`;
    bar.innerHTML = html;
  }

  // Killzone Cards (重複時間帯は両方のカードをアクティブ強調)
  const tbl = document.getElementById('kzTableContainer');
  if (tbl) {
    tbl.innerHTML = kzs.map(k => {
      const active = activeIds.has(k.id);
      return `
        <div class="p-3 rounded-lg bg-slate-900/70 border ${active ? 'border-emerald-400/60 bg-emerald-950/20' : 'border-slate-800'}">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-bold ${k.textCol} flex items-center gap-1.5">
              ${k.name}
              ${active ? '<span class="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">稼働中</span>' : ''}
            </span>
            <span class="font-mono-num text-[11px] text-slate-300 shrink-0">${k.jstText}</span>
          </div>
          <div class="text-[10px] font-mono-num text-slate-500 mt-0.5">${k.ny}</div>
          <p class="text-[11px] text-slate-400 mt-1.5 leading-snug">${k.nikkeiNote}</p>
        </div>
      `;
    }).join('');
  }

  return { dstMode, kzs, activeKzs, display };
}
