/**
 * マルチタイムフレーム（週足・月足）自動集約 & データ欠落候補検知モジュール（TODO-3）
 *
 * 仕様:
 * - 集約対象は確定足のみ（OPEN-3 決定に従い provisional: true の場中未確定バーは除外）。
 * - 週足は暦週（月曜起点: getCalendarWeekStart）、date はその週の月曜日 (YYYY-MM-DD)。
 * - 月足は暦月（YYYY-MM）、date はその月の 1 日 (YYYY-MM-01)。
 * - 各集約バーは日足と同形式 { date, o, h, l, c } に加え、
 *   { period, startDate, endDate, barCount, partial, missingDates, incomplete } を保持する。
 * - 進行中（未完了）期間フラグ（DECISIONS.md Phase 2 追加決定）:
 *   その暦週・暦月の最終平日（月〜金）がデータ内の最新確定日足の日付より後にある場合、
 *   期間がまだ継続中（進行中）とみなし incomplete: true を付与する。過去の期間はすべて incomplete: false。
 *   表示には使ってよいが、HTF 構造検出（FVG/IR）とスコア補正からは除外する。
 * - データ欠落候補検知: 入力日足系列（provisional 含む全日付スパン）の中で、
 *   前後のバーの間にある平日（月〜金）を「欠落候補」として列挙する
 *   （祝日との区別はできないため「欠落候補」扱い）。
 *   欠落候補を含む暦週・暦月の集約バーに partial: true と missingDates を付与する。
 */

/**
 * 場中未確定バー（provisional: true）を除外した確定足配列と元インデックス配列を返す（OPEN-3 決定）。
 */
export function filterConfirmedBars(rawBars) {
  const confirmed = [];
  const origIndices = [];
  let hasProvisional = false;
  for (let i = 0; i < (rawBars || []).length; i++) {
    const bar = rawBars[i];
    if (bar && bar.provisional) {
      hasProvisional = true;
      continue;
    }
    if (bar) {
      confirmed.push(bar);
      origIndices.push(i);
    }
  }
  return { confirmed, origIndices, hasProvisional };
}

/**
 * 進行中（未完了: incomplete: true）の週足・月足バーを除外した完成バー配列と
 * 元インデックス配列を返す（DECISIONS.md Phase 2 追加決定）。
 */
export function filterCompletedBars(bars) {
  const completed = [];
  const origIndices = [];
  let hasIncomplete = false;
  for (let i = 0; i < (bars || []).length; i++) {
    const bar = bars[i];
    if (bar && bar.incomplete) {
      hasIncomplete = true;
      continue;
    }
    if (bar) {
      completed.push(bar);
      origIndices.push(i);
    }
  }
  return { completed, origIndices, hasIncomplete };
}

/**
 * YYYY-MM-DD を UTC 00:00 の Date にパースする。
 */
export function parseIsoDateUtc(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

/**
 * 指定日が属する暦週（月曜起点）の月曜日 YYYY-MM-DD を返す。
 */
export function getCalendarWeekStart(dateStr) {
  const d = parseIsoDateUtc(dateStr);
  if (!d) return null;
  const dow = d.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const offsetToMon = (dow + 6) % 7;
  const mon = new Date(d.getTime() - offsetToMon * 86400000);
  return mon.toISOString().slice(0, 10);
}

/**
 * 指定週（月曜 YYYY-MM-DD）の最終平日（金曜 YYYY-MM-DD）を返す。
 */
export function getCalendarWeekEndWeekday(weekStart) {
  const mon = parseIsoDateUtc(weekStart);
  if (!mon) return null;
  const fri = new Date(mon.getTime() + 4 * 86400000);
  return fri.toISOString().slice(0, 10);
}

/**
 * 指定暦月（YYYY-MM）の最終平日（月〜金 YYYY-MM-DD）を返す。
 */
export function getCalendarMonthEndWeekday(ym) {
  const m = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  // 翌月0日 = 当月最終暦日
  const lastDay = new Date(Date.UTC(y, mo, 0));
  while (lastDay.getUTCDay() === 0 || lastDay.getUTCDay() === 6) {
    lastDay.setUTCDate(lastDay.getUTCDate() - 1);
  }
  return lastDay.toISOString().slice(0, 10);
}

/**
 * 指定 YYYY-MM の前暦月 YYYY-MM を返す。
 */
export function getPreviousYearMonth(ym) {
  const m = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  let y = Number(m[1]);
  let mo = Number(m[2]) - 1;
  if (mo === 0) {
    y -= 1;
    mo = 12;
  }
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}`;
}

/**
 * 日足系列（provisional 含む）の中で「平日（月〜金）なのに前後のバーから飛んでいる日」を
 * 欠落候補として検知する（祝日との区別は不可のため欠落候補として扱う）。
 *
 * @param {Array<{date: string, provisional?: boolean}>} rawBars
 * @returns {{ missingDates: string[], missingByWeek: Map<string, string[]>, missingByMonth: Map<string, string[]> }}
 */
export function detectMissingWeekdays(rawBars) {
  const missingDates = [];
  const missingByWeek = new Map();
  const missingByMonth = new Map();

  const validDates = [];
  const seen = new Set();
  for (const bar of (rawBars || [])) {
    if (!bar || !bar.date) continue;
    const d = parseIsoDateUtc(bar.date);
    if (!d) continue;
    const iso = d.toISOString().slice(0, 10);
    if (!seen.has(iso)) {
      seen.add(iso);
      validDates.push(iso);
    }
  }
  validDates.sort();

  for (let i = 1; i < validDates.length; i++) {
    const prevDate = parseIsoDateUtc(validDates[i - 1]);
    const currDate = parseIsoDateUtc(validDates[i]);
    if (!prevDate || !currDate) continue;

    for (let t = prevDate.getTime() + 86400000; t < currDate.getTime(); t += 86400000) {
      const d = new Date(t);
      const dow = d.getUTCDay();
      if (dow >= 1 && dow <= 5) {
        const iso = d.toISOString().slice(0, 10);
        missingDates.push(iso);

        const ws = getCalendarWeekStart(iso);
        if (ws) {
          if (!missingByWeek.has(ws)) missingByWeek.set(ws, []);
          missingByWeek.get(ws).push(iso);
        }
        const ym = iso.slice(0, 7);
        if (!missingByMonth.has(ym)) missingByMonth.set(ym, []);
        missingByMonth.get(ym).push(iso);
      }
    }
  }

  return { missingDates, missingByWeek, missingByMonth };
}

/**
 * 確定日足配列を任意の期間キー（週または月）で OHLC 集約する内部ヘルパー。
 */
function aggregateByPeriod(rawBars, { periodKeyFn, startDateFromKeyFn, periodEndDateFn, missingByPeriod }) {
  const { confirmed } = filterConfirmedBars(rawBars);
  // 日付昇順を保証（同日重複は後の要素を優先）
  const sorted = confirmed
    .filter(b => b && parseIsoDateUtc(b.date))
    .slice()
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const latestConfirmedIso = sorted.length > 0
    ? parseIsoDateUtc(sorted[sorted.length - 1].date).toISOString().slice(0, 10)
    : null;

  const buckets = new Map();
  for (const bar of sorted) {
    const periodKey = periodKeyFn(bar.date);
    if (!periodKey) continue;
    if (!buckets.has(periodKey)) {
      const missingForPeriod = missingByPeriod.get(periodKey) || [];
      const periodEndDate = periodEndDateFn ? periodEndDateFn(periodKey) : null;
      const incomplete = Boolean(latestConfirmedIso && periodEndDate && latestConfirmedIso < periodEndDate);
      buckets.set(periodKey, {
        date: startDateFromKeyFn(periodKey),
        period: periodKey,
        startDate: bar.date,
        endDate: bar.date,
        o: bar.o,
        h: bar.h,
        l: bar.l,
        c: bar.c,
        barCount: 1,
        partial: missingForPeriod.length > 0,
        missingDates: [...missingForPeriod],
        incomplete
      });
    } else {
      const agg = buckets.get(periodKey);
      agg.h = Math.max(agg.h, bar.h);
      agg.l = Math.min(agg.l, bar.l);
      agg.c = bar.c;
      agg.endDate = bar.date;
      agg.barCount += 1;
    }
  }

  return Array.from(buckets.values());
}

/**
 * 日足 OHLC から週足 OHLC（月曜起点・確定足のみ）を集約する。
 */
export function aggregateWeeklyBars(rawBars) {
  const { missingDates, missingByWeek } = detectMissingWeekdays(rawBars);
  const bars = aggregateByPeriod(rawBars, {
    periodKeyFn: (dateStr) => getCalendarWeekStart(dateStr),
    startDateFromKeyFn: (weekStart) => weekStart,
    periodEndDateFn: (weekStart) => getCalendarWeekEndWeekday(weekStart),
    missingByPeriod: missingByWeek
  });
  const partialBars = bars.filter(b => b.partial);
  const incompleteCount = bars.filter(b => b.incomplete).length;
  return {
    bars,
    missingDates,
    partialCount: partialBars.length,
    partialBars,
    incompleteCount,
    hasIncomplete: incompleteCount > 0
  };
}

/**
 * 日足 OHLC から月足 OHLC（暦月・確定足のみ）を集約する。
 */
export function aggregateMonthlyBars(rawBars) {
  const { missingDates, missingByMonth } = detectMissingWeekdays(rawBars);
  const bars = aggregateByPeriod(rawBars, {
    periodKeyFn: (dateStr) => String(dateStr).slice(0, 7),
    startDateFromKeyFn: (ym) => `${ym}-01`,
    periodEndDateFn: (ym) => getCalendarMonthEndWeekday(ym),
    missingByPeriod: missingByMonth
  });
  const partialBars = bars.filter(b => b.partial);
  const incompleteCount = bars.filter(b => b.incomplete).length;
  return {
    bars,
    missingDates,
    partialCount: partialBars.length,
    partialBars,
    incompleteCount,
    hasIncomplete: incompleteCount > 0
  };
}

/**
 * 日足配列から週足・月足バーおよびデータ品質（欠落候補）を一括生成する。
 */
export function buildMultiTimeframeBars(rawBars) {
  const { confirmed, origIndices, hasProvisional } = filterConfirmedBars(rawBars);
  const { missingDates, missingByWeek, missingByMonth } = detectMissingWeekdays(rawBars);

  const weeklyBars = aggregateByPeriod(rawBars, {
    periodKeyFn: (dateStr) => getCalendarWeekStart(dateStr),
    startDateFromKeyFn: (weekStart) => weekStart,
    periodEndDateFn: (weekStart) => getCalendarWeekEndWeekday(weekStart),
    missingByPeriod: missingByWeek
  });
  const monthlyBars = aggregateByPeriod(rawBars, {
    periodKeyFn: (dateStr) => String(dateStr).slice(0, 7),
    startDateFromKeyFn: (ym) => `${ym}-01`,
    periodEndDateFn: (ym) => getCalendarMonthEndWeekday(ym),
    missingByPeriod: missingByMonth
  });

  const weeklyCompleted = filterCompletedBars(weeklyBars);
  const monthlyCompleted = filterCompletedBars(monthlyBars);

  const partialWeeks = weeklyBars
    .filter(b => b.partial)
    .map(b => ({ period: b.period, date: b.date, barCount: b.barCount, missingDates: b.missingDates }));
  const partialMonths = monthlyBars
    .filter(b => b.partial)
    .map(b => ({ period: b.period, date: b.date, barCount: b.barCount, missingDates: b.missingDates }));

  // 週足バーが存在しない週に発生した欠落候補（例: 12/07 が欠落し 12/08 が provisional のみの場合）も把握
  const weeklyPeriodSet = new Set(weeklyBars.map(b => b.period));
  const unmappedWeeklyMissing = [];
  for (const [ws, dates] of missingByWeek.entries()) {
    if (!weeklyPeriodSet.has(ws)) {
      unmappedWeeklyMissing.push({ period: ws, missingDates: [...dates] });
    }
  }

  return {
    daily: {
      bars: confirmed,
      origIndices,
      hasProvisional
    },
    weekly: {
      bars: weeklyBars,
      completedBars: weeklyCompleted.completed,
      hasIncomplete: weeklyCompleted.hasIncomplete,
      partialCount: partialWeeks.length
    },
    monthly: {
      bars: monthlyBars,
      completedBars: monthlyCompleted.completed,
      hasIncomplete: monthlyCompleted.hasIncomplete,
      partialCount: partialMonths.length
    },
    dataQuality: {
      hasMissingCandidates: missingDates.length > 0,
      missingDates,
      recentMissingDates: missingDates.slice(-5).reverse(),
      latestMissingDate: missingDates.length > 0 ? missingDates[missingDates.length - 1] : null,
      partialWeeklyCount: partialWeeks.length,
      partialMonthlyCount: partialMonths.length,
      partialWeeks,
      partialMonths,
      unmappedWeeklyMissing
    }
  };
}
