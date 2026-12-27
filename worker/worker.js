import {
  cleanupExpiredDiscordMessages,
  deleteCodeDiscordMessage,
  getNotifyChannelId,
  handleDiscordInteraction,
  isDiscordBotConfigured,
  postCodeToDiscord,
} from "./discord.js";

const DEFAULT_DRIVE_FOLDER_ID = "1dWUZTYz1n64cyUvk93t3hpqfjaNtuAh9";
const DEFAULT_SESSION_TTL_HOURS = 4;
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024; // 300 MB (120分 48kbps ≒ 43 MB)
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(str) {
  const normalized = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function sha256Hex(text) {
  const encoded = new TextEncoder().encode(String(text || ""));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return bytesToHex(new Uint8Array(digest));
}

function timingSafeEqualString(a, b) {
  const left = new TextEncoder().encode(String(a || ""));
  const right = new TextEncoder().encode(String(b || ""));
  if (left.length === 0 || left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

function normalizeAccessCode(raw) {
  return String(raw || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase();
}

function generateFormattedCode() {
  const randomBytes = new Uint8Array(12);
  crypto.getRandomValues(randomBytes);
  let chars = "";
  for (let i = 0; i < 12; i += 1) {
    chars += CODE_ALPHABET[randomBytes[i] % CODE_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function getSigningSecret(env) {
  return String(env?.SESSION_SIGNING_SECRET || env?.ADMIN_SECRET || "").trim();
}

async function signSessionToken(payload, env) {
  const secret = getSigningSecret(env);
  if (!secret) {
    throw new Error("サーバー側に SESSION_SIGNING_SECRET または ADMIN_SECRET が設定されていません。");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const payloadB64 = bytesToBase64Url(payloadBytes);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = bytesToBase64Url(new Uint8Array(sig));
  return `${payloadB64}.${sigB64}`;
}

async function verifySessionToken(token, env) {
  const secret = getSigningSecret(env);
  if (!secret) return null;
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const sigBytes = base64UrlToBytes(parts[1]);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(parts[0])
    );
    if (!valid) return null;
    const payloadJson = new TextDecoder().decode(base64UrlToBytes(parts[0]));
    const parsed = JSON.parse(payloadJson);
    if (!parsed || !parsed.cid || !parsed.sid || !parsed.exp) return null;
    if (Date.now() >= Number(parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function corsHeaders(request, env) {
  const configured = String(env?.ALLOWED_ORIGIN || "").trim();
  const requestOrigin = request.headers.get("Origin") || "";
  let allowOrigin = "*";
  if (configured) {
    const allowedList = configured
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    allowOrigin = allowedList.includes(requestOrigin)
      ? requestOrigin
      : allowedList[0] || "*";
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Upload-Offset, X-File-Size, X-Mime-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonWithCors(payload, status, request, env) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request, env),
    },
  });
}

function extractBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function isAdminAuthorized(request, env) {
  const expected = String(env?.ADMIN_SECRET || "").trim();
  if (!expected) {
    return { ok: false, status: 503, error: "サーバー側に ADMIN_SECRET が設定されていません。" };
  }
  const supplied = extractBearerToken(request);
  if (!supplied || !timingSafeEqualString(supplied, expected)) {
    return { ok: false, status: 401, error: "管理者シークレットが正しくありません。" };
  }
  return { ok: true };
}

function getSessionTtlMs(env) {
  const parsed = Number(env?.SESSION_TTL_HOURS);
  const hours = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_TTL_HOURS;
  return Math.round(hours * 3600 * 1000);
}

function getDriveFolderId(env) {
  return String(env?.DRIVE_FOLDER_ID || DEFAULT_DRIVE_FOLDER_ID).trim() || DEFAULT_DRIVE_FOLDER_ID;
}

function normalizeMimeType(raw) {
  const base = String(raw || "audio/webm").split(";")[0].trim();
  return base || "audio/webm";
}

function sanitizeFilename(name) {
  const cleaned = String(name || "")
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .trim();
  return (cleaned || `recording-${Date.now()}.webm`).slice(0, 180);
}

function sanitizeWebViewLink(link, fileId) {
  try {
    const parsed = new URL(String(link || "").trim());
    if (parsed.protocol === "https:") return parsed.toString();
  } catch {
    // fallback below
  }
  if (fileId) {
    return `https://drive.google.com/file/d/${encodeURIComponent(String(fileId))}/view`;
  }
  return "";
}

function parseRangeNextOffset(rangeHeader) {
  if (!rangeHeader || !String(rangeHeader).toLowerCase().startsWith("bytes=")) {
    return null;
  }
  const body = String(rangeHeader).slice(6);
  const dashIndex = body.lastIndexOf("-");
  if (dashIndex < 0) return null;
  const endVal = Number(body.slice(dashIndex + 1).trim());
  if (!Number.isFinite(endVal) || endVal < 0) return null;
  return endVal + 1;
}

function computeCodeStatus(row, now) {
  if (row.revoked_at) return "revoked";
  if (row.upload_completed_at) return "completed";
  if (row.used_at) {
    if (row.session_expires_at && row.session_expires_at > now) {
      return "in_session";
    }
    return "used";
  }
  if (row.expires_at && row.expires_at <= now) return "expired";
  return "active";
}

// ---- D1 Access Code & Session Helpers ----

async function createOneTimeCodes(db, { count, expiresInHours, label }) {
  const safeCount = Math.min(50, Math.max(1, Math.floor(Number(count) || 1)));
  const safeLabel = String(label || "").trim().slice(0, 80);
  const now = Date.now();
  let expiresAt = null;

  if (expiresInHours !== null && expiresInHours !== undefined && expiresInHours !== "") {
    const hoursNum = Number(expiresInHours);
    if (!Number.isFinite(hoursNum) || hoursNum <= 0) {
      throw new Error("有効期限（expiresInHours）は正の数値または null を指定してください。");
    }
    expiresAt = now + Math.round(hoursNum * 3600 * 1000);
  }

  const issued = [];
  for (let i = 0; i < safeCount; i += 1) {
    const plainCode = generateFormattedCode();
    const normalized = normalizeAccessCode(plainCode);
    const codeHash = await sha256Hex(normalized);
    const id = crypto.randomUUID();
    const codeHint = `${plainCode.slice(0, 4)}-****-****`;

    await db
      .prepare(
        `INSERT INTO access_codes (id, code_hash, code_hint, label, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(id, codeHash, codeHint, safeLabel, now, expiresAt)
      .run();

    issued.push({
      id,
      code: plainCode,
      hint: codeHint,
      label: safeLabel,
      createdAt: now,
      expiresAt,
    });
  }
  return issued;
}

async function saveDiscordMessageRef(db, { codeId, channelId, messageId }) {
  if (!db || !codeId || !channelId || !messageId) return;
  await db
    .prepare(
      `UPDATE access_codes
       SET discord_channel_id = ?,
           discord_message_id = ?
       WHERE id = ?`
    )
    .bind(String(channelId), String(messageId), String(codeId))
    .run();
}

async function runDiscordCleanup(promise, ctx) {
  const safePromise = Promise.resolve(promise).catch((err) => {
    console.error("[discord] message cleanup failed:", err?.message || err);
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(safePromise);
    return;
  }
  await safePromise;
}

async function redeemOneTimeCode(db, rawCode, clientIp, env) {
  const normalized = normalizeAccessCode(rawCode);
  if (!normalized || normalized.length < 8) {
    return { ok: false, status: 401, error: "無効な利用コードです。" };
  }

  const codeHash = await sha256Hex(normalized);
  const now = Date.now();
  const sessionTokenId = crypto.randomUUID();
  const sessionExpiresAt = now + getSessionTtlMs(env);
  const ipHash = clientIp ? (await sha256Hex(clientIp)).slice(0, 16) : null;

  const updated = await db
    .prepare(
      `UPDATE access_codes
       SET used_at = ?,
           used_ip_hash = ?,
           session_token_id = ?,
           session_expires_at = ?
       WHERE code_hash = ?
         AND used_at IS NULL
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
       RETURNING id, label, session_expires_at,
                 discord_channel_id, discord_message_id, discord_deleted_at`
    )
    .bind(now, ipHash, sessionTokenId, sessionExpiresAt, codeHash, now)
    .first();

  if (updated) {
    const sessionToken = await signSessionToken(
      {
        cid: updated.id,
        sid: sessionTokenId,
        exp: updated.session_expires_at,
      },
      env
    );
    return {
      ok: true,
      sessionToken,
      expiresAt: updated.session_expires_at,
      label: updated.label || "",
      uploadCompleted: false,
      _discordRecord: {
        id: updated.id,
        channelId: updated.discord_channel_id || null,
        messageId: updated.discord_message_id || null,
        deletedAt: updated.discord_deleted_at ?? null,
        nowMs: now,
      },
    };
  }

  const existing = await db
    .prepare(
      `SELECT id, expires_at, used_at, revoked_at
       FROM access_codes
       WHERE code_hash = ?`
    )
    .bind(codeHash)
    .first();

  if (!existing) {
    return { ok: false, status: 401, error: "無効な利用コードです。" };
  }
  if (existing.revoked_at) {
    return { ok: false, status: 403, error: "この利用コードは無効化（失効）されています。" };
  }
  if (existing.used_at) {
    return { ok: false, status: 403, error: "この利用コードは既に使用済みです。" };
  }
  if (existing.expires_at && existing.expires_at <= now) {
    return { ok: false, status: 403, error: "この利用コードは有効期限が切れています。" };
  }
  return { ok: false, status: 403, error: "この利用コードは現在使用できません。" };
}

async function authenticateSessionRequest(request, env) {
  if (!env?.DB) {
    return { ok: false, status: 503, error: "D1 データベース (DB) がバインドされていません。" };
  }
  const bearer = extractBearerToken(request);
  if (!bearer) {
    return { ok: false, status: 401, error: "利用コードの認証セッションが必要です。" };
  }

  const tokenPayload = await verifySessionToken(bearer, env);
  if (!tokenPayload) {
    return { ok: false, status: 401, error: "利用セッションが無効または期限切れです。新しいコードを入力してください。" };
  }

  const row = await env.DB
    .prepare(
      `SELECT id, label, revoked_at, session_token_id, session_expires_at,
              drive_session_uri, drive_filename, drive_mime_type, drive_file_size,
              upload_completed_at, drive_file_id, drive_web_view_link
       FROM access_codes
       WHERE id = ?`
    )
    .bind(tokenPayload.cid)
    .first();

  if (!row || row.session_token_id !== tokenPayload.sid) {
    return { ok: false, status: 401, error: "利用セッションが見つかりません。" };
  }
  if (row.revoked_at) {
    return { ok: false, status: 403, error: "この利用コードは管理者により失効されました。" };
  }
  if (!row.session_expires_at || row.session_expires_at <= Date.now()) {
    return { ok: false, status: 403, error: "このセッションの有効期限が切れました。新しいコードを入力してください。" };
  }

  return { ok: true, row };
}

// ---- Google Drive Bridge (GAS Resumable Session + Server-to-Server PUT) ----

async function initiateDriveResumableSession(env, { filename, mimeType, fileSize }) {
  const gasUrl = String(env?.GAS_URL || "").trim();
  if (!gasUrl) {
    throw new Error("サーバー側に GAS_URL が設定されていません。");
  }

  const payload = {
    action: "initResumable",
    folderId: getDriveFolderId(env),
    filename,
    mimeType,
    fileSize,
  };
  const gasToken = String(env?.GAS_UPLOAD_TOKEN || "").trim();
  if (gasToken) {
    payload.token = gasToken;
  }

  const res = await fetch(gasUrl, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`GAS 初期化エラー (HTTP ${res.status})`);
  }

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("GAS から JSON 応答を得られませんでした。ウェブアプリのアクセス権限を「全員」にして再デプロイしてください。");
  }

  if (!data || !data.ok || !data.uploadUrl) {
    throw new Error((data && data.error) || "Google Drive アップロードセッションの取得に失敗しました。");
  }
  return String(data.uploadUrl).trim();
}

async function queryDriveUploadStatus(sessionUri, totalSize) {
  const res = await fetch(sessionUri, {
    method: "PUT",
    headers: {
      "Content-Range": `bytes */${totalSize}`,
      "Content-Length": "0",
    },
    redirect: "manual",
  });

  if (res.status === 200 || res.status === 201) {
    const data = await res.json();
    return { state: "completed", data };
  }
  if (res.status === 308) {
    const nextOffset = parseRangeNextOffset(res.headers.get("Range")) ?? 0;
    return { state: "incomplete", nextOffset: Math.min(totalSize, Math.max(0, nextOffset)) };
  }
  if (res.status === 404 || res.status === 410) {
    return { state: "expired" };
  }
  return { state: "unknown", status: res.status };
}

async function markDriveUploadCompleted(db, rowId, driveData, fallbackFilename) {
  const now = Date.now();
  const fileId = String(driveData?.id || "");
  const name = String(driveData?.name || fallbackFilename || "recording.webm");
  const webViewLink = sanitizeWebViewLink(driveData?.webViewLink, fileId);

  await db
    .prepare(
      `UPDATE access_codes
       SET upload_completed_at = ?,
           drive_file_id = ?,
           drive_web_view_link = ?,
           drive_session_uri = NULL
       WHERE id = ?`
    )
    .bind(now, fileId, webViewLink, rowId)
    .run();

  return { id: fileId, name, webViewLink };
}

// ---- API Handlers ----

async function handleRedeem(request, env, ctx) {
  if (!env?.DB) {
    return jsonWithCors(
      { ok: false, error: "D1 データベース (DB) がバインドされていません。" },
      503,
      request,
      env
    );
  }
  if (!getSigningSecret(env)) {
    return jsonWithCors(
      { ok: false, error: "サーバー側に SESSION_SIGNING_SECRET または ADMIN_SECRET が設定されていません。" },
      503,
      request,
      env
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonWithCors({ ok: false, error: "JSON リクエストが不正です。" }, 400, request, env);
  }

  const code = String(body?.code || "").trim();
  if (!code) {
    return jsonWithCors({ ok: false, error: "ワンタイムコードを入力してください。" }, 400, request, env);
  }

  const clientIp = request.headers.get("CF-Connecting-IP") || "";
  const result = await redeemOneTimeCode(env.DB, code, clientIp, env);
  if (!result.ok) {
    return jsonWithCors({ ok: false, error: result.error }, result.status, request, env);
  }

  const { _discordRecord: discordRecord, ...publicResult } = result;
  if (
    discordRecord &&
    discordRecord.channelId &&
    discordRecord.messageId &&
    !discordRecord.deletedAt &&
    isDiscordBotConfigured(env)
  ) {
    const cleanupPromise = deleteCodeDiscordMessage(env, {
      db: env.DB,
      codeId: discordRecord.id,
      channelId: discordRecord.channelId,
      messageId: discordRecord.messageId,
      nowMs: discordRecord.nowMs,
    });
    await runDiscordCleanup(cleanupPromise, ctx);
  }

  return jsonWithCors(publicResult, 200, request, env);
}

async function handleSessionCheck(request, env) {
  const auth = await authenticateSessionRequest(request, env);
  if (!auth.ok) {
    return jsonWithCors({ ok: false, error: auth.error }, auth.status, request, env);
  }
  const { row } = auth;
  return jsonWithCors(
    {
      ok: true,
      expiresAt: row.session_expires_at,
      label: row.label || "",
      uploadCompleted: Boolean(row.upload_completed_at),
      driveFileUrl: row.drive_web_view_link || null,
    },
    200,
    request,
    env
  );
}

async function handleUploadInit(request, env) {
  const auth = await authenticateSessionRequest(request, env);
  if (!auth.ok) {
    return jsonWithCors({ ok: false, error: auth.error }, auth.status, request, env);
  }
  const { row } = auth;

  if (row.upload_completed_at) {
    return jsonWithCors(
      { ok: false, error: "この利用コードでの Google Drive アップロードは既に完了しています。" },
      403,
      request,
      env
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonWithCors({ ok: false, error: "JSON リクエストが不正です。" }, 400, request, env);
  }

  const filename = sanitizeFilename(body?.filename);
  const mimeType = normalizeMimeType(body?.mimeType);
  const fileSize = Math.floor(Number(body?.fileSize) || 0);

  if (fileSize <= 0 || fileSize > MAX_UPLOAD_BYTES) {
    return jsonWithCors(
      { ok: false, error: `ファイルサイズが範囲外です（1B 〜 ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))}MB）。` },
      400,
      request,
      env
    );
  }

  // 途中再開セッションが既にある場合は Drive の進捗を照会
  if (
    row.drive_session_uri &&
    row.drive_file_size === fileSize &&
    row.drive_filename === filename
  ) {
    const probe = await queryDriveUploadStatus(row.drive_session_uri, fileSize);
    if (probe.state === "completed") {
      const file = await markDriveUploadCompleted(env.DB, row.id, probe.data, filename);
      return jsonWithCors({ ok: true, status: "completed", file }, 200, request, env);
    }
    if (probe.state === "incomplete") {
      return jsonWithCors(
        { ok: true, status: "ready", nextOffset: probe.nextOffset },
        200,
        request,
        env
      );
    }
  }

  const sessionUri = await initiateDriveResumableSession(env, {
    filename,
    mimeType,
    fileSize,
  });

  await env.DB
    .prepare(
      `UPDATE access_codes
       SET drive_session_uri = ?,
           drive_filename = ?,
           drive_mime_type = ?,
           drive_file_size = ?
       WHERE id = ? AND upload_completed_at IS NULL`
    )
    .bind(sessionUri, filename, mimeType, fileSize, row.id)
    .run();

  return jsonWithCors({ ok: true, status: "ready", nextOffset: 0 }, 200, request, env);
}

async function handleUploadChunk(request, env) {
  const auth = await authenticateSessionRequest(request, env);
  if (!auth.ok) {
    return jsonWithCors({ ok: false, error: auth.error }, auth.status, request, env);
  }
  const { row } = auth;

  if (row.upload_completed_at) {
    return jsonWithCors(
      { ok: false, error: "この利用コードでのアップロードは既に完了しています。" },
      403,
      request,
      env
    );
  }
  if (!row.drive_session_uri || !row.drive_file_size) {
    return jsonWithCors(
      { ok: false, error: "アップロードセッションが初期化されていません（/api/upload/init を先に実行してください）。" },
      409,
      request,
      env
    );
  }

  const offsetHeader = request.headers.get("X-Upload-Offset");
  const offset = Math.floor(Number(offsetHeader));
  if (offsetHeader === null || !Number.isFinite(offset) || offset < 0) {
    return jsonWithCors({ ok: false, error: "X-Upload-Offset ヘッダが不正です。" }, 400, request, env);
  }

  const chunkBuffer = await request.arrayBuffer();
  const chunkLength = chunkBuffer.byteLength;
  if (chunkLength <= 0 || chunkLength > MAX_CHUNK_BYTES) {
    return jsonWithCors({ ok: false, error: "チャンクサイズが不正です。" }, 400, request, env);
  }

  const totalSize = Number(row.drive_file_size);
  if (offset + chunkLength > totalSize) {
    return jsonWithCors({ ok: false, error: "送信範囲が総ファイルサイズを超えています。" }, 400, request, env);
  }

  const endByte = offset + chunkLength - 1;
  const putRes = await fetch(row.drive_session_uri, {
    method: "PUT",
    headers: {
      "Content-Type": row.drive_mime_type || "audio/webm",
      "Content-Range": `bytes ${offset}-${endByte}/${totalSize}`,
    },
    body: chunkBuffer,
    redirect: "manual",
  });

  if (putRes.status === 200 || putRes.status === 201) {
    const driveData = await putRes.json();
    const file = await markDriveUploadCompleted(env.DB, row.id, driveData, row.drive_filename);
    return jsonWithCors({ ok: true, status: "completed", file }, 200, request, env);
  }

  if (putRes.status === 308) {
    const nextOffset = parseRangeNextOffset(putRes.headers.get("Range")) ?? endByte + 1;
    return jsonWithCors(
      {
        ok: true,
        status: "incomplete",
        nextOffset: Math.min(totalSize, Math.max(0, nextOffset)),
      },
      200,
      request,
      env
    );
  }

  if (putRes.status === 404 || putRes.status === 410) {
    await env.DB
      .prepare(`UPDATE access_codes SET drive_session_uri = NULL WHERE id = ?`)
      .bind(row.id)
      .run();
    return jsonWithCors(
      {
        ok: false,
        sessionExpired: true,
        error: "Google Drive のアップロードセッション期限が切れました。再試行してください。",
      },
      410,
      request,
      env
    );
  }

  const errText = await putRes.text();
  return jsonWithCors(
    {
      ok: false,
      error: `Google Drive への送信に失敗しました (HTTP ${putRes.status}): ${errText.slice(0, 300)}`,
    },
    502,
    request,
    env
  );
}

async function handleAdminCreateCodes(request, env) {
  const auth = isAdminAuthorized(request, env);
  if (!auth.ok) {
    return jsonWithCors({ ok: false, error: auth.error }, auth.status, request, env);
  }
  if (!env?.DB) {
    return jsonWithCors(
      { ok: false, error: "D1 データベース (DB) がバインドされていません。" },
      503,
      request,
      env
    );
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  let codes;
  try {
    codes = await createOneTimeCodes(env.DB, {
      count: body.count ?? 1,
      expiresInHours: body.expiresInHours === undefined ? 24 : body.expiresInHours,
      label: body.label ?? "",
    });
  } catch (err) {
    return jsonWithCors({ ok: false, error: err.message }, 400, request, env);
  }

  const notifyChannelId = getNotifyChannelId(env);
  const botEnabled = isDiscordBotConfigured(env) && Boolean(notifyChannelId);
  const discord = {
    enabled: botEnabled,
    channel_id: notifyChannelId || null,
    posted: 0,
    failed: 0,
    errors: [],
  };

  if (botEnabled) {
    for (const item of codes) {
      try {
        const res = await postCodeToDiscord(env, {
          channelId: notifyChannelId,
          code: item.code,
          expiresAt: item.expiresAt,
          label: item.label,
          appUrl: env.PUBLIC_APP_URL,
          source: "admin",
        });
        const messageId = res?.messageId ?? res?.id ?? null;
        const channelId = res?.channelId ?? notifyChannelId;
        if (!messageId) {
          throw new Error(res?.error || "Discord メッセージ ID を取得できませんでした。");
        }
        await saveDiscordMessageRef(env.DB, {
          codeId: item.id,
          channelId,
          messageId,
        });
        discord.posted += 1;
      } catch (err) {
        discord.failed += 1;
        discord.errors.push(err?.message || String(err));
      }
    }
  }

  return jsonWithCors({ ok: true, codes, discord }, 201, request, env);
}

async function handleAdminListCodes(request, env) {
  const auth = isAdminAuthorized(request, env);
  if (!auth.ok) {
    return jsonWithCors({ ok: false, error: auth.error }, auth.status, request, env);
  }
  if (!env?.DB) {
    return jsonWithCors(
      { ok: false, error: "D1 データベース (DB) がバインドされていません。" },
      503,
      request,
      env
    );
  }

  const url = new URL(request.url);
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
  const result = await env.DB
    .prepare(
      `SELECT id, code_hint, label, created_at, expires_at, used_at, revoked_at,
              session_expires_at, upload_completed_at, drive_web_view_link,
              discord_channel_id, discord_message_id, discord_deleted_at
       FROM access_codes
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .bind(limit)
    .all();

  const now = Date.now();
  const rows = (result.results || []).map((row) => ({
    id: row.id,
    hint: row.code_hint,
    label: row.label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
    sessionExpiresAt: row.session_expires_at,
    uploadCompletedAt: row.upload_completed_at,
    driveWebViewLink: row.drive_web_view_link || null,
    discord_channel_id: row.discord_channel_id || null,
    discord_message_id: row.discord_message_id || null,
    discord_deleted_at: row.discord_deleted_at ?? null,
    status: computeCodeStatus(row, now),
  }));

  return jsonWithCors({ ok: true, codes: rows }, 200, request, env);
}

async function handleAdminRevokeCode(request, env, ctx) {
  const auth = isAdminAuthorized(request, env);
  if (!auth.ok) {
    return jsonWithCors({ ok: false, error: auth.error }, auth.status, request, env);
  }
  if (!env?.DB) {
    return jsonWithCors(
      { ok: false, error: "D1 データベース (DB) がバインドされていません。" },
      503,
      request,
      env
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonWithCors({ ok: false, error: "JSON リクエストが不正です。" }, 400, request, env);
  }

  const id = String(body?.id || "").trim();
  if (!id) {
    return jsonWithCors({ ok: false, error: "失効対象の id を指定してください。" }, 400, request, env);
  }

  const now = Date.now();
  const updated = await env.DB
    .prepare(
      `UPDATE access_codes
       SET revoked_at = ?
       WHERE id = ? AND upload_completed_at IS NULL AND revoked_at IS NULL
       RETURNING id, discord_channel_id, discord_message_id, discord_deleted_at`
    )
    .bind(now, id)
    .first();

  if (!updated) {
    return jsonWithCors(
      { ok: false, error: "失効可能なコード（未完了・未失効）が見つかりませんでした。" },
      404,
      request,
      env
    );
  }

  if (
    updated.discord_channel_id &&
    updated.discord_message_id &&
    !updated.discord_deleted_at &&
    isDiscordBotConfigured(env)
  ) {
    const cleanupPromise = deleteCodeDiscordMessage(env, {
      db: env.DB,
      codeId: updated.id,
      channelId: updated.discord_channel_id,
      messageId: updated.discord_message_id,
      nowMs: now,
    });
    await runDiscordCleanup(cleanupPromise, ctx);
  }

  return jsonWithCors({ ok: true, id: updated.id, revokedAt: now }, 200, request, env);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        if (request.method === "GET" && url.pathname === "/api/health") {
          return jsonWithCors(
            {
              ok: true,
              service: "simple-recorder-web",
              dbReady: Boolean(env?.DB),
              gasConfigured: Boolean(String(env?.GAS_URL || "").trim()),
              adminConfigured: Boolean(String(env?.ADMIN_SECRET || "").trim()),
              sessionHours: Math.round(getSessionTtlMs(env) / 3600000),
              folderId: getDriveFolderId(env),
            },
            200,
            request,
            env
          );
        }

        if (request.method === "POST" && url.pathname === "/api/discord/interactions") {
          return await handleDiscordInteraction(request, env, ctx, {
            createCodes: async ({ count, expiresHours, label }) => {
              if (!env?.DB) {
                throw new Error("D1 データベース (DB) がバインドされていません。");
              }
              const issued = await createOneTimeCodes(env.DB, {
                count,
                expiresInHours: expiresHours === undefined ? 24 : expiresHours,
                label,
              });
              return issued.map((item) => ({
                id: item.id,
                code: item.code,
                code_hint: item.hint,
                label: item.label,
                created_at: item.createdAt,
                expires_at: item.expiresAt,
                expiresAt: item.expiresAt,
              }));
            },
            saveDiscordMessage: async ({ codeId, channelId, messageId }) => {
              if (!env?.DB) return;
              await saveDiscordMessageRef(env.DB, { codeId, channelId, messageId });
            },
            revokeCode: async (codeId) => {
              if (!env?.DB || !codeId) return;
              await env.DB
                .prepare(
                  `UPDATE access_codes
                   SET revoked_at = ?
                   WHERE id = ? AND revoked_at IS NULL`
                )
                .bind(Date.now(), String(codeId))
                .run();
            },
          });
        }

        if (request.method === "POST" && url.pathname === "/api/auth/redeem") {
          return await handleRedeem(request, env, ctx);
        }

        if (request.method === "GET" && url.pathname === "/api/auth/session") {
          return await handleSessionCheck(request, env);
        }

        if (request.method === "POST" && url.pathname === "/api/upload/init") {
          return await handleUploadInit(request, env);
        }

        if (request.method === "POST" && url.pathname === "/api/upload/chunk") {
          return await handleUploadChunk(request, env);
        }

        if (request.method === "POST" && url.pathname === "/api/admin/codes") {
          return await handleAdminCreateCodes(request, env);
        }

        if (request.method === "GET" && url.pathname === "/api/admin/codes") {
          return await handleAdminListCodes(request, env);
        }

        if (request.method === "POST" && url.pathname === "/api/admin/codes/revoke") {
          return await handleAdminRevokeCode(request, env, ctx);
        }

        return jsonWithCors({ ok: false, error: "Not Found" }, 404, request, env);
      } catch (err) {
        return jsonWithCors(
          { ok: false, error: err?.message || "サーバー内部エラーが発生しました。" },
          500,
          request,
          env
        );
      }
    }

    return new Response("SimpleRecorder Web API is running.", { status: 200 });
  },

  async scheduled(event, env, ctx) {
    if (!env?.DB || !isDiscordBotConfigured(env)) {
      return;
    }
    const task = cleanupExpiredDiscordMessages(env, {
      db: env.DB,
      nowMs: Date.now(),
    }).catch((err) => {
      console.error("[discord] scheduled cleanup failed:", err?.message || err);
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
      return;
    }
    await task;
  },
};
