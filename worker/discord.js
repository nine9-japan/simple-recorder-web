export const DISCORD_API_BASE = "https://discord.com/api/v10";
const EPHEMERAL_FLAG = 64;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MAX_EXPIRES_HOURS = 720;
const MAX_COUNT = 10;
const MAX_LABEL_LENGTH = 80;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatJstDateTime(ms) {
  if (ms === null || ms === undefined) return "無期限";
  const num = Number(ms);
  if (!Number.isFinite(num)) return "無期限";
  const d = new Date(num + JST_OFFSET_MS);
  return `${d.getUTCFullYear()}/${pad2(d.getUTCMonth() + 1)}/${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} JST`;
}

function hexToBytes(hex, expectedBytes) {
  const clean = String(hex || "").trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    return null;
  }
  const byteLength = clean.length / 2;
  if (expectedBytes !== undefined && byteLength !== expectedBytes) {
    return null;
  }
  const out = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function ephemeralResponse(content) {
  return jsonResponse({
    type: 4,
    data: {
      flags: EPHEMERAL_FLAG,
      content: String(content || ""),
    },
  });
}

function buildInviteUrl(appUrl, code) {
  const rawBase = String(appUrl || "").trim();
  if (!rawBase) return "";
  try {
    const parsed = new URL(rawBase);
    parsed.searchParams.set("code", code);
    return parsed.toString();
  } catch {
    const sep = rawBase.includes("?") ? "&" : "?";
    return `${rawBase}${sep}code=${encodeURIComponent(code)}`;
  }
}

function extractIssuerName(interaction) {
  const name =
    interaction?.member?.nick ||
    interaction?.member?.user?.global_name ||
    interaction?.member?.user?.username ||
    interaction?.user?.global_name ||
    interaction?.user?.username ||
    "";
  return String(name).trim();
}

function parseOptionMap(options) {
  const map = new Map();
  if (!Array.isArray(options)) return map;
  for (const opt of options) {
    if (opt && typeof opt.name === "string") {
      map.set(opt.name, opt.value);
    }
  }
  return map;
}

export function parseAllowedChannelIds(rawValue) {
  const seen = new Set();
  const out = [];
  for (const part of String(rawValue || "").split(/[\s,]+/)) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function getNotifyChannelId(env) {
  const explicit = String(env?.DISCORD_NOTIFY_CHANNEL_ID || "").trim();
  if (explicit) return explicit;
  return parseAllowedChannelIds(env?.DISCORD_ISSUE_CHANNEL_ID)[0] || null;
}

export function isDiscordBotConfigured(env) {
  return Boolean(String(env?.DISCORD_BOT_TOKEN || "").trim());
}

export async function verifyDiscordRequest({ publicKeyHex, signatureHex, timestamp, rawBody }) {
  try {
    const pubKeyBytes = hexToBytes(publicKeyHex, 32);
    const sigBytes = hexToBytes(signatureHex, 64);
    const ts = String(timestamp || "");
    if (!pubKeyBytes || !sigBytes || !ts) {
      return false;
    }

    const tsBytes = new TextEncoder().encode(ts);
    let bodyBytes;
    if (rawBody instanceof Uint8Array) {
      bodyBytes = rawBody;
    } else if (rawBody instanceof ArrayBuffer) {
      bodyBytes = new Uint8Array(rawBody);
    } else {
      bodyBytes = new TextEncoder().encode(String(rawBody ?? ""));
    }

    const message = new Uint8Array(tsBytes.length + bodyBytes.length);
    message.set(tsBytes, 0);
    message.set(bodyBytes, tsBytes.length);

    const key = await crypto.subtle.importKey(
      "raw",
      pubKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify({ name: "Ed25519" }, key, sigBytes, message);
  } catch {
    return false;
  }
}

export function formatCodeDiscordMessage({ code, expiresAt, label, appUrl, source }) {
  const safeCode = String(code || "").trim();
  const safeLabel = String(label || "").trim();
  const safeSource = String(source || "").trim();
  const lines = [
    "**録音用ワンタイムコードを発行しました**",
    `コード: \`${safeCode}\``,
    `有効期限: ${formatJstDateTime(expiresAt)}`,
  ];

  if (safeLabel) {
    lines.push(`メモ: ${safeLabel}`);
  }
  if (safeSource) {
    lines.push(`発行元: ${safeSource}`);
  }

  const inviteUrl = buildInviteUrl(appUrl, safeCode);
  if (inviteUrl) {
    lines.push(`招待URL: ${inviteUrl}`);
  }

  lines.push("※使用済み・失効・期限切れ時にこのメッセージは自動削除されます。");
  return lines.join("\n");
}

export async function postCodeToDiscord(
  env,
  { channelId, code, expiresAt, label, appUrl, source, fetchImpl }
) {
  const safeChannelId = String(channelId || "").trim();
  const token = String(env?.DISCORD_BOT_TOKEN || "").trim();
  if (!token) {
    return {
      ok: false,
      channelId: safeChannelId,
      messageId: null,
      status: 0,
      error: "DISCORD_BOT_TOKEN が設定されていません。",
    };
  }
  if (!safeChannelId) {
    return {
      ok: false,
      channelId: "",
      messageId: null,
      status: 0,
      error: "Discord 送信先チャンネルIDが指定されていません。",
    };
  }

  const fetcher = fetchImpl || globalThis.fetch;
  const content = formatCodeDiscordMessage({ code, expiresAt, label, appUrl, source });

  try {
    const res = await fetcher(
      `${DISCORD_API_BASE}/channels/${encodeURIComponent(safeChannelId)}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          content,
          allowed_mentions: { parse: [] },
        }),
      }
    );

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      return {
        ok: false,
        channelId: safeChannelId,
        messageId: null,
        status: res.status,
        error: data?.message || `Discord API エラー (HTTP ${res.status})`,
      };
    }

    const messageId = data?.id ? String(data.id) : null;
    return {
      ok: true,
      channelId: safeChannelId,
      messageId,
      status: res.status,
    };
  } catch (err) {
    return {
      ok: false,
      channelId: safeChannelId,
      messageId: null,
      status: 0,
      error: err?.message || "Discord への送信中にネットワークエラーが発生しました。",
    };
  }
}

export async function deleteDiscordMessage(env, { channelId, messageId, fetchImpl }) {
  const safeChannelId = String(channelId || "").trim();
  const safeMessageId = String(messageId || "").trim();
  const token = String(env?.DISCORD_BOT_TOKEN || "").trim();

  if (!token) {
    return {
      ok: false,
      alreadyDeleted: false,
      status: 0,
      error: "DISCORD_BOT_TOKEN が設定されていません。",
    };
  }
  if (!safeChannelId || !safeMessageId) {
    return {
      ok: false,
      alreadyDeleted: false,
      status: 0,
      error: "channelId または messageId が指定されていません。",
    };
  }

  const fetcher = fetchImpl || globalThis.fetch;

  try {
    const res = await fetcher(
      `${DISCORD_API_BASE}/channels/${encodeURIComponent(safeChannelId)}/messages/${encodeURIComponent(safeMessageId)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bot ${token}`,
        },
      }
    );

    if (res.status === 200 || res.status === 204) {
      return { ok: true, alreadyDeleted: false, status: res.status };
    }
    if (res.status === 404) {
      return { ok: true, alreadyDeleted: true, status: 404 };
    }

    let errMsg = `Discord API エラー (HTTP ${res.status})`;
    try {
      const text = await res.text();
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed?.message) errMsg = parsed.message;
      }
    } catch {
      // ignore body parse failure
    }
    return { ok: false, alreadyDeleted: false, status: res.status, error: errMsg };
  } catch (err) {
    return {
      ok: false,
      alreadyDeleted: false,
      status: 0,
      error: err?.message || "Discord メッセージ削除中にネットワークエラーが発生しました。",
    };
  }
}

export async function deleteCodeDiscordMessage(
  env,
  { db, codeId, channelId, messageId, nowMs = Date.now(), fetchImpl }
) {
  const safeChannelId = String(channelId || "").trim();
  const safeMessageId = String(messageId || "").trim();
  if (!safeChannelId || !safeMessageId) {
    return { ok: true, skipped: true };
  }

  const result = await deleteDiscordMessage(env, {
    channelId: safeChannelId,
    messageId: safeMessageId,
    fetchImpl,
  });

  if (result.ok && db && codeId) {
    await db
      .prepare(
        `UPDATE access_codes SET discord_deleted_at = ? WHERE id = ? AND discord_deleted_at IS NULL`
      )
      .bind(nowMs, codeId)
      .run();
  }

  return result;
}

export async function cleanupExpiredDiscordMessages(
  env,
  { db, nowMs = Date.now(), limit = 50, fetchImpl }
) {
  if (!db || !isDiscordBotConfigured(env)) {
    return { scanned: 0, deleted: 0, alreadyDeleted: 0, failed: 0, skipped: true };
  }

  const safeLimit = Math.min(100, Math.max(1, Math.floor(Number(limit) || 50)));
  const result = await db
    .prepare(
      `SELECT id, discord_channel_id, discord_message_id
       FROM access_codes
       WHERE discord_channel_id IS NOT NULL
         AND discord_message_id IS NOT NULL
         AND discord_deleted_at IS NULL
         AND (used_at IS NOT NULL OR revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))
       ORDER BY created_at ASC
       LIMIT ?`
    )
    .bind(nowMs, safeLimit)
    .all();

  const rows = result?.results || [];
  let deleted = 0;
  let alreadyDeleted = 0;
  let failed = 0;

  for (const row of rows) {
    const res = await deleteCodeDiscordMessage(env, {
      db,
      codeId: row.id,
      channelId: row.discord_channel_id,
      messageId: row.discord_message_id,
      nowMs,
      fetchImpl,
    });
    if (res.skipped) continue;
    if (res.ok) {
      if (res.alreadyDeleted) {
        alreadyDeleted += 1;
      } else {
        deleted += 1;
      }
    } else {
      failed += 1;
    }
  }

  return {
    scanned: rows.length,
    deleted,
    alreadyDeleted,
    failed,
  };
}

export async function handleDiscordInteraction(
  request,
  env,
  _ctx,
  { createCodes, saveDiscordMessage, revokeCode, fetchImpl } = {}
) {
  const publicKeyHex = String(env?.DISCORD_PUBLIC_KEY || "").trim();
  if (!publicKeyHex) {
    return jsonResponse({ ok: false, error: "DISCORD_PUBLIC_KEY が設定されていません。" }, 503);
  }

  const signatureHex = request.headers.get("X-Signature-Ed25519") || "";
  const timestamp = request.headers.get("X-Signature-Timestamp") || "";
  const rawBody = await request.text();

  const valid = await verifyDiscordRequest({
    publicKeyHex,
    signatureHex,
    timestamp,
    rawBody,
  });
  if (!valid) {
    return jsonResponse({ ok: false, error: "Invalid request signature" }, 401);
  }

  let interaction;
  try {
    interaction = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON payload" }, 400);
  }

  // PING
  if (interaction?.type === 1) {
    return jsonResponse({ type: 1 }, 200);
  }

  // APPLICATION_COMMAND
  if (interaction?.type === 2) {
    const commandName = interaction?.data?.name;
    if (commandName !== "code") {
      return ephemeralResponse(`未対応のコマンドです: /${String(commandName || "")}`);
    }

    const channelId = String(interaction?.channel_id || "").trim();
    const allowedChannelIds = parseAllowedChannelIds(env?.DISCORD_ISSUE_CHANNEL_ID);
    if (!channelId || !allowedChannelIds.includes(channelId)) {
      return ephemeralResponse(
        "このチャンネルではパスワードなしでのコード発行は許可されていません。"
      );
    }

    if (!isDiscordBotConfigured(env)) {
      return ephemeralResponse("サーバー側に DISCORD_BOT_TOKEN が設定されていません。");
    }

    if (typeof createCodes !== "function") {
      return ephemeralResponse("コード発行処理が構成されていません。");
    }

    const options = parseOptionMap(interaction?.data?.options);

    // expires_hours: 任意・整数 0〜720（0は無期限、未指定時は undefined でデフォルトTTL）
    let expiresHours = undefined;
    if (options.has("expires_hours")) {
      const raw = options.get("expires_hours");
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_EXPIRES_HOURS) {
        return ephemeralResponse(
          `expires_hours は 0〜${MAX_EXPIRES_HOURS} の整数で指定してください（0 は無期限）。`
        );
      }
      expiresHours = raw === 0 ? null : raw;
    }

    // count: 任意・整数 1〜10（既定 1）
    let count = 1;
    if (options.has("count")) {
      const raw = options.get("count");
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_COUNT) {
        return ephemeralResponse(`count は 1〜${MAX_COUNT} の整数で指定してください。`);
      }
      count = raw;
    }

    // label: 任意・最大80文字（未指定時は実行ユーザー名等または空）
    let label = "";
    if (options.has("label")) {
      const raw = String(options.get("label") ?? "").trim();
      if (raw.length > MAX_LABEL_LENGTH) {
        return ephemeralResponse(`label は ${MAX_LABEL_LENGTH} 文字以内で指定してください。`);
      }
      label = raw;
    } else {
      const issuer = extractIssuerName(interaction);
      if (issuer) {
        label = issuer.slice(0, MAX_LABEL_LENGTH);
      }
    }

    let issued;
    try {
      issued = await createCodes({ count, expiresHours, label });
    } catch (err) {
      return ephemeralResponse(`コード発行に失敗しました: ${err?.message || "不明なエラー"}`);
    }

    const items = Array.isArray(issued) ? issued : [];
    const appUrl = String(env?.PUBLIC_APP_URL || "").trim();

    let postedCount = 0;
    let failedCount = 0;
    let lastError = "";

    for (const item of items) {
      const postRes = await postCodeToDiscord(env, {
        channelId,
        code: item.code,
        expiresAt: item.expiresAt ?? null,
        label: item.label ?? label,
        appUrl,
        source: "Discord /code",
        fetchImpl,
      });

      if (postRes.ok && postRes.messageId) {
        postedCount += 1;
        if (typeof saveDiscordMessage === "function") {
          await saveDiscordMessage({
            codeId: item.id,
            channelId: postRes.channelId,
            messageId: postRes.messageId,
          });
        }
      } else {
        failedCount += 1;
        lastError = postRes.error || "投稿失敗";
        if (typeof revokeCode === "function") {
          try {
            await revokeCode(item.id);
          } catch {
            // keep reporting the original post failure
          }
        }
      }
    }

    if (postedCount > 0 && failedCount === 0) {
      return ephemeralResponse(
        `ワンタイムコードを ${postedCount} 件このチャンネルに投稿しました。使用済み・失効・期限切れ時に自動削除されます。`
      );
    }

    if (postedCount > 0 && failedCount > 0) {
      return ephemeralResponse(
        `ワンタイムコードを ${postedCount} 件投稿しました（${failedCount} 件失敗のため自動失効: ${lastError}）。投稿済みメッセージは使用済み・失効・期限切れ時に自動削除されます。`
      );
    }

    return ephemeralResponse(
      `Discord へのコード投稿に失敗しました（${failedCount} 件を自動失効しました: ${lastError}）。`
    );
  }

  return jsonResponse({ ok: false, error: "Unsupported interaction type" }, 400);
}
