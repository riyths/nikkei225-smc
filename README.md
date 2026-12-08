# 日経平均 SMC 方向想定ダッシュボード 自動更新パック

## 構成ファイル
- `index.html` : SMC方向想定ダッシュボード本体（起動時に `./nikkei225.json` を自動取得）
- `scripts/fetch_nikkei225.py` : 日経平均日足OHLC取得スクリプト（標準ライブラリのみ、pip不要）
- `.github/workflows/update_nikkei225.yml` : 毎営業日 16:05 JST 自動更新ワークフロー
- `colab/export_nikkei225_gist.py` : 既存Google ColabバッチからGitHub Gistへ自動出力するスニペット

## 方法A: GitHub Actions ＋ GitHub Pages（完全自動・推奨）
1. GitHubで新規リポジトリを作成し、このZIP内の全ファイルをルートに配置してpushします。
2. リポジトリの **Settings → Pages** で Source を `Deploy from a branch` / `main` / `/ (root)` に設定します。
3. **Actions** タブから `Update Nikkei 225 OHLC for SMC Dashboard` を1回手動実行（`Run workflow`）すると `nikkei225.json` が生成され、以降は毎営業日 16:05 JST に自動更新されます。
4. 発行された GitHub Pages URL を開くだけで、常に最新データでSMC構造が自動計算されます。

## 方法B: 既存Google Colabバッチ ＋ GitHub Gist連携
1. GitHub Gistで `nikkei225.json` という名前のPublic Gistを1つ作成し、Gist IDとRaw URLを控えます。
2. `colab/export_nikkei225_gist.py` の `push_nikkei225_to_gist()` を既存Colabノートの末尾に組み込みます。
3. ダッシュボードの「データ取込 & ルール準拠」タブにGistのRaw URLを貼り付け、「起動時に自動で最新データを取得する」をONにして保存します。
