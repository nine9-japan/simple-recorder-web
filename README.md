# シンプル録音 Web版（GitHub Pages + ワンタイムコード利用許可システム）

**SimpleRecorder** を Web アプリとして **GitHub Pages で公開** できるようにし、さらに **1回限りの利用コード（ワンタイムコード）を発行して都度利用を許可するシステム** を組み合わせたプロジェクトです。

---

## 特長

- **GitHub Pages でそのまま公開可能（`docs/`）**: ビルド不要の静的サイト（HTML / CSS / JS）として構成。
- **120分録音への耐性**:
  - 48 kbps モノラル相当での圧縮録音（120分 ≒ 約 43 MB）
  - **10秒ごとの IndexedDB 自動退避**: 録音中にページが再読み込みされても、次回起動時に途中データから自動復元
  - **Screen Wake Lock + 省電力暗転オーバーレイ**: 120分録音中の画面自動スリープ抑制とバッテリー節約表示
  - **4 MiB チャンク分割アップロード**: Cloudflare Worker 経由で Google Drive v3 Resumable Upload へ分割送信するため、ブラウザの CORS / `308` 問題や GAS の 50 MB 制限を回避して大容量音声を安定送信
- **ワンタイムコードによる都度利用許可（Cloudflare Workers + D1）**:
  - 管理者が発行したコード（例：`K7M9-P3Q2-W8X4`）を 1 回入力すると、そのコードは即座に使用済みになり、**1 回の録音セッション（既定 4 時間以内・Google Drive 保存 1 回まで）** が許可されます。
  - 招待 URL（`?code=XXXX-XXXX-XXXX`）をコピーしてそのまま渡すこともできます。

---

## ファイル構成

```
simple-recorder-web/
├── docs/                       # GitHub Pages 公開用
│   ├── .nojekyll
│   ├── index.html              # 録音画面（コード認証ゲート付き）＋ 管理者コード発行画面
│   ├── style.css
│   └── app.js                  # 120分 IndexedDB チャンク録音 ＋ 4 MiB チャンクアップロード
├── worker/                     # Cloudflare Workers + D1（認証・コード管理・Drive中継）
│   ├── worker.js
│   ├── schema.sql
│   └── wrangler.toml
├── gas/                        # Google Drive Resumable セッション発行用 GAS
│   └── Code.gs
├── tests/
│   └── recorder-web.test.mjs   # Node.js 自動テスト一式
└── README.md
```

---

## セットアップ手順

### 1. Google Apps Script (`gas/Code.gs`) のデプロイ
1. [Google Apps Script](https://script.google.com/) でプロジェクトを開き、[gas/Code.gs](gas/Code.gs) を貼り付けて保存します。
2. 必要に応じてプロジェクトのプロパティ（スクリプト プロパティ）に `UPLOAD_TOKEN`（任意の秘密文字列）を設定すると、Cloudflare Worker 以外からの直接呼び出しをブロックできます。
3. 「**デプロイ**」→「**ウェブアプリ**」（実行：`自分`、アクセスできるユーザー：`全員`）としてデプロイし、発行された URL を控えます。

### 2. Cloudflare Workers & D1 の準備
1. D1 データベースを作成し、[worker/wrangler.toml](worker/wrangler.toml) の `database_id` を埋めます：
   ```bash
   cd worker
   npx wrangler d1 create simple-recorder-codes
   npx wrangler d1 execute simple-recorder-codes --remote --file=./schema.sql
   ```
2. 必要な Secrets を登録します：
   ```bash
   npx wrangler secret put ADMIN_SECRET            # 管理者画面で使う秘密パスワード
   npx wrangler secret put SESSION_SIGNING_SECRET  # セッション署名用のランダム文字列
   npx wrangler secret put GAS_URL                 # 手順1の GAS ウェブアプリ URL
   npx wrangler secret put GAS_UPLOAD_TOKEN        # GAS 側で UPLOAD_TOKEN を設定した場合のみ
   ```
3. [worker/wrangler.toml](worker/wrangler.toml) の `ALLOWED_ORIGIN` に GitHub Pages のオリジン（例：`https://nine9-japan.github.io`）を設定してデプロイします：
   ```bash
   npx wrangler deploy
   ```

### 3. GitHub Pages での公開
1. [docs/app.js](docs/app.js) 先頭の `FIXED_WORKER_URL` にデプロイした Worker の URL を設定します（未設定でも画面上から入力可能）。
2. GitHub リポジトリへプッシュし、**Settings → Pages** で **Branch: `main` / Folder: `/docs`** を設定すると公開されます。

---

## ワンタイムコードの発行と利用フロー

1. **管理者**：公開ページの「**コード発行・管理（管理者）**」タブ（または `?admin=1`）で `ADMIN_SECRET` を入力し、コードを発行して「**招待URLをコピー**」または「**コードをコピー**」で相手に渡します。
2. **利用者**：URL を開く（またはコードを入力して「**コードで認証**」）とコードが 1 回分消費され、「**録音開始**」が有効になります。
3. 録音停止後、Google Drive 自動保存が ON であればそのまま 4 MiB チャンクで Drive へアップロードされ、完了後にそのセッションのアップロード枠はロックされます。

---

## テスト・デバッグ

```bash
node --check worker/worker.js
node --check docs/app.js
node --test tests/recorder-web.test.mjs
```
