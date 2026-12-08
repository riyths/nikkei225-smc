#!/usr/bin/env python3
"""
scripts/fetch_nikkei225.py の単体テスト（モックベース）。
J-Quants API 優先経路（indices / daily_quotes / ページネーション）、
エラー・バー不足時の Yahoo Finance フォールバック、未設定時の Yahoo 経路を検証する。
"""
import datetime as dt
import io
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import fetch_nikkei225 as mod  # noqa: E402


class FakeResponse:
    def __init__(self, payload: dict):
        self._data = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._data

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class TestFetchNikkei225(unittest.TestCase):
    def test_fetch_ohlc_uses_yahoo_when_token_unset(self):
        sample_bars = [
            {"date": f"2026-12-0{i}", "o": 60000.0, "h": 60500.0, "l": 59500.0, "c": 60100.0}
            for i in range(1, 7)
        ]
        with mock.patch.dict(os.environ, {}, clear=True), \
             mock.patch.object(mod, "fetch_from_jquants") as mock_jq, \
             mock.patch.object(mod, "fetch_from_yahoo_n225", return_value=sample_bars) as mock_yh:
            bars, symbol, source = mod.fetch_ohlc()
            mock_jq.assert_not_called()
            mock_yh.assert_called_once()
            self.assertEqual(bars, sample_bars)
            self.assertEqual(symbol, "^N225")
            self.assertEqual(source, "Yahoo Finance (^N225)")

    def test_fetch_from_jquants_indices_with_pagination(self):
        responses = [
            FakeResponse({"idToken": "dummy-id-token"}),
            FakeResponse({
                "indices": [
                    {"Date": "2026-11-30", "Open": 59289.52, "High": 60089.26, "Low": 59279.14, "Close": 60070.75},
                    {"Date": "2026-12-01", "Open": 60045.94, "High": 60537.00, "Low": 59631.89, "Close": 60355.85},
                    {"Date": "2026-12-02", "Open": 60683.65, "High": 61764.47, "Low": 60557.96, "Close": 60632.73},
                ],
                "pagination_key": "page2",
            }),
            FakeResponse({
                "indices": [
                    {"Date": "2026-12-03", "Open": 60832.90, "High": 61773.01, "Low": 60704.12, "Close": 61609.90},
                    {"Date": "2026-12-04", "Open": 61662.66, "High": 62157.84, "Low": 59748.54, "Close": 59944.73},
                ],
            }),
        ]
        captured_urls = []

        def fake_urlopen(req, timeout=20):
            captured_urls.append(req.full_url)
            return responses.pop(0)

        with mock.patch.dict(
            os.environ,
            {
                "JQUANTS_REFRESH_TOKEN": "dummy-refresh-token",
                "JQUANTS_TARGET_TYPE": "indices",
                "JQUANTS_CODE": "0000",
            },
            clear=True,
        ), mock.patch.object(mod.urllib.request, "urlopen", side_effect=fake_urlopen), \
           mock.patch.object(mod, "fetch_from_yahoo_n225") as mock_yh:
            bars, symbol, source = mod.fetch_ohlc()
            mock_yh.assert_not_called()
            self.assertEqual(len(bars), 5)
            self.assertEqual(bars[0]["date"], "2026-11-30")
            self.assertEqual(bars[-1]["date"], "2026-12-04")
            self.assertEqual(symbol, "0000")
            self.assertEqual(source, "J-Quants API (indices:0000)")
            self.assertIn("pagination_key=page2", captured_urls[2])

    def test_fetch_from_jquants_daily_quotes_prefers_adjusted(self):
        responses = [
            FakeResponse({"idToken": "dummy-id-token"}),
            FakeResponse({
                "daily_quotes": [
                    {
                        "Date": f"2026-12-0{i}",
                        "Open": 100.0,
                        "High": 110.0,
                        "Low": 90.0,
                        "Close": 105.0,
                        "AdjustmentOpen": 60000.0 + i,
                        "AdjustmentHigh": 60500.0 + i,
                        "AdjustmentLow": 59500.0 + i,
                        "AdjustmentClose": 60200.0 + i,
                    }
                    for i in range(1, 6)
                ]
            }),
        ]

        with mock.patch.dict(
            os.environ,
            {
                "JQUANTS_REFRESH_TOKEN": "dummy-refresh-token",
                "JQUANTS_TARGET_TYPE": "daily_quotes",
                "JQUANTS_CODE": "13210",
            },
            clear=True,
        ), mock.patch.object(mod.urllib.request, "urlopen", side_effect=lambda req, timeout=20: responses.pop(0)):
            bars, symbol, source = mod.fetch_ohlc()
            self.assertEqual(symbol, "13210")
            self.assertEqual(source, "J-Quants API (daily_quotes:13210)")
            self.assertEqual(bars[0]["o"], 60001.0)

    def test_fetch_ohlc_falls_back_to_yahoo_on_jquants_error_without_leaking_token(self):
        sample_bars = [
            {"date": f"2026-12-0{i}", "o": 60000.0, "h": 60500.0, "l": 59500.0, "c": 60100.0}
            for i in range(1, 6)
        ]
        secret = "SUPER_SECRET_REFRESH_TOKEN_12345"
        http_err = mod.urllib.error.HTTPError(
            url=f"https://api.jquants.com/v1/token/auth_refresh?refreshtoken={secret}",
            code=403,
            msg="Forbidden",
            hdrs={},
            fp=None,
        )
        stderr_buf = io.StringIO()
        with mock.patch.dict(os.environ, {"JQUANTS_REFRESH_TOKEN": secret}, clear=True), \
             mock.patch.object(mod.urllib.request, "urlopen", side_effect=http_err), \
             mock.patch.object(mod, "fetch_from_yahoo_n225", return_value=sample_bars) as mock_yh, \
             mock.patch.object(sys, "stderr", stderr_buf):
            bars, symbol, source = mod.fetch_ohlc()
            mock_yh.assert_called_once()
            self.assertEqual(bars, sample_bars)
            self.assertEqual(symbol, "^N225")
            self.assertEqual(source, "Yahoo Finance (^N225)")
            err_text = stderr_buf.getvalue()
            self.assertIn("falling back to Yahoo Finance", err_text)
            self.assertNotIn(secret, err_text)

    def test_default_days_limit_is_2500_and_normalize_trims_to_limit(self):
        self.assertEqual(mod.DAYS_LIMIT, 2500)
        start = dt.date(2019, 1, 1)
        rows = [
            {
                "date": (start + dt.timedelta(days=i)).strftime("%Y-%m-%d"),
                "o": 50000.0 + i,
                "h": 50500.0 + i,
                "l": 49500.0 + i,
                "c": 50100.0 + i,
            }
            for i in range(2520)
        ]
        normalized = mod.normalize_bars(rows)
        self.assertEqual(len(normalized), 2500)
        self.assertEqual(normalized[0]["date"], rows[20]["date"])
        self.assertEqual(normalized[-1]["date"], rows[-1]["date"])
        # 引数（環境変数 DAYS_LIMIT 経由の上書き想定）で任意の上限へ切り詰め可能
        trimmed = mod.normalize_bars(rows, days_limit=500)
        self.assertEqual(len(trimmed), 500)
        self.assertEqual(trimmed[0]["date"], rows[-500]["date"])

    def test_fetch_from_yahoo_n225_uses_10y_range_and_2500_limit(self):
        base_dt = dt.datetime(2019, 1, 1, 15, 0, tzinfo=mod.JST)
        count = 2515
        timestamps = [int((base_dt + dt.timedelta(days=i)).timestamp()) for i in range(count)]
        payload = {
            "chart": {
                "result": [
                    {
                        "timestamp": timestamps,
                        "indicators": {
                            "quote": [
                                {
                                    "open": [55000.0 + i for i in range(count)],
                                    "high": [55500.0 + i for i in range(count)],
                                    "low": [54500.0 + i for i in range(count)],
                                    "close": [55200.0 + i for i in range(count)],
                                }
                            ]
                        },
                    }
                ]
            }
        }
        captured = []

        def fake_urlopen(req, timeout=20):
            captured.append(req.full_url)
            return FakeResponse(payload)

        with mock.patch.object(mod.urllib.request, "urlopen", side_effect=fake_urlopen):
            bars = mod.fetch_from_yahoo_n225()
            self.assertEqual(len(captured), 1)
            self.assertIn("range=10y", captured[0])
            self.assertEqual(len(bars), 2500)

    def test_mark_provisional_before_and_after_1530_jst(self):
        sample = [
            {"date": "2026-12-07", "o": 60407.23, "h": 60737.57, "l": 59328.76, "c": 59756.85},
            {"date": "2026-12-08", "o": 59080.78, "h": 59080.78, "l": 58608.70, "c": 58950.39},
        ]

        # 09:41 JST -> 当日バーに provisional: True が付与される
        at_morning = dt.datetime(2026, 12, 8, 9, 41, tzinfo=mod.JST)
        res_morning = mod.mark_provisional_bars(sample, now_jst=at_morning)
        self.assertNotIn("provisional", res_morning[0])
        self.assertTrue(res_morning[1].get("provisional"))
        # 既存フィールドが維持されていること（後方互換）
        for key in ("date", "o", "h", "l", "c"):
            self.assertEqual(res_morning[1][key], sample[1][key])

        # 15:30:00 JST（境界）-> 15:30 以前なので provisional: True
        at_1530 = dt.datetime(2026, 12, 8, 15, 30, 0, tzinfo=mod.JST)
        res_1530 = mod.mark_provisional_bars(sample, now_jst=at_1530)
        self.assertTrue(res_1530[1].get("provisional"))

        # 15:31:00 JST（大引け確定後）-> provisional なし
        at_1531 = dt.datetime(2026, 12, 8, 15, 31, 0, tzinfo=mod.JST)
        res_1531 = mod.mark_provisional_bars(sample, now_jst=at_1531)
        self.assertNotIn("provisional", res_1531[0])
        self.assertNotIn("provisional", res_1531[1])

    def test_fetch_ohlc_marks_provisional_for_intraday_today_bar(self):
        sample_bars = [
            {"date": "2026-12-03", "o": 60832.90, "h": 61773.01, "l": 60704.12, "c": 61609.90},
            {"date": "2026-12-04", "o": 61662.66, "h": 62157.84, "l": 59748.54, "c": 59944.73},
            {"date": "2026-12-05", "o": 59900.00, "h": 60200.00, "l": 59600.00, "c": 59800.00},
            {"date": "2026-12-07", "o": 60407.23, "h": 60737.57, "l": 59328.76, "c": 59756.85},
            {"date": "2026-12-08", "o": 59080.78, "h": 59080.78, "l": 58608.70, "c": 58950.39},
        ]
        now_intraday = dt.datetime(2026, 12, 8, 11, 15, tzinfo=mod.JST)
        with mock.patch.dict(os.environ, {}, clear=True), \
             mock.patch.object(mod, "fetch_from_yahoo_n225", return_value=sample_bars):
            bars, symbol, source = mod.fetch_ohlc(now_jst=now_intraday)
            self.assertEqual(symbol, "^N225")
            self.assertEqual(source, "Yahoo Finance (^N225)")
            self.assertNotIn("provisional", bars[-2])
            self.assertTrue(bars[-1].get("provisional"))


if __name__ == "__main__":
    unittest.main()
