#!/usr/bin/env node

const DISCORD_API_BASE = "https://discord.com/api/v10";

const APPLICATION_ID = String(process.env.DISCORD_APPLICATION_ID || "").trim();
const BOT_TOKEN = String(process.env.DISCORD_BOT_TOKEN || "").trim();
const GUILD_ID = String(process.env.DISCORD_GUILD_ID || "").trim();

if (!APPLICATION_ID) {
  console.error("エラー: 環境変数 DISCORD_APPLICATION_ID を指定してください。");
  process.exit(1);
}
if (!BOT_TOKEN) {
  console.error("エラー: 環境変数 DISCORD_BOT_TOKEN を指定してください。");
  process.exit(1);
}

const command = {
  name: "code",
  type: 1, // CHAT_INPUT
  description: "録音用ワンタイムコードを発行してこのチャンネルに投稿します",
  options: [
    {
      name: "expires_hours",
      description: "有効期限（時間）。0 を指定すると無期限になります（既定: サーバー標準）",
      type: 4, // INTEGER
      required: false,
      min_value: 0,
      max_value: 720,
    },
    {
      name: "label",
      description: "コードのメモ（最大80文字）",
      type: 3, // STRING
      required: false,
      max_length: 80,
    },
    {
      name: "count",
      description: "発行件数（1〜10、既定: 1）",
      type: 4, // INTEGER
      required: false,
      min_value: 1,
      max_value: 10,
    },
  ],
};

const endpoint = GUILD_ID
  ? `${DISCORD_API_BASE}/applications/${encodeURIComponent(APPLICATION_ID)}/guilds/${encodeURIComponent(GUILD_ID)}/commands`
  : `${DISCORD_API_BASE}/applications/${encodeURIComponent(APPLICATION_ID)}/commands`;

const scopeLabel = GUILD_ID ? `Guild (${GUILD_ID})` : "Global";

async function main() {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bot ${BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    console.error(`登録失敗 (${scopeLabel}, HTTP ${res.status}):`, data || text);
    process.exit(1);
  }

  console.log(`登録成功 (${scopeLabel}): /${data?.name || "code"} (id: ${data?.id || "unknown"})`);
}

main().catch((err) => {
  console.error("登録処理中にエラーが発生しました:", err);
  process.exit(1);
});
