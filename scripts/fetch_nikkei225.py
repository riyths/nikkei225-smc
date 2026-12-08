#!/usr/bin/env python3
"""
日経平均株価 (NI225) の日足OHLCデータを取得し、nikkei225.json を生成するスクリプト。

【データソース方針（OPEN-1 決定）】
- 正式主系（デフォルト・キー不要）: Yahoo Finance Chart API (^N225) から直近 DAYS_LIMIT 営業日（デフォルト 2500 営業日 ≒ 約10年分）の日足OHLCを取得します。
- 休眠扱い（J-Quants 分岐）: J-Quants API には日経平均スポット指数が存在しないため、J-Quants 取得分岐は休眠扱いとしてコードのみ残置しています（v2 x-api-key 対応は将来の再検討事項）。
  - 環境変数 JQUANTS_REFRESH_TOKEN が明示的に設定された場合のみ休眠中の J-Quants (v1) 経路を試行し、失敗・バー不足時は警告を出して正式主系の Yahoo Finance (^N225) へフォールバックします。

【場中未確定バー（OPEN-3 決定）】
- 取得時刻が当日 15:30 JST 以前で当日バーが含まれる場合、そのバーに `"provisional": true` を付与します（既存フィールド date/o/h/l/c は変更せず後方互換を維持）。

標準ライブラリのみで動作します（pip install 不要）。
"""
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

OUTPUT_PATH = os.environ.get("OUTPUT_PATH", "nikkei225.json")
DAYS_LIMIT = int(os.environ.get("DAYS_LIMIT", "2500"))
JQUANTS_API_BASE = os.environ.get("JQUANTS_API_BASE", "https://api.jquants.com/v1").rstrip("/")
JST = dt.timezone(dt.timedelta(hours=9))
MARKET_CLOSE_TIME_JST = dt.time(15, 30)


def mark_provisional_bars(bars, now_jst: dt.datetime | None = None):
    """
    取得時刻が当日 15:30 JST 以前で当日バーが含まれる場合、該当バーへ provisional: True を付与する。
    それ以外の確定バーには provisional キーを付与しない（後方互換）。
    """
    if now_jst is None:
        now_jst = dt.datetime.now(tz=JST)
    elif now_jst.tzinfo is None:
        now_jst = now_jst.replace(tzinfo=JST)
    else:
        now_jst = now_jst.astimezone(JST)

    today_str = now_jst.strftime("%Y-%m-%d")
    is_before_close = now_jst.time() <= MARKET_CLOSE_TIME_JST

    result = []
    for bar in bars:
        item = dict(bar)
        if is_before_close and item.get("date") == today_str:
            item["provisional"] = True
        else:
            item.pop("provisional", None)
        result.append(item)
    return result


def normalize_bars(rows, days_limit: int = DAYS_LIMIT):
    """日付ごとに重複排除（後勝ち）し、昇順ソートして直近 days_limit 件を返す。"""
    by_date = {}
    for r in rows:
        date_str = str(r.get("date", ""))[:10]
        o, h, l, c = r.get("o"), r.get("h"), r.get("l"), r.get("c")
        if not date_str or None in (o, h, l, c):
            continue
        by_date[date_str] = {
            "date": date_str,
            "o": round(float(o), 2),
            "h": round(float(h), 2),
            "l": round(float(l), 2),
            "c": round(float(c), 2),
        }
    ordered = [by_date[k] for k in sorted(by_date.keys())]
    return ordered[-days_limit:]


def fetch_jquants_id_token(refresh_token: str, timeout: int = 20) -> str:
    """J-Quants リフレッシュトークンから ID トークンを取得する。"""
    query = urllib.parse.urlencode({"refreshtoken": refresh_token})
    url = f"{JQUANTS_API_BASE}/token/auth_refresh?{query}"
    req = urllib.request.Request(
        url,
        data=b"",
        method="POST",
        headers={"Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        # URL に含まれる refreshtoken をログへ露出させない
        raise RuntimeError(f"J-Quants auth_refresh failed with HTTP {e.code}") from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"J-Quants auth_refresh network error: {e.reason}") from None

    id_token = payload.get("idToken")
    if not id_token:
        raise RuntimeError("J-Quants auth_refresh response did not contain idToken")
    return id_token


def fetch_from_jquants(
    refresh_token: str,
    code: str | None = None,
    target_type: str = "indices",
    days_limit: int = DAYS_LIMIT,
    lookback_days: int = 800,
):
    """【休眠扱い】J-Quants API (v1) から日足OHLCを取得して正規化済みバー配列を返す。"""
    target_type = (target_type or "indices").strip().lower()
    if target_type not in ("indices", "daily_quotes"):
        raise ValueError(f"Unsupported JQUANTS_TARGET_TYPE: {target_type}")

    if not code:
        code = "13210" if target_type == "daily_quotes" else "0000"

    id_token = fetch_jquants_id_token(refresh_token)
    jst = dt.timezone(dt.timedelta(hours=9))
    today = dt.datetime.now(tz=jst).date()
    from_date = (today - dt.timedelta(days=lookback_days)).strftime("%Y%m%d")
    to_date = today.strftime("%Y%m%d")

    endpoint = "prices/daily_quotes" if target_type == "daily_quotes" else "indices"
    list_key = "daily_quotes" if target_type == "daily_quotes" else "indices"

    raw_items = []
    pagination_key = None
    while True:
        params = {"code": code, "from": from_date, "to": to_date}
        if pagination_key:
            params["pagination_key"] = pagination_key
        url = f"{JQUANTS_API_BASE}/{endpoint}?{urllib.parse.urlencode(params)}"
        req = urllib.request.Request(
            url,
            headers={
                "Authorization": f"Bearer {id_token}",
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"J-Quants {endpoint} failed with HTTP {e.code}") from None
        except urllib.error.URLError as e:
            raise RuntimeError(f"J-Quants {endpoint} network error: {e.reason}") from None

        items = payload.get(list_key) or payload.get("data") or []
        raw_items.extend(items)
        pagination_key = payload.get("pagination_key")
        if not pagination_key:
            break

    rows = []
    for item in raw_items:
        date_val = item.get("Date") or item.get("date")
        if target_type == "daily_quotes":
            o = item.get("AdjustmentOpen", item.get("Open", item.get("O")))
            h = item.get("AdjustmentHigh", item.get("High", item.get("H")))
            l = item.get("AdjustmentLow", item.get("Low", item.get("L")))
            c = item.get("AdjustmentClose", item.get("Close", item.get("C")))
        else:
            o = item.get("Open", item.get("O"))
            h = item.get("High", item.get("H"))
            l = item.get("Low", item.get("L"))
            c = item.get("Close", item.get("C"))
        rows.append({"date": date_val, "o": o, "h": h, "l": l, "c": c})

    return normalize_bars(rows, days_limit=days_limit), code


def fetch_from_yahoo_n225(range_str: str = "10y", days_limit: int = DAYS_LIMIT):
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/%5EN225?interval=1d&range={range_str}"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))

    result = payload["chart"]["result"][0]
    timestamps = result["timestamp"]
    quote = result["indicators"]["quote"][0]
    opens = quote["open"]
    highs = quote["high"]
    lows = quote["low"]
    closes = quote["close"]

    jst = dt.timezone(dt.timedelta(hours=9))
    rows = []
    for ts, o, h, l, c in zip(timestamps, opens, highs, lows, closes):
        if None in (o, h, l, c):
            continue
        date_str = dt.datetime.fromtimestamp(ts, tz=jst).strftime("%Y-%m-%d")
        rows.append({
            "date": date_str,
            "o": o,
            "h": h,
            "l": l,
            "c": c,
        })

    return normalize_bars(rows, days_limit=days_limit)


def fetch_ohlc(now_jst: dt.datetime | None = None):
    """
    設定された環境変数に基づき OHLC データを取得し、場中未確定バーへ provisional フラグを付与する。
    正式主系は Yahoo Finance (^N225)。JQUANTS_REFRESH_TOKEN が明示設定されている場合のみ休眠中の J-Quants 分岐を試行し、
    失敗時は Yahoo Finance (^N225) へフォールバックする。
    """
    refresh_token = os.environ.get("JQUANTS_REFRESH_TOKEN", "").strip()
    if refresh_token:
        target_type = os.environ.get("JQUANTS_TARGET_TYPE", "indices").strip() or "indices"
        code = (
            os.environ.get("JQUANTS_CODE", "").strip()
            or os.environ.get("JQUANTS_INDEX_CODE", "").strip()
            or None
        )
        try:
            bars, resolved_code = fetch_from_jquants(
                refresh_token=refresh_token,
                code=code,
                target_type=target_type,
                days_limit=DAYS_LIMIT,
            )
            if len(bars) >= 5:
                return (
                    mark_provisional_bars(bars, now_jst=now_jst),
                    resolved_code,
                    f"J-Quants API ({target_type}:{resolved_code})",
                )
            print(
                f"Warning: J-Quants returned only {len(bars)} valid bars; falling back to Yahoo Finance (^N225).",
                file=sys.stderr,
            )
        except Exception as exc:
            print(
                f"Warning: J-Quants fetch failed ({exc}); falling back to Yahoo Finance (^N225).",
                file=sys.stderr,
            )

    bars = fetch_from_yahoo_n225(days_limit=DAYS_LIMIT)
    return mark_provisional_bars(bars, now_jst=now_jst), "^N225", "Yahoo Finance (^N225)"


def main():
    now_jst = dt.datetime.now(tz=JST)
    bars, symbol, source = fetch_ohlc(now_jst=now_jst)
    if len(bars) < 5:
        print("Error: fetched fewer than 5 valid bars.", file=sys.stderr)
        sys.exit(1)

    now_jst_str = now_jst.strftime("%Y-%m-%d %H:%M JST")
    output = {
        "symbol": symbol,
        "updated_at": now_jst_str,
        "source": source,
        "data": bars,
    }
    with open(OUTPUT_PATH, "w", encoding="utf-8") as f:
        json.dump(output, f, ensure_ascii=False, indent=2)
    prov_note = " [provisional]" if bars[-1].get("provisional") else ""
    print(f"Wrote {len(bars)} bars to {OUTPUT_PATH} from {source} (latest: {bars[-1]['date']} C={bars[-1]['c']}{prov_note})")


if __name__ == "__main__":
    main()
