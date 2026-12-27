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
- **Discord 連携（任意）**:
  - コード発行時（Web 管理画面・Discord `/code` コマンド双方）に指定チャンネルへ 1 件 1 メッセージで自動投稿し、認証（使用）・失効・有効期限切れ時に自動削除します。
  - 指定チャンネル（`DISCORD_ISSUE_CHANNEL_ID`）のみ、管理パスワード不要で `/code` コマンドから発行できます。

---

## ファイル構成

```
simple-recorder-web/
├── docs/                       # GitHub Pages 公開用
│   ├── .nojekyll
│   ├── index.html              # 録音画面（コード認証ゲート付き）＋ 管理者コード発行画面
│   ├── style.css
│   └── app.js                  # 120分 IndexedDB チャンク録音 ＋ 4 MiB チャンクアップロード
├── worker/                     # Cloudflare Workers + D1（認証・コード管理・Drive中継・Discord連携）
│   ├── worker.js
│   ├── discord.js              # Discord Bot API / Interactions / 自動削除処理
│   ├── schema.sql              # 新規構築用 D1 スキーマ
│   ├── migrations/
│   │   └── 0001_add_discord_columns.sql  # 既存 D1 用マイグレーション
│   ├── scripts/
│   │   └── register-discord-commands.mjs # `/code` スラッシュコマンド登録スクリプト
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

## Discord 連携（自動投稿・自動消去・`/code` 発行）

### 機能概要

- **自動投稿**: ワンタイムコード生成時（Web 管理画面・Discord `/code` コマンド双方）に、指定した Discord チャンネルへ **コード本体・招待 URL・有効期限** を **1 件 1 メッセージ** で自動投稿します。
- **自動消去**: コードが **使用（認証）されたとき**、**管理者が失効したとき**、または **有効期限切れになったとき**（Cloudflare Cron Triggers による毎分回収）に、該当する Discord 投稿を自動で削除します。
- **特定チャンネル限定のパスワードなし発行**: `DISCORD_ISSUE_CHANNEL_ID` で指定したチャンネル内でのみ、管理パスワード（`ADMIN_SECRET`）なしで `/code` スラッシュコマンドからワンタイムコードを発行できます。それ以外のチャンネルからの実行は拒否され、Web 管理画面は従来通り `ADMIN_SECRET` が必須です。

### 1. Discord Bot セットアップ手順

1. [Discord Developer Portal](https://discord.com/developers/applications) で新しい **Application** を作成し、**Bot** タブで Bot を追加します。
2. 以下の 3 つの値を控えます：
   - **Application ID**（General Information）
   - **Public Key**（General Information）
   - **Bot Token**（Bot → Reset Token）
3. **OAuth2 → URL Generator** で以下のスコープ・権限を選択し、生成された URL から対象サーバーへ Bot を招待します：
   - **Scopes**: `bot`, `applications.commands`
   - **Bot Permissions（必要チャンネル権限）**: `View Channel`, `Send Messages`, `Manage Messages`
4. **General Information → Interactions Endpoint URL** に以下を設定して保存します（先に後述の Worker Secrets 設定・デプロイを済ませてください）：
   ```
   https://<your-worker>.workers.dev/api/discord/interactions
   ```

### 2. Cloudflare D1 マイグレーション手順

- **新規構築の場合**: `worker/schema.sql` に Discord 連携用カラムとインデックスが含まれています。
  ```bash
  cd worker
  npx wrangler d1 execute simple-recorder-codes --remote --file=./schema.sql
  ```
- **既存 DB 更新の場合**: 以下のマイグレーションを実行して `discord_channel_id` / `discord_message_id` / `discord_deleted_at` カラムとインデックスを追加します。
  ```bash
  cd worker
  npx wrangler d1 execute simple-recorder-codes --remote --file=./migrations/0001_add_discord_columns.sql
  ```

### 3. Cloudflare Workers Secrets / Vars・Cron 設定

1. Secrets を登録します（`worker/` ディレクトリで実行）：
   ```bash
   npx wrangler secret put DISCORD_BOT_TOKEN   # Discord Developer Portal の Bot Token
   npx wrangler secret put DISCORD_PUBLIC_KEY  # Discord Developer Portal の Public Key
   ```
2. [worker/wrangler.toml](worker/wrangler.toml) の `[vars]` を設定します：

   | 変数名 | 説明 |
   | --- | --- |
   | `DISCORD_ISSUE_CHANNEL_ID` | `/code` コマンドによるパスワードなし発行を許可するチャンネル ID（カンマ区切りで複数指定可） |
   | `DISCORD_NOTIFY_CHANNEL_ID` | Web 管理画面から発行したコードの自動投稿先チャンネル ID（省略時は `DISCORD_ISSUE_CHANNEL_ID` の先頭を使用） |
   | `PUBLIC_APP_URL` | 招待 URL のベース URL（例：`https://nine9-japan.github.io/simple-recorder-web/`） |

3. **Cron Triggers による自動回収**:
   - `worker/wrangler.toml` の `[triggers]` に `crons = ["* * * * *"]` が設定されています。
   - 毎分のスケジュール実行により、**有効期限切れになったコードの投稿** や **認証時・失効時に一時的なエラー等で削除し損ねた投稿のリトライ** が自動的に回収・削除されます。
4. 設定後、`npx wrangler deploy` で Worker をデプロイし、Discord Developer Portal の Interactions Endpoint URL を保存します。

### 4. スラッシュコマンド `/code` 登録手順

リポジトリルートで以下のコマンドを実行し、`/code` コマンドを Discord に登録します（Node.js 標準機能のみ、追加パッケージ不要）：

```bash
DISCORD_APPLICATION_ID=<Application ID> \
DISCORD_BOT_TOKEN=<Bot Token> \
DISCORD_GUILD_ID=<対象サーバーID> \
node worker/scripts/register-discord-commands.mjs
```

> `DISCORD_GUILD_ID` を指定すると対象サーバーへ即時に反映されます（省略すると Global コマンドとして登録されます）。

#### `/code` のオプション一覧

| オプション名 | 型 | 必須 | 範囲・制約 | 説明 |
| --- | --- | --- | --- | --- |
| `expires_hours` | 整数 (`INTEGER`) | 任意 | `0`〜`720`（`0` は無期限） | 有効期限（時間）。省略時は既定の TTL を使用 |
| `label` | 文字列 (`STRING`) | 任意 | 最大 80 文字 | 用途などのメモ |
| `count` | 整数 (`INTEGER`) | 任意 | `1`〜`10`（既定 `1`） | 発行枚数（1 枚につき 1 メッセージ投稿） |

> `/code` 実行時のコマンド応答自体は本人だけに見える ephemeral メッセージで結果のみ返し、コード本体はチャンネル投稿側だけに配置します。これにより、使用済み・失効・期限切れ時に確実にチャンネルから消去されます。

---

## テスト・デバッグ

```bash
node --check worker/worker.js
node --check worker/discord.js
node --check worker/scripts/register-discord-commands.mjs
node --check docs/app.js
node --test tests/recorder-web.test.mjs
```
