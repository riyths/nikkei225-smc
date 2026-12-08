#!/usr/bin/env python3
"""
scripts/fetch_nikkei225.py の単体テスト（モックベース）。
J-Quants API 優先経路（indices / daily_quotes / ページネーション）、
エラー・バー不足時の Yahoo Finance フォールバック、未設定時の Yahoo 経路を検証する。
"""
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


if __name__ == "__main__":
    unittest.main()
