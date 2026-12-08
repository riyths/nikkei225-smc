import { showToast } from './utils.js';

// ==================== REMOTE JSON/CSV AUTO-FETCH ====================
export function parseOhlcPayload(text) {
  const raw = String(text || '').trim();
  let arr = [];
  let updatedAt = '';
  if (raw.startsWith('{') || raw.startsWith('[')) {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      arr = parsed;
    } else if (parsed && Array.isArray(parsed.data)) {
      arr = parsed.data;
      updatedAt = parsed.updated_at || '';
    }
    arr = arr.map(x => {
      const bar = {
        date: String(x.date || x.Date || ''),
        o: Number(x.o ?? x.open ?? x.Open),
        h: Number(x.h ?? x.high ?? x.High),
        l: Number(x.l ?? x.low ?? x.Low),
        c: Number(x.c ?? x.close ?? x.Close)
      };
      if (x.provisional === true) {
        bar.provisional = true;
      }
      return bar;
    });
  } else {
    const lines = raw.split(/\r?\n/).filter(l => l.trim());
    for (const line of lines) {
      const parts = line.split(/[,\t]/).map(s => s.trim());
      if (parts.length >= 5 && !isNaN(Number(parts[1]))) {
        arr.push({
          date: parts[0],
          o: Number(parts[1]),
          h: Number(parts[2]),
          l: Number(parts[3]),
          c: Number(parts[4])
        });
      }
    }
  }
  const valid = arr.filter(
    d => d.date && Number.isFinite(d.o) && Number.isFinite(d.h) && Number.isFinite(d.l) && Number.isFinite(d.c)
  );
  return { valid, updatedAt };
}

export async function fetchRemoteFeed(state, callbacks = {}, silent = false) {
  const { onDataLoaded } = callbacks;
  const url = (state.feedUrl || '').trim();
  const badge = typeof document !== 'undefined' ? document.getElementById('syncStatusBadge') : null;
  const lastAtEl = typeof document !== 'undefined' ? document.getElementById('syncLastAt') : null;

  if (!url) {
    if (!silent) showToast('公開JSONまたはCSVのURLを入力してください', 'error');
    return false;
  }
  const isAllowed = url.startsWith('https://') || url.startsWith('./');
  if (!isAllowed) {
    if (!silent) showToast('セキュリティ上、https:// または ./ で始まるURLのみ対応しています', 'error');
    return false;
  }
  if (badge) {
    badge.textContent = '取得中...';
    badge.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/40';
  }
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const { valid, updatedAt } = parseOhlcPayload(text);
    if (valid.length < 5) throw new Error('有効なOHLCデータが5営業日未満です');

    state.data = valid;
    state.isSimulating = false;
    const latestConfirmed = [...valid].reverse().find(b => !b.provisional) || valid[valid.length - 1];
    state.simPrice = latestConfirmed.c;

    if (typeof document !== 'undefined') {
      const slider = document.getElementById('simPriceSlider');
      if (slider) {
        const recent = valid.slice(-60);
        const minP = Math.floor(Math.min(...recent.map(b => b.l)) * 0.97 / 100) * 100;
        const maxP = Math.ceil(Math.max(...recent.map(b => b.h)) * 1.03 / 100) * 100;
        slider.min = String(minP);
        slider.max = String(maxP);
        slider.value = String(Math.round(state.simPrice));
      }
    }

    const nowLabel = updatedAt || new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    state.lastSyncText = nowLabel;
    if (badge) {
      badge.textContent = `自動同期済 (${valid.length}日)`;
      badge.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
    }
    if (lastAtEl) lastAtEl.textContent = `最終同期: ${nowLabel}`;
    if (!silent) showToast(`最新データ(${valid.length}営業日)を取得しSMCを再計算しました`);
    if (typeof onDataLoaded === 'function') onDataLoaded(valid);
    return true;
  } catch (err) {
    if (badge) {
      badge.textContent = silent ? '初期データ使用中' : '取得失敗 (初期データ維持)';
      badge.className = silent
        ? 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700'
        : 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40';
    }
    if (!silent) showToast(`データ取得に失敗しました（${err.message}）。公開URL・CORS設定を確認してください`, 'error');
    return false;
  }
}
