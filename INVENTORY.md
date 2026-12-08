# 未完成箇所の棚卸しレポート（日経225 SMC ダッシュボード）

- **作成日**: 2026-12-08
- **対象プロジェクト**: `/home/hatch/workspace/nikkei225-smc`
- **精読対象**: `GEMINI.md`、`README.md`、`index.html`、`scripts/fetch_nikkei225.py`、`tests/test_fetch_nikkei225.py`、`.github/workflows/update_nikkei225.yml`、`colab/export_nikkei225_gist.py`、`.gitignore`、`nikkei225.json`、`PHASE1_PROMPT.md`
- **前提ルール**: `yuki.world` ICT 一次情報ベース SMC（アルゴリズム基本3原則：Liquidity / FVG・Immediate Rebalance / Premium・Discount・OTE ＋ Time First / Killzone）に準拠し、MA・RSI・MACD 等の禁止指標は扱わない。

---

## サマリー（分類別件数）

| 分類 | 件数 | 影響度「高」 | 影響度「中」 | 影響度「低」 |
|---|---:|---:|---:|---:|
| ✅ 実装済み・動作確認済み | 4 | 0 | 0 | 4 |
| 🟡 実装済みだが未検証 | 5 | 2 | 2 | 1 |
| 🟠 部分実装・仮実装 | 7 | 4 | 3 | 0 |
| 🔴 未実装 | 7 | 4 | 3 | 0 |
| ❓ 仕様が曖昧で判断が要るもの | 7 | 2 | 3 | 2 |
| **合計** | **30** | **12** | **11** | **7** |

---

## 1. 分類別の一覧表

### ✅ 実装済み・動作確認済み（4件）

| ID | 項目 | 主な根拠 | 影響度 |
|---|---|---|---|
| DONE-1 | Yahoo Finance (`^N225`) からの日足OHLC取得と `nikkei225.json` 生成 | `scripts/fetch_nikkei225.py` L25-41, L139-173, L208-229 / `nikkei225.json` L1-427 | 低 |
| DONE-2 | データ取得スクリプトのモック単体テスト（4件全通過） | `tests/test_fetch_nikkei225.py` L35-155 | 低 |
| DONE-3 | `.gitignore` によるシークレット・キャッシュ除外設定 | `.gitignore` L1-25 | 低 |
| DONE-4 | GitHub Actions 定期更新ワークフロー定義の骨格 | `.github/workflows/update_nikkei225.yml` L1-37 | 低 |

### 🟡 実装済みだが未検証（5件）

| ID | 項目 | 主な根拠 | 影響度 |
|---|---|---|---|
| UNVER-1 | 実ブラウザでの描画・Canvas（HiDPI/リサイズ/ホバー）・Tailwind CDN 検証 | `index.html` L7-10, L244-246, L1084-1349, L1849-1863, L2003-2005 | **高** |
| UNVER-2 | J-Quants API 取得経路の実疎通（v1 実装・指数コード問題・v2 移行課題） | `scripts/fetch_nikkei225.py` L22, L44-136, L181-206 / `tests/test_fetch_nikkei225.py` L51-155 | **高** |
| UNVER-3 | Killzone 時間軸・24時間タイムライン・NG ガード・規律チェックリストの実画面検証 | `index.html` L402-472, L1620-1774, L1874-1909 | 中 |
| UNVER-4 | 手動データ取込（単日/一括/復元/コピー）とリモート自動同期の実ブラウザ検証 | `index.html` L475-533, L1912-2001, L2023-2144 | 中 |
| UNVER-5 | Google Colab → GitHub Gist 連携スニペットの実疎通検証 | `colab/export_nikkei225_gist.py` L1-54 / `README.md` L15-18 | 低 |

### 🟠 部分実装・仮実装（7件）

| ID | 項目 | 主な根拠 | 影響度 |
|---|---|---|---|
| PART-1 | `index.html` 内のハードコード値と検出ロジックの混在（60,704.12 等・文言・What-If・日経VI） | `index.html` L119, L218-220, L266-280, L874-875, L976-985, L1019-1043, L1429-1431, L1833-1842 | **高** |
| PART-2 | 特別 Liquidity（`pwHigh/pwLow`, `pmHigh/pmLow`）と P/D レンジ算出の簡易仮実装 | `index.html` L749-758, L871-877 | **高** |
| PART-3 | SMC 検出要素の描画・スコアリングの片側偏向（Bearish FVG・Bullish IR 等の未活用） | `index.html` L881-946, L1215-1259, L1425-1438 | **高** |
| PART-4 | データ取得範囲（現在 60 営業日）の不足（Phase 2/3 の SMC 判定に不足） | `scripts/fetch_nikkei225.py` L21, L74, L139 / `colab/export_nikkei225_gist.py` L19 / `nikkei225.json` | **高** |
| PART-5 | 基準時刻表示が固定文字列 `12:35 JST` のまま（Phase 1 小物①） | `index.html` L117, L1364-1366, L2095-2101 | 中 |
| PART-6 | `localStorage` の自動取得 OFF 設定がリロード時に復元されない（Phase 1 小物②） | `index.html` L628, L2128, L2136, L2153-2154 | 中 |
| PART-7 | GitHub Actions ワークフローでの環境変数・Secrets 連携欠落 | `.github/workflows/update_nikkei225.yml` L24-25 | 中 |

### 🔴 未実装（7件）

| ID | 項目 | 主な根拠 | 影響度 |
|---|---|---|---|
| TODO-1 | SMC 検出・スコア計算ロジックの単体テスト／回帰テスト | `GEMINI.md` L28 / `tests/` 配下に JS/SMC テスト無し | **高** |
| TODO-2 | GitHub 側の公開・運用セットアップ（初回コミット・push・Pages 有効化・Actions 初回手動実行） | `README.md` L9-13 / `PHASE1_PROMPT.md` L16 / ローカル `main` 未コミット・remote 未設定 | **高** |
| TODO-3 | 【Phase 2】日足 OHLC からの週足・月足 OHLC 自動集約モジュール | `GEMINI.md` L39 / `index.html`・`scripts/` 内に該当実装無し | **高** |
| TODO-4 | 【Phase 2】月足/週足 FVG・Immediate Rebalance の日足チャートオーバーレイ表示 | `GEMINI.md` L17, L39 / `index.html` L661-1349 | **高** |
| TODO-5 | 【Phase 2】チャート上部の時間足切替タブ（月足 / 週足 / 日足） | `GEMINI.md` L40 / `index.html` L214-231 | 中 |
| TODO-6 | 【Phase 3】過去検証（バックテスト）タブ（日次スコアと翌1〜5営業日騰落一致率・DD集計） | `GEMINI.md` L42-43 / `index.html` L97-114 | 中 |
| TODO-7 | 【Phase 3】シグナルログ機能＆「一石三鳥」成立日抽出・勝率レポート出力 | `GEMINI.md` L42, L44 / `index.html` L1036-1057 | 中 |

### ❓ 仕様が曖昧で判断が要るもの（7件）

| ID | 項目 | 主な根拠 | 影響度 |
|---|---|---|---|
| OPEN-1 | データソースの正式方針（Yahoo `^N225` 主系 vs J-Quants v2・代替銘柄の扱い） | `GEMINI.md` L34 / `scripts/fetch_nikkei225.py` L4-9, L81-82 | **高** |
| OPEN-2 | SMC バイアススコアの重み配分と「一石三鳥」成立条件の厳密定義 | `index.html` L880-996, L1036-1057 / `GEMINI.md` L39, L43-44 | **高** |
| OPEN-3 | 日中実行時の「場中未確定バー（当日足）」の扱い | `PHASE1_PROMPT.md` L13 / `nikkei225.json` L3, L419-425 | 中 |
| OPEN-4 | Phase 2 における「4時間足（4H）」のスコープ要否とデータ取得元 | `GEMINI.md` L38-40 | 中 |
| OPEN-5 | フロントエンド構成方針（単一 `index.html` 維持 vs ES Modules 分割） | `index.html`（2,172行単一ファイル） / `GEMINI.md` L28 | 中 |
| OPEN-6 | ヘッダーの「日経VI: 35.88」表示の扱い（削除するか別取得するか） | `index.html` L119 / `GEMINI.md` L15-20 | 低 |
| OPEN-7 | Killzone の夏時間（DST）自動判定と重複時間帯（NY × London Close）の表示仕様 | `index.html` L624, L1620-1672 | 低 |

---

## 2. 項目別の詳細

### ✅ 実装済み・動作確認済み

#### DONE-1: Yahoo Finance (`^N225`) からの日足OHLC取得と `nikkei225.json` 生成
- **根拠**: `scripts/fetch_nikkei225.py` L25-41（`normalize_bars`）、L139-173（`fetch_from_yahoo_n225`）、L208-229（`fetch_ohlc`, `main`）。生成済み `nikkei225.json` は 60 営業日（`2026-09-07`〜`2026-12-08`、`updated_at: "2026-12-08 09:41 JST"`）。Python 標準ライブラリのみで動作。
- **影響度**: 低
- **次にやるなら何をするか**: 取得期間の拡張（`PART-4`）および日中実行時の未確定バー方針（`OPEN-3`）に合わせて調整する。

#### DONE-2: データ取得スクリプトのモック単体テスト（4件全通過）
- **根拠**: `tests/test_fetch_nikkei225.py` L35-155（未設定時 Yahoo 経路、J-Quants `indices`＋ページネーション、`daily_quotes` 調整済み優先、HTTP 403 時のトークン非露出＋Yahoo フォールバック）。`python3 -m unittest discover -s tests -v` で 4/4 OK を確認済み。
- **影響度**: 低
- **次にやるなら何をするか**: J-Quants v2 対応や `DAYS_LIMIT` 変更時にテストケースを追随させる。

#### DONE-3: `.gitignore` によるシークレット・キャッシュ除外設定
- **根拠**: `.gitignore` L1-25（`.env`, `.env.*`, `!.env.example`, `__pycache__/`, `*.py[cod]` 等を除外、`nikkei225.json` は公開生成物として除外対象外であることを明記）。
- **影響度**: 低
- **次にやるなら何をするか**: Node ベースで SMC テストを導入する場合、必要に応じて `node_modules/` 等を追記する。

#### DONE-4: GitHub Actions 定期更新ワークフロー定義の骨格
- **根拠**: `.github/workflows/update_nikkei225.yml` L1-37（毎営業日 16:05 JST = `cron: '5 7 * * 1-5'`、`workflow_dispatch`、`permissions: contents: write`、Python 3.12 実行、`nikkei225.json` 差分コミット＆push）。
- **影響度**: 低（定義ファイル単体としては整備済み。実稼働は `TODO-2`、Secrets 連携は `PART-7` を参照）
- **次にやるなら何をするか**: GitHub へ push 後に `workflow_dispatch` で初回実行し、権限エラーや commit/push 失敗がないか確認する。

---

### 🟡 実装済みだが未検証

#### UNVER-1: 実ブラウザでの描画・Canvas（HiDPI/リサイズ/ホバー）・Tailwind CDN 検証
- **根拠**:
  - `index.html` L7-10: Tailwind CSS (`cdn.tailwindcss.com/3.4.17`)・Lucide Icons (`unpkg.com/lucide@0.460.0`)・Google Fonts を外部 CDN 経由で読み込む構成。
  - `index.html` L244-246, L1084-1349: `<canvas id="smcChartCanvas">` に `window.devicePixelRatio` を使った HiDPI スケーリングと SMC 構造描画を実装。
  - `index.html` L1849-1863: `mousemove` でクロスヘア描画とホバー OHLC 読み出しを更新するが、**マウス移動でインデックスが変わるたびに `renderAll()` を呼んで SMC 全解析＋全タブ DOM 再構築を行っている**（描画負荷・ちらつき懸念）。
  - `index.html` L2003-2005: `window.resize` で `renderAll()` を再実行。
  - Phase 1 では実ブラウザ（ヘッドレスブラウザ含む）での描画検証が未実施。
- **影響度**: **高**（`GEMINI.md` L27 の完了条件「コンソールエラー・描画崩れ・Canvasリサイズ挙動を検証」をまだ満たしていない）
- **次にやるなら何をするか**: Playwright または Headless Chrome でローカル HTTP サーバー上の `index.html` を開き、①コンソール/ネットワークエラー 0 件、②Tailwind/Lucide 描画、③HiDPI・リサイズ追従、④ホバー挙動と負荷（クロスヘアのみ軽量再描画へ分離検討）、⑤`./nikkei225.json` 自動同期と What-If スライダー動作を検証する。

#### UNVER-2: J-Quants API 取得経路の実疎通（v1 実装・指数コード問題・v2 移行課題）
- **根拠**: `scripts/fetch_nikkei225.py` L22, L44-136, L181-206、`tests/test_fetch_nikkei225.py` L51-155。コード上は J-Quants 分岐とフォールバックを実装しモックテストは通っているが、実 API との疎通確認は未実施。加えて構造的な課題が2点ある：
  1. **日経平均スポット指数は `/v1/indices` に存在しない**: デフォルトは `JQUANTS_TARGET_TYPE="indices"`, `JQUANTS_CODE="0000"`（L81-82, L183）だが、コード `0000` は TOPIX 相当であり、日経平均スポット指数そのものは J-Quants の指数エンドポイントで提供されていない。J-Quants で日経225系を扱う場合は `daily_quotes` 経由で連動 ETF（例: `13210`）を代替取得する等の割り切りが必要になる。
  2. **v1 リフレッシュトークン → v2 `x-api-key` 移行**: 現行実装は `JQUANTS_API_BASE="https://api.jquants.com/v1"` に対して `JQUANTS_REFRESH_TOKEN` をクエリ送信し `idToken` を取得する v1 認証方式（L44-66）。J-Quants API v2 では API キー（`x-api-key` ヘッダ）認証へ移行しており、v2 環境では現行コードのままでは認証できない。
- **影響度**: **高**（J-Quants を有効化しても期待する日経平均データが得られない／認証エラーで Yahoo フォールバックになり続ける）
- **次にやるなら何をするか**: まず `OPEN-1` でデータソース方針を確定し、J-Quants を継続採用する場合は v2（`x-api-key`＋v2 エンドポイント）対応および対象銘柄（ETF 代替時の価格スケール扱い含む）の設計を行ったうえで実キー疎通テストを行う。

#### UNVER-3: Killzone 時間軸・24時間タイムライン・NG ガード・規律チェックリストの実画面検証
- **根拠**: `index.html` L402-472（View 3 HTML）、L1620-1774（`getKillzones`, `updateClocksAndKillzones`, `renderNgGuard`, `renderChecklist`）、L1874-1909（DST 切替・方向選択・チェックリスト `localStorage` 保存）、L2162-2164（1秒インターバル更新）。実装は揃っているが実ブラウザ未検証。
- **影響度**: 中
- **次にやるなら何をするか**: 実ブラウザで View 3 を開き、JST/NY 時計の更新、24時間バーの日跨ぎ表示（NY/London Close）、DST 切替、ロング/ショート切替時の NG 警告、チェックリストの保存・復元を確認する。

#### UNVER-4: 手動データ取込（単日/一括/復元/コピー）とリモート自動同期の実ブラウザ検証
- **根拠**: `index.html` L475-533（View 4 HTML）、L1912-2001（単日追加・CSV/JSON 一括取込・初期データ復元・JSON クリップボードコピー）、L2023-2144（`parseOhlcPayload`, `fetchRemoteFeed`, `setupSyncEvents`）。
  - コード精読上の補足欠陥：`fetchRemoteFeed()`（L2087-2094）では `simPriceSlider` の `min`/`max` をデータ範囲に合わせて更新しているが、単日追加（L1926-1931）・一括取込（L1972-1977）・初期データ復元（L1985-1990）では `min`/`max` が更新されない。また単日追加は同日重複チェック・日付ソートなしで末尾 `push` のみ。
- **影響度**: 中
- **次にやるなら何をするか**: 実ブラウザで `./nikkei225.json` 自動同期と手動入力系を一通りテストし、スライダー範囲更新と重複日付排除・日付ソートを共通関数化する。

#### UNVER-5: Google Colab → GitHub Gist 連携スニペットの実疎通検証
- **根拠**: `colab/export_nikkei225_gist.py` L1-54、`README.md` L15-18。`df.tail(60)` を整形し GitHub Gist API へ `PATCH` 送信する処理が実装されているが、Colab 実環境・実 Gist・ダッシュボードからの Raw URL 読み込み（CORS 含む）は未検証。
- **影響度**: 低（方法A: GitHub Actions + Pages が推奨ルートであり、Colab 連携は任意経路）
- **次にやるなら何をするか**: 方法B を運用する場合のみ、テスト用 Gist への更新と `index.html` からの取得疎通を確認する。必要に応じ `df.tail(60)` の件数制限も `PART-4` に合わせて見直す。

---

### 🟠 部分実装・仮実装

#### PART-1: `index.html` 内のハードコード値と検出ロジックの混在（60,704.12 等・文言・What-If・日経VI）
- **根拠**: `analyzeSMC()`（`index.html` L661-878）では 3本足 Swing (BSL/SSL)・EQH/EQL・FVG・IR・P/D を動的に検出している一方、**スコアリング・KPI 表示・シナリオ文言・操作 UI に 2026-12-07 時点のスナップショット値が多数混在**している：
  1. **スコア計算への直接ハードコード**:
     - `index.html` L976-985（Component 4）: `curPrice < 60000`（「60,000円キリ番割れ」）および `curPrice >= 60704.12`（12/04 Bearish IR 固定値）で直接スコア分岐。検出済み `recentBearIr` を使っていない。
  2. **検出結果が無い／ある場合問わず固定値・固定日付が出る文言・フォールバック**:
     - `index.html` L1019: `dolSecondary` の名称に `'Bearish IR 60,704.12'` が直書き。
     - `index.html` L1026-1027: `recentBearIr ? recentBearIr.price : 60704.12`、`activeUnfilledBullFvg ? ... : 58738.02 / 59631.89` のフォールバックに加え、文中に `'11/20・11/25のEqual Low'` を直書き。
     - `index.html` L1031-1032: `58738.02` フォールバック、無効化ラインに `'11/20 pmLow'` を直書き。
     - `index.html` L1043: `sweptRecentBsl` 時に `'12/04に11/13 BSLをスイープ後反落。本日pdLowもスイープ済。'` と固定日付文言を出力。
     - `index.html` L1429: KPI 4 サブテキストに `'12/07高値 60,737.57 で均衡タッチ後に反落。'` と固定日付・価格を直書き。
     - `index.html` L1431: `recentBearIr` 不在時にも `60704.12` を表示。
  3. **静的 UI ラベル・What-If プリセット・固定指標**:
     - `index.html` L119: ヘッダーの `日経VI: 35.88` が完全固定（更新処理なし）。
     - `index.html` L218-220, L874-875: P/D セレクト `<option>` と `pdRanges` 名称が `'11月月足レンジ (63,615 → 56,437)'`、`'短期上昇波 (11/20 56,437 → 12/04 62,158)'`、`'前週レンジ (12/04 62,158 → 11/30 59,279)'` の固定文字列。
     - `index.html` L266-280, L1833-1842: What-If プリセットボタンの文言・スライダー目盛り・押下時の目標価格（`59150`, `58550`, `60850`）が 12/07 時点固定。`nikkei225.json`（12/08 終値 `58,950.39`）を同期すると実価格と矛盾する。
- **影響度**: **高**（日次自動更新で相場が動くたびにスコア誤判定と虚偽の日付・価格表示が発生する）
- **次にやるなら何をするか**: Component 4 から `60000` / `60704.12` の固定閾値を撤去して検出済み SMC 構造ベースに書き換え、シナリオ文言・KPI 4・P/D セレクト・What-If プリセット価格/ラベルをすべて `smc` 検出結果から動的生成する。

#### PART-2: 特別 Liquidity（`pwHigh/pwLow`, `pmHigh/pmLow`）と P/D レンジ算出の簡易仮実装
- **根拠**:
  - `index.html` L749-752: `pwHigh/pwLow` がカレンダー上の前週（月〜金）ではなく「末尾の直前 5 本 (`bars.slice(Math.max(0, n - 6), n - 1)`)」の簡易算出。火〜金曜のデータでは今週と先週が混在する。
  - `index.html` L754-758: `pmHigh/pmLow` が `bars.filter(b => b.date.slice(0, 7) !== lastYM)` となっている。初期データ（11月＋12月の24本）では偶然「前月（11月）」になるが、`nikkei225.json`（60営業日＝9月・10月・11月・12月）を読み込むと **9月〜11月の3ヶ月分すべてが混ざり、前月高安ではなくなる**。
  - `index.html` L871-872: 短期スイング P/D レンジが「直近10本高値・直近12本安値」の固定窓であり、3本足 Swing High/Low 起点ではない。
- **影響度**: **高**（60営業日以上の実データ同期時に `pmHigh/pmLow`・`pwHigh/pwLow` が破綻し、DOL・P/D・スコア全体が狂う）
- **次にやるなら何をするか**: 日付ベースで「前 ISO 週の全営業日」「前暦月（直近の `YYYY-MM !== lastYM` の最大月のみ）の全営業日」を正確に抽出するロジックへ改修する（`TODO-3` の週足・月足集約モジュールと共通化）。

#### PART-3: SMC 検出要素の描画・スコアリングの片側偏向（Bearish FVG・Bullish IR 等の未活用）
- **根拠**:
  - **Bullish IR の未使用**: `index.html` L806-822 で Bullish IR を検出し L884 で `recentBullIr` を抽出しているが、スコア計算（L921-929）・チャート描画（L1240-1259）・KPI 4（L1425-1434）では `recentBearIr` のみ使用し、`recentBullIr` は参照されていない。
  - **Bearish FVG の未使用**: `index.html` L882 で `activeUnfilledBearFvg` を抽出しているが、スコア計算（L930-944）・KPI 4（L1435-1438）・NG ガード（L1733-1749）では `activeUnfilledBullFvg` のみ使用している。
  - **Key Levels 描画の簡略化**: `index.html` L1216-1221 で `pdLow` と `pwHigh` の個別描画が省略され、`pdHigh` に固定ラベル `pdH/pwH`、`pmLow` に固定ラベル `pmLow / EQL` が貼られている（12/07 時点限定の仮実装）。
  - **Liquidity スコアの下落偏向**: `index.html` L887-916 に「直近 BSL スイープ→Sell シフト」「未消化 pwLow 吸引」はあるが、対称的な「直近 SSL スイープ→Buy シフト」「未消化 pwHigh 吸引」が欠けている。
- **影響度**: **高**（上昇トレンドや戻り売り局面でアルゴリズム3原則が対称的に機能しない）
- **次にやるなら何をするか**: Bullish / Bearish の FVG・IR・Liquidity スイープ・pd/pw/pm 6水準すべてを対称的に評価・描画・カード表示するよう `analyzeSMC()` と `drawChart()` を整理する。

#### PART-4: データ取得範囲（現在 60 営業日）の不足（Phase 2/3 の SMC 判定に不足）
- **根拠**: `scripts/fetch_nikkei225.py` L21（`DAYS_LIMIT = 60`）、L74（J-Quants `lookback_days = 180`）、L139（Yahoo `range_str = "6mo"`）、`colab/export_nikkei225_gist.py` L19（`df.tail(60)`）。現在の `nikkei225.json` は 60 営業日（`2026-09-07`〜`2026-12-08`、約3ヶ月分）。
- **SMC 判定への充足性評価**:
  - **現行の日足単体判定**: 直近の `pd/pw/pm` や短期 FVG/IR には一応足りるが、数ヶ月前の未消化日足 FVG や重要 Swing Liquidity は範囲外になる。
  - **Phase 2（週足・月足集約＋上位足 FVG/IR オーバーレイ）**: **不足**。月足 3本足 FVG / IR を検出して履歴を追うには最低 12〜24 ヶ月（約 250〜500 営業日）、週足でも 26〜52 週（130〜260 営業日）が必要。
  - **Phase 3（過去 1〜2 年分バックテスト）**: `GEMINI.md` L43 が「過去1〜2年分」を要件としており、60 営業日では**全く不足**（ウォームアップ込みで 500 営業日前後が必要）。
- **影響度**: **高**（Phase 2・Phase 3 の前提データ量が不足している）
- **次にやるなら何をするか**: Yahoo 取得レンジを `2y`（または `5y`）、`DAYS_LIMIT` デフォルトを `500`（約2年分）へ拡張し、`index.html` の日足チャート表示本数（例: デフォルト直近 60 本表示＋表示期間切替）と JSON 保持本数を分離する。

#### PART-5: 基準時刻表示が固定文字列 `12:35 JST` のまま（Phase 1 小物①）
- **根拠**: `index.html` L117（初期 HTML: `2026-12-07 12:35 JST`）、L1364-1366（`renderAll()` 内で非シミュレーション時に常に `` `${last.date} 12:35 JST` `` を代入）。`fetchRemoteFeed()` は `nikkei225.json` の `updated_at` を `state.lastSyncText` と `syncLastAt` に設定している（L2095-2101）が、ヘッダーの `dataAsOfLabel` に反映していない。
- **影響度**: 中（実データの更新時刻を誤認させる）
- **次にやるなら何をするか**: `state.lastSyncText` が存在する場合はそれを `dataAsOfLabel` に表示し、初期データ使用時のみ `2026-12-07 12:35 JST (初期データ)` 等と区別表示する。

#### PART-6: `localStorage` の自動取得 OFF 設定がリロード時に復元されない（Phase 1 小物②）
- **根拠**: `index.html` L628（`state.autoFetch: true`）、L2128・L2136（OFF 時に `'0'` を保存）、L2153-2154（読み込み時が `if (savedAuto === '1') state.autoFetch = true;` のみで `'0'` を処理していない）。OFF にしてもページリロード時に `true` に戻り自動取得が走ってしまう。
- **影響度**: 中（ユーザー設定が反映されず、手動検証時の妨げになる）
- **次にやるなら何をするか**: L2154 を `if (savedAuto !== null) state.autoFetch = savedAuto === '1';` に修正する。

#### PART-7: GitHub Actions ワークフローでの環境変数・Secrets 連携欠落
- **根拠**: `.github/workflows/update_nikkei225.yml` L24-25 は `python3 scripts/fetch_nikkei225.py` を `env:` 指定なしで実行している。`JQUANTS_REFRESH_TOKEN`（将来は v2 API キー）や `DAYS_LIMIT` を GitHub Secrets / Variables から渡す定義が無い。
- **影響度**: 中（Yahoo Finance のみなら動作するが、J-Quants 利用や `DAYS_LIMIT` 調整をワークフローから制御できない）
- **次にやるなら何をするか**: `OPEN-1` 確定後、必要な環境変数を `env:` で渡す設定をワークフローに追加する。

---

### 🔴 未実装

#### TODO-1: SMC 検出・スコア計算ロジックの単体テスト／回帰テスト
- **根拠**: `GEMINI.md` L28 に「スコア計算やSMC検出ロジックを変更した場合は、PythonまたはNodeの単体テストを追加・実行し、既知の実データ（2026-11-02〜2026-12-07）で `pdLow` / `pwLow` / `11/30 Bullish FVG` / `12/04 Bearish IR (60,704.12)` が正しく検出されることを回帰テストで確認する」と明記されているが、`tests/` 配下にはデータ取得テスト（`test_fetch_nikkei225.py`）しか存在しない。
- **影響度**: **高**（今後のハードコード除去・Phase 2/3 改修で既存 SMC 検出が壊れても自動検知できない）
- **次にやるなら何をするか**: `analyzeSMC()` をテスト可能な単位へ整理し（`OPEN-5` 参照）、2026-11-02〜2026-12-07 実データでの期待値（`pdLow=59,748.54`, `pwLow=59,279.14`, `11/30 Bullish FVG=58,738.02〜59,631.89`, `12/04 Bearish IR=60,704.12` 等）を検証する自動回帰テストを作成する。

#### TODO-2: GitHub 側の公開・運用セットアップ（初回コミット・push・Pages 有効化・Actions 初回手動実行）
- **根拠**: ローカル環境は `git init`（`main` ブランチ）およびステージングまで実施済みだが、初回コミット未作成・remote 未設定の状態。`README.md` L9-13 および `PHASE1_PROMPT.md` L16 のとおり、GitHub リポジトリへの push・Settings → Pages 有効化・Actions の初回手動実行（`Run workflow`）は未実施。
- **影響度**: **高**（毎営業日 16:05 JST の自動更新と GitHub Pages 公開がまだ稼働していない）
- **次にやるなら何をするか**: ユーザー側で初回コミット・remote 追加・GitHub リポジトリへの push を行い、Pages（`main` / `/ (root)`）を有効化し、Actions の `Update Nikkei 225 OHLC for SMC Dashboard` を手動実行して公開 URL での動作を確認する。

#### TODO-3: 【Phase 2】日足 OHLC からの週足・月足 OHLC 自動集約モジュール
- **根拠**: `GEMINI.md` L39。`index.html`・`scripts/` のいずれにも、日足バーから週足（月〜金）・月足（`YYYY-MM`）の OHLC を集約する実装は存在しない。
- **影響度**: **高**（Phase 2 の上位足オーバーレイ・時間足切替・正確な `pw`/`pm` 算出の共通基盤）
- **次にやるなら何をするか**: 日足配列を ISO 週単位・月単位で集約し `{ period, startDate, endDate, o, h, l, c, isComplete }` を生成する純粋関数を実装し、祝日欠損週・月跨ぎの単体テストを追加する。

#### TODO-4: 【Phase 2】月足/週足 FVG・Immediate Rebalance の日足チャートオーバーレイ表示
- **根拠**: `GEMINI.md` L17, L39。現状の `analyzeSMC()`・`drawChart()`（`index.html` L661-1349）は日足のみ対象。KPI 4 の `上位足支配`（L202-203, L1436-1437）も実際は日足 FVG を表示しているだけで、月足・週足の FVG / IR の検出・オーバーレイ描画・スコア反映は未実装。
- **影響度**: **高**（「上位足が下位足を支配する原則」の完全実装に直結）
- **次にやるなら何をするか**: `TODO-3` で集約した月足・週足に 3本足 FVG / IR 検出を適用し、日足チャートへのオーバーレイ描画（レイヤートグル追加）、スキャナー表示、バイアススコア重み付けを実装する。

#### TODO-5: 【Phase 2】チャート上部の時間足切替タブ（月足 / 週足 / 日足）
- **根拠**: `GEMINI.md` L40、`index.html` L214-231。チャート操作バーに時間足切替タブは存在しない。
- **影響度**: 中
- **次にやるなら何をするか**: チャートヘッダーに `月足 / 週足 / 日足` タブを追加し、選択時間足に応じたローソク足・SMC 要素描画・X軸ラベル書式・ホバー読み出しを実装する。

#### TODO-6: 【Phase 3】過去検証（バックテスト）タブ（日次スコアと翌1〜5営業日騰落一致率・DD集計）
- **根拠**: `GEMINI.md` L42-43、`index.html` L97-114（現行は 4 タブのみで検証タブ無し）。
- **影響度**: 中
- **次にやるなら何をするか**: 1〜2年分のデータとハードコード除去・スコア仕様確定（`OPEN-2`）を前提に、各営業日 `t` 時点で `bars[0..t]` のみを使用する先読みリーク防止型バックテスト計算と、翌 1〜5 営業日騰落一致率・最大ドローダウンを集計表示する検証タブを実装する。

#### TODO-7: 【Phase 3】シグナルログ機能＆「一石三鳥」成立日抽出・勝率レポート出力
- **根拠**: `GEMINI.md` L42, L44。現行の「一石三鳥」表示（`index.html` L1036-1057）は最新 1 時点のチェック表示のみで、過去成立日のログ保存・一覧表示・勝率レポート出力は未実装。
- **影響度**: 中
- **次にやるなら何をするか**: バックテストエンジン上で「Liquidity スイープ＋FVG/IR 接触＋P/D 整合」の 3 条件同時成立日を抽出し、成立日ログテーブル・勝率/平均損益レポート・CSV/JSON エクスポートを実装する。

---

### ❓ 仕様が曖昧で判断が要るもの

#### OPEN-1: データソースの正式方針（Yahoo `^N225` 主系 vs J-Quants v2・代替銘柄の扱い）
- **根拠**: `GEMINI.md` L34、`scripts/fetch_nikkei225.py` L4-9, L81-82。J-Quants `/v1/indices` に日経平均スポット指数が無い点、v1→v2（`x-api-key`）移行の点から、①Yahoo Finance (`^N225`) を正式主系として J-Quants 分岐を廃止/縮小するか、②J-Quants v2 へ移行して日経225連動 ETF（`13210` 等）を扱うか（その場合、指数 6 万円台との価格差・初期データとの整合をどうするか）が未定義。
- **影響度**: **高**
- **次にやるなら何をするか**: 運用方針を 1 つに決定し、ドキュメント・スクリプト・GitHub Actions をその方針に統一する。

#### OPEN-2: SMC バイアススコアの重み配分と「一石三鳥」成立条件の厳密定義
- **根拠**: `index.html` L880-996, L1036-1057、`GEMINI.md` L39, L43-44。現状の配点（Liquidity ±35 / FVG・IR ±30 / P/D ±25 / HTF構造 ±10）や、コンフルエンス判定の `activePd.pct >= 45`（L1053：50% Equilibrium ではなく 45%）は 12/07 時点の暫定実装。Phase 2 で月足・週足 FVG/IR を統合する際の配点ルール、および Phase 3 で「一石三鳥成立日」を機械判定するための厳密条件（スイープ後何営業日まで有効とするか、FVG 接触の定義、P/D 基準レンジの選び方）が未確定。
- **影響度**: **高**
- **次にやるなら何をするか**: ドメインルール（アルゴリズム基本3原則のみ）に基づき、スコア算出式と「一石三鳥」判定条件を明文化したうえで、ロジック改修とバックテストに進む。

#### OPEN-3: 日中実行時の「場中未確定バー（当日足）」の扱い
- **根拠**: `PHASE1_PROMPT.md` L13、`nikkei225.json` L3, L419-425（09:41 JST 実行時に当日 `2026-12-08` の場中未確定バーが末尾に含まれる）。一方、日足 SMC（特に `pdHigh/pdLow`・3本足 FVG/IR）は確定足を前提にする場合と場中リアルタイム評価をする場合で結果が異なる。
- **影響度**: 中
- **次にやるなら何をするか**: 「15:30 JST 以前の当日バーは取得側で除外（または `provisional: true` フラグ付与）」するか、「場中足も表示しつつ UI に『場中未確定』バッジを出す」かを決める。

#### OPEN-4: Phase 2 における「4時間足（4H）」のスコープ要否とデータ取得元
- **根拠**: `GEMINI.md` L38 の見出しは「マルチタイムフレーム（週足・月足・4時間足）拡張」だが、具体的なタスク（L39-40）は「週足・月足集約」「月足/週足 FVG・IR オーバーレイ」「月足 / 週足 / 日足タブ」のみで 4 時間足の記載が無い。日足 `nikkei225.json` からは 4 時間足は生成不可。
- **影響度**: 中
- **次にやるなら何をするか**: Phase 2 は日足集約で完結する「月足・週足・日足」にスコープを絞るか、別フィード（イントラデイ取得）を導入して 4 時間足まで対応するかを判断する。

#### OPEN-5: フロントエンド構成方針（単一 `index.html` 維持 vs ES Modules 分割）
- **根拠**: 現行 `index.html` は 2,172 行の単一ファイル。Phase 2/3 を追加すると 3,500〜4,000 行超に肥大化し、`GEMINI.md` L28 の単体テスト要件も満たしにくくなる。一方、GitHub Pages / ローカル HTTP サーバー前提ならビルドツール不要で `<script type="module">` による `js/` 分割が可能（ただし `file://` 直接開きは不可）。
- **影響度**: 中
- **次にやるなら何をするか**: `js/smc_engine.js`・`js/mtf.js`・`js/backtest.js` 等へ ES Modules 分割して Node `node --test` と共有する方針を採るか、単一 HTML 維持（テスト時のみ抽出）にするかを決める。

#### OPEN-6: ヘッダーの「日経VI: 35.88」表示の扱い（削除するか別取得するか）
- **根拠**: `index.html` L119 に固定値 `35.88` がハードコードされている。`GEMINI.md` L15-20 のドメインルール（アルゴリズム3原則＋時間のみ）にも含まれていない。
- **影響度**: 低
- **次にやるなら何をするか**: 誤認防止のため UI から削除するか、参考指標として取得元を用意するかを決める。

#### OPEN-7: Killzone の夏時間（DST）自動判定と重複時間帯（NY × London Close）の表示仕様
- **根拠**: `index.html` L624（初期値 `'winter'` 固定・保存なし）、L1639-1651・L1669（NY Killzone `07:00-11:00 NY` と London Close `10:00-12:00 NY` が 1 時間重複しており、`find()` が先頭の NY Killzone のみ返す）。
- **影響度**: 低
- **次にやるなら何をするか**: `America/New_York` の現在オフセットから夏/冬時間を自動初期判定するか、重複時間帯は両 Killzone を併記するかを決める。

---

## 3. 推奨する実装順序

Phase 2 に入る前に「バグ・ハードコード・テスト不在・データ量不足」を解消しておかないと、上位足オーバーレイやバックテストが誤った土台の上に積み上がってしまう。以下の順序を推奨する。

### Step 0: 着手前の仕様判断（ドキュメント合意）
1. **`OPEN-1`（データソース方針）**: Yahoo `^N225` を正式主系にするか、J-Quants v2 + 代替銘柄を併用するか確定する。
2. **`OPEN-4`（4時間足スコープ）**: Phase 2 を「月足 / 週足 / 日足」に絞るか決定する。
3. **`OPEN-5`（モジュール分割方針）**: ビルド不要の ES Modules 分割（`js/`）へ移行するか決定する。
4. **`OPEN-2`（スコア配点・一石三鳥定義）**・**`OPEN-3`（場中未確定バー扱い）**・**`OPEN-6`（日経VI表示）** の方針を確定する。

### Step 1: Phase 2 に入る前に片付けるべきもの（品質固定・土台整備）
1. **小物不具合2件の修正**（`PART-5`: `12:35 JST` 固定表示の解消、`PART-6`: `localStorage` 自動取得 OFF 復元修正）＋ `OPEN-6`（日経VI 固定値の削除/対応）。
2. **実ブラウザでの初回検証**（`UNVER-1`, `UNVER-3`, `UNVER-4`）: Playwright / Headless Chrome で Tailwind CDN・Canvas HiDPI/リサイズ・ホバー挙動（`mousemove` 毎の全再計算の軽量化含む）・自動同期・手動取込を検証。
3. **SMC ロジックの回帰テスト整備**（`TODO-1`）: 既知実データ（2026-11-02〜2026-12-07）で `pdLow` / `pwLow` / `11/30 Bullish FVG` / `12/04 Bearish IR (60,704.12)` の検出を固定する自動テストを作成（以降のリファクタリングの安全網）。
4. **ハードコード撤去・`pw/pm` 算出修正・Bull/Bear 対称化**（`PART-1`, `PART-2`, `PART-3`）: 12/07 時点固定値（`60,704.12`, `60,000`, 固定日付、What-If プリセット等）を完全動的化し、暦週/暦月ベースの `pw`/`pm` 算出および Bullish/Bearish 対称評価・描画へ改修。
5. **データ取得範囲の拡張＆取得基盤整備**（`PART-4`, `UNVER-2`, `PART-7`）: `DAYS_LIMIT` を 60 営業日 → 約 500 営業日（2年分）へ拡張（チャート初期表示本数は直近 60 本等に分離）。`OPEN-1` の決定に従い J-Quants v2 対応または整理、Actions の `env:` 設定を実施。
6. **GitHub 公開と自動更新の本番疎通**（`TODO-2`）: 初回コミット・push・GitHub Pages 有効化・Actions 初回手動実行で毎営業日自動更新を稼働させる（※Step 1-2 完了時点で先行公開してもよい）。

### Step 2: Phase 2（マルチタイムフレーム拡張）
1. **週足・月足 OHLC 集約モジュールの実装＋単体テスト**（`TODO-3`）: 日足からの自動集約を実装し、`PART-2` の `pw`/`pm` 算出もこのモジュールへ統合。
2. **月足/週足 FVG・IR 検出＆日足チャートオーバーレイ実装**（`TODO-4`）: 上位足 FVG / IR のレイヤートグル・日足オーバーレイ描画・スキャナー統合・上位足支配スコア（`OPEN-2` 準拠）を実装。
3. **時間足切替タブ（月足 / 週足 / 日足）の追加＋ブラウザ＆回帰テスト検証**（`TODO-5`）。

### Step 3: Phase 3（過去検証・バックテスト＆シグナルログ）
1. **バックテストエンジン＆検証タブ UI 実装**（`TODO-6`）: 2年分データに対し先読みリークなしで日次バイアススコアと翌 1〜5 営業日騰落一致率・最大ドローダウンを集計・可視化。
2. **「一石三鳥」成立日抽出・シグナルログ＆勝率レポート実装**（`TODO-7`）: 3原則コンフルエンス成立日一覧・勝率統計・エクスポート機能を追加し、実ブラウザ＋単体テストで最終検証。
3. **任意タスク**: Colab/Gist 実疎通検証（`UNVER-5`）、Killzone DST 自動判定・重複時間帯表示（`OPEN-7`）。
