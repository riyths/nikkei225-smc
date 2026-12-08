# GEMINI.md — 日経平均 SMC 上下方向想定エンジン & ダッシュボード

このリポジトリは、`yuki.world` の ICT 一次情報ベース SMC（Smart Money Concepts）解説を土台とし、日経平均株価（NI225 / 日経225先物）の上下方向バイアスを判定・可視化するためのプロジェクトです。土台からの追加・変更は DECISIONS.md の採用ゲートに従う（詳細は下記セクション2）。

## 1. プロジェクト構成（初期ZIP展開後）
- `index.html` : SMC方向想定エンジン＋可視化ダッシュボード本体（起動時に `./nikkei225.json` を自動取得）
- `scripts/fetch_nikkei225.py` : 日経平均日足OHLCを取得し `nikkei225.json` を生成するスクリプト
- `.github/workflows/update_nikkei225.yml` : 毎営業日 16:05 JST 自動更新ワークフロー
- `colab/export_nikkei225_gist.py` : Google Colab（J-Quants集計）から GitHub Gist へ自動出力するスニペット
- `nikkei225.json` : 生成されるOHLCデータ（`{ symbol, updated_at, source, data: [{ date, o, h, l, c }] }`）

## 2. ドメインルール（基本方針と採用ゲート）
このシステムの目的は、yuki.world（yuki型）への準拠そのものではなく、**今の相場がブルかベアかを今ある材料から予測すること**である。以下の3原則はその出発点となる土台として扱う。新しい概念・指標・ルールの追加／変更は、出典を問わず **DECISIONS.md「採用ゲート（2026-12-08 決定）」** を通ったものだけを採用すること。本節と DECISIONS.md の決定事項が矛盾する場合は、**DECISIONS.md の新しい決定が優先**する。

1. **アルゴリズム基本3原則（2+1）を土台にする**
   - 原則1: **Liquidity**（3本連続足の中央高値=BSL / 中央安値=SSL、Equal High/Low、Shallow Run、特別Liquidity `pdHigh/pdLow`・`pwHigh/pwLow`・`pmHigh/pmLow`、ヒゲ非表示の Institutional Liquidity）
   - 原則2: **FVG & Immediate Rebalance（IR）**（3本足FVGと50% CE、厳密3本足定義のIR、上位足が下位足を支配する原則）
   - 原則3: **Premium / Discount & OTE**（左から右へ描画：ショート検討=Swing High→Low、ロング検討=Swing Low→High。`0.5` Equilibrium、`0.62〜0.79` OTE、中央 `0.705`）
2. **原則として混ぜないもの（採用ゲート未通過のものは組み込まない）**
   - 移動平均線、RSI、MACD、ボリンジャーバンド、ピボット、出来高プロファイル（POC）、斜めトレンドライン、Supply/Demand Zone、エリオット波動、ハーモニックパターンは、現時点では分析ロジックやスコアに組み込まないこと。
   - これは永久の禁止ではない。これらも含め新しい材料は、DECISIONS.md の採用ゲート（機械的定義・定義の事前固定・分割検証・アブレーション・1概念ずつ）を通れば候補になり得るが、**ゲートを通るまでは本番判定に入れない**こと。なお解釈の文脈としての利用（例：200日SMAによるレジーム分け）は判定信号とは区別し、その旨を明記すること。
3. **時間（Time First / Killzone）**
   - NY基準時間を最優先し、JST換算（夏時間・冬時間切替）と東証現物（09:00-15:30）・日経225先物ナイトセッションの重なりを維持すること。

## 3. 技術・開発規約
- 応答・コメント・UI文言・ドキュメントはすべて**日本語**とする。
- APIキーやトークン（`JQUANTS_REFRESH_TOKEN` 等）はコードへ直書きせず、`.env` または GitHub Secrets から読み込む。`.env` は `.gitignore` に追加する。
- UI変更後はヘッドレスブラウザ等でコンソールエラー・描画崩れ・Canvasリサイズ挙動を検証してから完了とする。
- スコア計算やSMC検出ロジックを変更した場合は、PythonまたはNodeの単体テストを追加・実行し、既知の実データ（2026-11-02〜2026-12-07）で `pdLow` / `pwLow` / `11/30 Bullish FVG` / `12/04 Bearish IR (60,704.12)` が正しく検出されることを回帰テストで確認する。

## 4. Antigravity 優先タスクリスト（段階的に実行）

### Phase 1: 自動データ取得の実疎通 & GitHub Pages 公開
- [ ] `scripts/fetch_nikkei225.py` をローカル実行し、`nikkei225.json` が正常生成されることを確認する
- [ ] （任意）環境変数 `JQUANTS_REFRESH_TOKEN` 設定時に J-Quants API から日経平均/日経225関連のOHLCを取得する分岐を追加し、未設定時は Yahoo Finance (`^N225`) へフォールバックさせる
- [ ] ローカルサーバーで `index.html` を開き、`./nikkei225.json` の自動同期・チャート描画・What-Ifスライダー動作をブラウザ検証する
- [ ] `.gitignore` を整備し、GitHub Actions（`update_nikkei225.yml`）のYAML構文チェックと初回手動実行手順を確認する

### Phase 2: マルチタイムフレーム（週足・月足・4時間足）拡張
- [ ] 日足OHLCから週足・月足OHLCを自動集約するモジュールを追加し、**月足/週足FVG・月足/週足Immediate Rebalance**を日足チャートへオーバーレイ表示する（「上位足が下位足を支配する原則」の完全実装）
- [ ] 時間足切替タブ（月足 / 週足 / 日足）をチャート上部に追加する

### Phase 3: 過去検証（バックテスト）& シグナルログ機能
- [ ] 過去1〜2年分の日経平均日足データに対し、各営業日時点のSMCバイアススコア（-100〜+100）と翌1〜5営業日の騰落方向の一致率・ドローダウンを集計する検証タブを追加する
- [ ] 「一石三鳥（Liquidityスイープ＋FVG/IR＋P/D整合）」成立日のみを抽出した勝率レポートを出力する

## 5. 初回プロンプト例（Antigravity Agent Manager 用）
```text
GEMINI.md を読み込み、まず Phase 1 を実行してください。
1. scripts/fetch_nikkei225.py を実行して nikkei225.json を生成
2. ローカルHTTPサーバーで index.html を起動し、ブラウザで自動同期とチャート描画にエラーがないか確認
3. 問題があれば修正し、完了後に動作確認結果と次の Phase 2 の実装計画を提示してください。
```
