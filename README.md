# 日経平均 SMC 方向想定ダッシュボード 自動更新パック

## 構成ファイル
- `index.html` : SMC方向想定ダッシュボード本体（ES Modules 構成、起動時に `./nikkei225.json` を自動取得）
- `js/` : フロントエンド ES Modules（ビルドツール不要）
  - `js/smc_engine.js` : SMC構造検出・方向バイアススコア計算エンジン
  - `js/chart.js` : Canvas チャート描画・表示期間ズーム／スクロール制御
  - `js/killzone.js` : NY基準 Killzone・DST自動判定・重複時間帯処理
  - `js/feed.js` : JSON/CSV パースおよびリモート自動同期
  - `js/utils.js` : 初期データ・定数・フォーマットユーティリティ
  - `js/main.js` : UIレンダリング・状態管理・イベント結線
- `scripts/fetch_nikkei225.py` : 日経平均日足OHLC取得スクリプト（標準ライブラリのみ、pip不要、デフォルト約500営業日＝約2年分取得）
- `.github/workflows/update_nikkei225.yml` : 毎営業日 16:05 JST 自動更新ワークフロー
- `colab/export_nikkei225_gist.py` : 既存Google ColabバッチからGitHub Gistへ自動出力するスニペット

## データソース方針
- **Yahoo Finance (`^N225`) が正式主系**です（APIキー不要、直近約500営業日＝約2年分のスポット日足OHLCを取得）。
- **J-Quants 分岐は休眠扱い**です。J-Quants API には日経平均スポット指数そのものが存在しないため、`scripts/fetch_nikkei225.py` 内の J-Quants 経路は削除せず休眠コードとして残置しています（v2 `x-api-key` 対応は将来の再検討事項）。
- **場中未確定バー**: 取得時刻が当日 15:30 JST 以前で当日バーが含まれる場合、該当バーに `"provisional": true` が付与されます。ダッシュボード上では「場中未確定」バッジを表示し、SMC構造検出（pd/pw/pm・FVG・IR 等）は確定足のみを対象に計算します。

## ローカル起動方法
ES Modules（`<script type="module">`）を使用しているため、`file://` 直接開きではなくローカル HTTP サーバーまたは GitHub Pages 経由で開いてください。
```bash
python3 -m http.server 8000
# ブラウザで http://localhost:8000/ を開く
```

## 方法A: GitHub Actions ＋ GitHub Pages（完全自動・推奨）
1. GitHubで新規リポジトリを作成し、このZIP内の全ファイルをルートに配置してpushします。
2. リポジトリの **Settings → Pages** で Source を `Deploy from a branch` / `main` / `/ (root)` に設定します。
3. **Actions** タブから `Update Nikkei 225 OHLC for SMC Dashboard` を1回手動実行（`Run workflow`）すると `nikkei225.json` が生成され、以降は毎営業日 16:05 JST に自動更新されます。
4. 発行された GitHub Pages URL を開くだけで、常に最新データでSMC構造が自動計算されます。

## 方法B: 既存Google Colabバッチ ＋ GitHub Gist連携
1. GitHub Gistで `nikkei225.json` という名前のPublic Gistを1つ作成し、Gist IDとRaw URLを控えます。
2. `colab/export_nikkei225_gist.py` の `push_nikkei225_to_gist()` を既存Colabノートの末尾に組み込みます。
3. ダッシュボードの「データ取込 & ルール準拠」タブにGistのRaw URLを貼り付け、「起動時に自動で最新データを取得する」をONにして保存します。
