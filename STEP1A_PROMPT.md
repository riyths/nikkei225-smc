# Step 1A：土台整備（構造側）（Muse からの指示）

対象プロジェクト: 日経225 SMC ダッシュボード（このフォルダ）
前提資料: `GEMINI.md`（ドメインルール）、`INVENTORY.md`（棚卸し結果）、`DECISIONS.md`（Step 0 の決定事項・**必ず従うこと**）

今回は Step 1 の前半として「構造側」の整備を行う。SMC 検出ロジックの中身（検出条件・配点）には触らないこと（それは Step 1B でテスト整備と一緒に行う）。

## タスク

1. **ES Modules 分割（OPEN-5 決定）**
   - `index.html` の JS を `js/` 配下へ ES Modules として分割する（例: `js/smc_engine.js` 検出・スコア、`js/chart.js` 描画、`js/killzone.js` 時間帯、`js/main.js` 起動・UI 結線。構成は妥当なら任せる）。
   - ビルドツールは入れない。`<script type="module">` で読む。GitHub Pages とローカル HTTP サーバーで動作すること。
   - 分割後も画面の表示・数値・挙動が分割前と変わらないこと（回帰アンカー: pdLow=59,748.54、pwLow=59,279.14、11/30 Bullish FVG=58,738.02〜59,631.89、12/04 Bearish IR=60,704.12 が従来データで一致）。

2. **小物修正2件（INVENTORY PART-5 / PART-6）**
   - 基準時刻の固定文字列 `12:35 JST` 表示を解消し、データの `updated_at` 等の実時刻を表示する。
   - `localStorage` の自動取得 OFF 設定がリロードで復元されない問題を修正する。

3. **日経VI 表示の削除（OPEN-6 決定）**
   - ヘッダーの「日経VI: 35.88」固定表示を UI から削除する。

4. **場中未確定バー（OPEN-3 決定）**
   - `scripts/fetch_nikkei225.py`: 取得時刻が当日 15:30 JST 以前で当日バーが含まれる場合、そのバーに `provisional: true` を付ける（JSON 形式の変更は後方互換に：既存フィールドは変えない）。
   - UI: provisional な当日バーには「場中未確定」バッジを表示する。SMC 検出は確定足のみを対象にする（provisional バーを pd/pw や FVG 検出の入力から外す）。

5. **データ範囲の拡張（INVENTORY PART-4）**
   - 取得本数を 60 営業日から約500営業日（2年分）へ拡張する。チャートの初期表示は直近60本程度に絞り、全期間はズーム/スクロールで見られるようにする（表示本数と取得本数を分離）。

6. **データソース方針の明記（OPEN-1 決定）**
   - `scripts/fetch_nikkei225.py` の docstring と `README.md` に「Yahoo `^N225` が正式主系、J-Quants 分岐は休眠（スポット指数が無いため）」と明記する。J-Quants コード自体は削除しない。

7. **Killzone（OPEN-7 決定）**
   - DST は `America/New_York` の現在オフセットから自動判定する（手動の冬/夏固定をやめる）。
   - NY Killzone と London Close が重なる時間帯は両方を併記する。

## 制約

- SMC の検出条件・スコア配点（Liquidity ±35 / FVG・IR ±30 / P/D ±25 / HTF ±10）・「一石三鳥」判定には触らない。
- ドメインルール厳守：使う概念は Liquidity / FVG・IR / Premium・Discount・OTE のみ。MA・RSI・MACD 等を足さない。
- APIキー等をハードコードしない。GitHub への push はしない（コミットもしない。変更は作業ツリーに残す）。
- 既存テスト（`tests/test_fetch_nikkei225.py`）が壊れたら直し、provisional 付与と取得本数拡張についてテストを追加する。
- ローカル HTTP サーバー + Node モック等で、分割後のモジュール読み込み・描画・回帰アンカーを検証し、検証できた範囲とできなかった範囲を正直に報告する。

## 報告形式

日本語で：変更ファイル一覧、各タスクの完了/未完了、テスト結果、回帰アンカー照合結果、未検証事項、Step 1B への引き継ぎメモ。
