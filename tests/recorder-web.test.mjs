import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import worker from "../worker/worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

/**
 * In-memory D1 mock reproducing the atomic SQL operations in worker.js.
 */
class MockD1Database {
  constructor() {
    this.rows = [];
  }

  prepare(sql) {
    const db = this;
    const norm = sql.replace(/\s+/g, " ").trim();
    return {
      _args: [],
      bind(...args) {
        this._args = args;
        return this;
      },
      async run() {
        if (norm.startsWith("INSERT INTO access_codes")) {
          const [id, code_hash, code_hint, label, created_at, expires_at] = this._args;
          if (db.rows.some((r) => r.code_hash === code_hash)) {
            throw new Error("UNIQUE constraint failed: access_codes.code_hash");
          }
          db.rows.push({
            id,
            code_hash,
            code_hint,
            label,
            created_at,
            expires_at,
            used_at: null,
            revoked_at: null,
            session_token_id: null,
            session_expires_at: null,
            drive_session_uri: null,
            drive_filename: null,
            drive_mime_type: null,
            drive_file_size: null,
            upload_completed_at: null,
            drive_file_id: null,
            drive_web_view_link: null,
            used_ip_hash: null,
            discord_channel_id: null,
            discord_message_id: null,
            discord_deleted_at: null,
          });
          return { success: true };
        }
        if (norm.startsWith("UPDATE access_codes SET discord_channel_id = ?, discord_message_id = ?")) {
          const [channelId, messageId, id] = this._args;
          const row = db.rows.find((r) => r.id === id);
          if (row) {
            row.discord_channel_id = channelId;
            row.discord_message_id = messageId;
          }
          return { success: true };
        }
        if (norm.startsWith("UPDATE access_codes SET discord_deleted_at = ?")) {
          const [deletedAt, id] = this._args;
          const row = db.rows.find((r) => r.id === id && r.discord_deleted_at === null);
          if (row) {
            row.discord_deleted_at = deletedAt;
          }
          return { success: true };
        }
        if (norm.startsWith("UPDATE access_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")) {
          const [revokedAt, id] = this._args;
          const row = db.rows.find((r) => r.id === id && r.revoked_at === null);
          if (row) {
            row.revoked_at = revokedAt;
          }
          return { success: true };
        }
        if (norm.startsWith("UPDATE access_codes SET drive_session_uri = ?, drive_filename = ?, drive_mime_type = ?, drive_file_size = ?")) {
          const [uri, fname, mime, fsize, id] = this._args;
          const row = db.rows.find((r) => r.id === id && r.upload_completed_at === null);
          if (row) {
            row.drive_session_uri = uri;
            row.drive_filename = fname;
            row.drive_mime_type = mime;
            row.drive_file_size = fsize;
          }
          return { success: true };
        }
        if (norm.startsWith("UPDATE access_codes SET upload_completed_at = ?")) {
          const [completedAt, fileId, link, id] = this._args;
          const row = db.rows.find((r) => r.id === id);
          if (row) {
            row.upload_completed_at = completedAt;
            row.drive_file_id = fileId;
            row.drive_web_view_link = link;
            row.drive_session_uri = null;
          }
          return { success: true };
        }
        if (norm.startsWith("UPDATE access_codes SET drive_session_uri = NULL")) {
          const [id] = this._args;
          const row = db.rows.find((r) => r.id === id);
          if (row) row.drive_session_uri = null;
          return { success: true };
        }
        throw new Error(`Unsupported run SQL: ${norm}`);
      },
      async first() {
        if (norm.startsWith("UPDATE access_codes SET used_at = ?")) {
          const [used_at, used_ip_hash, session_token_id, session_expires_at, code_hash, now] = this._args;
          const row = db.rows.find(
            (r) =>
              r.code_hash === code_hash &&
              r.used_at === null &&
              r.revoked_at === null &&
              (r.expires_at === null || r.expires_at > now)
          );
          if (!row) return null;
          row.used_at = used_at;
          row.used_ip_hash = used_ip_hash;
          row.session_token_id = session_token_id;
          row.session_expires_at = session_expires_at;
          return {
            id: row.id,
            label: row.label,
            session_expires_at: row.session_expires_at,
            discord_channel_id: row.discord_channel_id,
            discord_message_id: row.discord_message_id,
            discord_deleted_at: row.discord_deleted_at,
          };
        }
        if (norm.startsWith("SELECT id, expires_at, used_at, revoked_at FROM access_codes")) {
          const [code_hash] = this._args;
          const row = db.rows.find((r) => r.code_hash === code_hash);
          return row
            ? { id: row.id, expires_at: row.expires_at, used_at: row.used_at, revoked_at: row.revoked_at }
            : null;
        }
        if (norm.startsWith("SELECT id, label, revoked_at, session_token_id")) {
          const [id] = this._args;
          return db.rows.find((r) => r.id === id) || null;
        }
        if (norm.startsWith("UPDATE access_codes SET revoked_at = ?")) {
          const [revoked_at, id] = this._args;
          const row = db.rows.find(
            (r) => r.id === id && r.upload_completed_at === null && r.revoked_at === null
          );
          if (!row) return null;
          row.revoked_at = revoked_at;
          return {
            id: row.id,
            discord_channel_id: row.discord_channel_id,
            discord_message_id: row.discord_message_id,
            discord_deleted_at: row.discord_deleted_at,
          };
        }
        throw new Error(`Unsupported first SQL: ${norm}`);
      },
      async all() {
        if (norm.startsWith("SELECT id, code_hint, label, created_at")) {
          const [limit] = this._args;
          return {
            results: [...db.rows].sort((a, b) => b.created_at - a.created_at).slice(0, limit),
          };
        }
        if (norm.startsWith("SELECT id, discord_channel_id, discord_message_id FROM access_codes")) {
          const [nowMs, limit] = this._args;
          const matches = db.rows
            .filter(
              (r) =>
                r.discord_channel_id !== null &&
                r.discord_message_id !== null &&
                r.discord_deleted_at === null &&
                (r.used_at !== null ||
                  r.revoked_at !== null ||
                  (r.expires_at !== null && r.expires_at <= nowMs))
            )
            .sort((a, b) => a.created_at - b.created_at)
            .slice(0, limit)
            .map((r) => ({
              id: r.id,
              discord_channel_id: r.discord_channel_id,
              discord_message_id: r.discord_message_id,
            }));
          return { results: matches };
        }
        throw new Error(`Unsupported all SQL: ${norm}`);
      },
    };
  }
}

function makeEnv(overrides = {}) {
  return {
    DB: new MockD1Database(),
    ADMIN_SECRET: "admin-secret-xyz",
    SESSION_SIGNING_SECRET: "signing-secret-123",
    GAS_URL: "https://script.google.com/macros/s/mock/exec",
    GAS_UPLOAD_TOKEN: "gas-bridge-token",
    DRIVE_FOLDER_ID: "1dWUZTYz1n64cyUvk93t3hpqfjaNtuAh9",
    ALLOWED_ORIGIN: "https://nine9-japan.github.io",
    SESSION_TTL_HOURS: "4",
    ...overrides,
  };
}

async function withMockedFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn(originalFetch);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("Health endpoint and CORS preflight", async () => {
  const env = makeEnv();
  const pre = await worker.fetch(
    new Request("https://w.example/api/upload/chunk", {
      method: "OPTIONS",
      headers: { Origin: "https://nine9-japan.github.io" },
    }),
    env
  );
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "https://nine9-japan.github.io");
  assert.match(pre.headers.get("Access-Control-Allow-Headers"), /X-Upload-Offset/);

  const health = await worker.fetch(
    new Request("https://w.example/api/health", {
      headers: { Origin: "https://nine9-japan.github.io" },
    }),
    env
  );
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.service, "simple-recorder-web");
  assert.equal(body.dbReady, true);
  assert.equal(body.gasConfigured, true);
  assert.equal(body.folderId, "1dWUZTYz1n64cyUvk93t3hpqfjaNtuAh9");
});

test("Admin code issuance, validation, listing, and revocation", async () => {
  const env = makeEnv();

  const noAuth = await worker.fetch(
    new Request("https://w.example/api/admin/codes", { method: "POST" }),
    env
  );
  assert.equal(noAuth.status, 401);

  const badHours = await worker.fetch(
    new Request("https://w.example/api/admin/codes", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
      body: JSON.stringify({ count: 1, expiresInHours: -5 }),
    }),
    env
  );
  assert.equal(badHours.status, 400);

  const okIssue = await worker.fetch(
    new Request("https://w.example/api/admin/codes", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
      body: JSON.stringify({ count: 2, expiresInHours: 24, label: "講義録音テスト" }),
    }),
    env
  );
  assert.equal(okIssue.status, 201);
  const { codes } = await okIssue.json();
  assert.equal(codes.length, 2);
  assert.notEqual(env.DB.rows[0].code_hash, codes[0].code);

  const revoke = await worker.fetch(
    new Request("https://w.example/api/admin/codes/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
      body: JSON.stringify({ id: codes[0].id }),
    }),
    env
  );
  assert.equal(revoke.status, 200);

  const list = await worker.fetch(
    new Request("https://w.example/api/admin/codes", {
      headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
    }),
    env
  );
  const listJson = await list.json();
  assert.equal(listJson.codes.find((c) => c.id === codes[0].id).status, "revoked");
  assert.equal(listJson.codes.find((c) => c.id === codes[1].id).status, "active");
});

test("One-time code redemption is atomic (no reuse, no concurrent double-redeem)", async () => {
  const env = makeEnv();
  const issueRes = await worker.fetch(
    new Request("https://w.example/api/admin/codes", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
      body: JSON.stringify({ count: 2, expiresInHours: 24 }),
    }),
    env
  );
  const { codes } = await issueRes.json();

  // Normalized input (lowercase, no hyphens)
  const cleanCode = codes[0].code.toLowerCase().replace(/-/g, "");
  const r1 = await worker.fetch(
    new Request("https://w.example/api/auth/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: cleanCode }),
    }),
    env
  );
  assert.equal(r1.status, 200);
  const s1 = await r1.json();
  assert.ok(s1.sessionToken);

  // Reuse fails
  const r2 = await worker.fetch(
    new Request("https://w.example/api/auth/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: codes[0].code }),
    }),
    env
  );
  assert.equal(r2.status, 403);

  // Concurrent race on second code
  const [raceA, raceB] = await Promise.all([
    worker.fetch(
      new Request("https://w.example/api/auth/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: codes[1].code }),
      }),
      env
    ),
    worker.fetch(
      new Request("https://w.example/api/auth/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: codes[1].code }),
      }),
      env
    ),
  ]);
  assert.deepEqual([raceA.status, raceB.status].sort(), [200, 403]);

  // Tampered session token fails
  const badSess = await worker.fetch(
    new Request("https://w.example/api/auth/session", {
      headers: { Authorization: `Bearer ${s1.sessionToken}tampered` },
    }),
    env
  );
  assert.equal(badSess.status, 401);
});

test("Chunked Google Drive upload (init -> 308 -> resume probe -> 201 completion -> single-upload lock)", async () => {
  const env = makeEnv();
  const issueRes = await worker.fetch(
    new Request("https://w.example/api/admin/codes", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
      body: JSON.stringify({ count: 1, expiresInHours: 24, label: "120m録音楽" }),
    }),
    env
  );
  const { codes } = await issueRes.json();

  const redeemRes = await worker.fetch(
    new Request("https://w.example/api/auth/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: codes[0].code }),
    }),
    env
  );
  const { sessionToken } = await redeemRes.json();

  const totalBytes = 1000;
  const receivedParts = [];
  let driveReceivedBytes = 0;

  await withMockedFetch(async (url, init) => {
    const target = String(url);
    if (target === env.GAS_URL) {
      const payload = JSON.parse(init.body);
      assert.equal(payload.action, "initResumable");
      assert.equal(payload.token, env.GAS_UPLOAD_TOKEN);
      assert.equal(payload.folderId, env.DRIVE_FOLDER_ID);
      assert.equal(payload.fileSize, totalBytes);
      return Response.json({
        ok: true,
        uploadUrl: "https://www.googleapis.com/upload/drive/v3/files?upload_id=session-abc",
      });
    }
    if (target.includes("googleapis.com/upload/drive/v3")) {
      const range = init.headers["Content-Range"];
      if (range.startsWith("bytes */")) {
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${driveReceivedBytes - 1}` },
        });
      }
      const chunk = Buffer.from(init.body);
      receivedParts.push({ range, len: chunk.length });
      driveReceivedBytes += chunk.length;
      if (driveReceivedBytes < totalBytes) {
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${driveReceivedBytes - 1}` },
        });
      }
      return Response.json(
        {
          id: "drive-file-999",
          name: "lecture.webm",
          webViewLink: "https://drive.google.com/file/d/drive-file-999/view",
        },
        { status: 201 }
      );
    }
    throw new Error(`Unexpected URL: ${target}`);
  }, async () => {
    // 1. Init
    const initRes = await worker.fetch(
      new Request("https://w.example/api/upload/init", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ filename: "lecture.webm", mimeType: "audio/webm", fileSize: totalBytes }),
      }),
      env
    );
    assert.equal(initRes.status, 200);
    assert.deepEqual(await initRes.json(), { ok: true, status: "ready", nextOffset: 0 });

    // 2. Chunk 1 (400 bytes -> 308)
    const c1 = await worker.fetch(
      new Request("https://w.example/api/upload/chunk", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/octet-stream",
          "X-Upload-Offset": "0",
        },
        body: new Uint8Array(400),
      }),
      env
    );
    assert.equal(c1.status, 200);
    assert.deepEqual(await c1.json(), { ok: true, status: "incomplete", nextOffset: 400 });

    // 3. Re-init probes resume offset -> 400
    const resumeProbe = await worker.fetch(
      new Request("https://w.example/api/upload/init", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ filename: "lecture.webm", mimeType: "audio/webm", fileSize: totalBytes }),
      }),
      env
    );
    assert.deepEqual(await resumeProbe.json(), { ok: true, status: "ready", nextOffset: 400 });

    // 4. Chunk 2 (remaining 600 bytes -> 201 completed)
    const c2 = await worker.fetch(
      new Request("https://w.example/api/upload/chunk", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/octet-stream",
          "X-Upload-Offset": "400",
        },
        body: new Uint8Array(600),
      }),
      env
    );
    assert.equal(c2.status, 200);
    const done = await c2.json();
    assert.equal(done.status, "completed");
    assert.equal(done.file.id, "drive-file-999");

    // 5. Second upload attempt with same sessionToken MUST be rejected (1 code = 1 upload)
    const secondUpload = await worker.fetch(
      new Request("https://w.example/api/upload/init", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ filename: "second.webm", mimeType: "audio/webm", fileSize: 500 }),
      }),
      env
    );
    assert.equal(secondUpload.status, 403);
  });
});

test("GAS Code.gs syntax & initResumable mock test", () => {
  const gasCode = fs.readFileSync(path.join(ROOT_DIR, "gas/Code.gs"), "utf8");
  new vm.Script(gasCode, { filename: "gas/Code.gs" });

  const ctx = {
    Date,
    Number,
    String,
    Array,
    Object,
    JSON,
    ContentService: {
      MimeType: { JSON: "JSON" },
      createTextOutput(t) {
        return { _t: t, setMimeType() { return this; }, getContent() { return this._t; } };
      },
    },
    PropertiesService: {
      getScriptProperties() {
        return { getProperty: (k) => (k === "UPLOAD_TOKEN" ? "bridge-secret" : null) };
      },
    },
    ScriptApp: { getOAuthToken: () => "oauth-token" },
    DriveApp: { getFolderById: (id) => ({ getId: () => id }) },
    UrlFetchApp: {
      fetch: () => ({
        getResponseCode: () => 200,
        getAllHeaders: () => ({ Location: "https://www.googleapis.com/upload/drive/v3/files?upload_id=ok" }),
      }),
    },
  };
  vm.createContext(ctx);
  vm.runInContext(gasCode, ctx);

  const badTok = JSON.parse(
    ctx.doPost({ postData: { contents: JSON.stringify({ action: "initResumable", token: "wrong" }) } }).getContent()
  );
  assert.equal(badTok.ok, false);

  const okRes = JSON.parse(
    ctx.doPost({
      postData: {
        contents: JSON.stringify({
          action: "initResumable",
          token: "bridge-secret",
          filename: "test.webm",
          mimeType: "audio/webm",
          fileSize: 12345,
        }),
      },
    }).getContent()
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.uploadUrl, "https://www.googleapis.com/upload/drive/v3/files?upload_id=ok");
});

test("GitHub Pages frontend HTML/JS ID integrity and XSS safety", () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, "docs/index.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT_DIR, "docs/app.js"), "utf8");

  assert.equal(/\.innerHTML\s*=/.test(js), false);
  assert.equal(/insertAdjacentHTML/.test(js), false);

  const ids = [...js.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  assert.ok(ids.length > 15);
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `Missing id="${id}" in docs/index.html`);
  }
});

test("Local TCP end-to-end test: serve docs/ + Worker API", async () => {
  const env = makeEnv({ ALLOWED_ORIGIN: "" });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (reqUrl.pathname.startsWith("/api/")) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const workerReq = new Request(reqUrl.toString(), {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
      });
      const workerRes = await worker.fetch(workerReq, env);
      res.writeHead(workerRes.status, Object.fromEntries(workerRes.headers.entries()));
      res.end(Buffer.from(await workerRes.arrayBuffer()));
      return;
    }

    const rel = reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
    const filePath = path.join(ROOT_DIR, "docs", rel);
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const mime = filePath.endsWith(".html")
      ? "text/html; charset=utf-8"
      : filePath.endsWith(".js")
        ? "application/javascript; charset=utf-8"
        : "text/css; charset=utf-8";
    res.writeHead(200, { "Content-Type": mime });
    res.end(fs.readFileSync(filePath));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await withMockedFetch(async (url, init) => {
      const target = String(url);
      if (target === env.GAS_URL) {
        return Response.json({
          ok: true,
          uploadUrl: "https://www.googleapis.com/upload/drive/v3/files?upload_id=e2e",
        });
      }
      if (target.includes("googleapis.com/upload/drive/v3")) {
        return Response.json({ id: "e2e-file", name: "e2e.webm", webViewLink: "https://drive.google.com/file/d/e2e-file/view" });
      }
      throw new Error(`Unexpected external fetch: ${target} (${init?.method})`);
    }, async (realFetch) => {
      const pageRes = await realFetch(`${baseUrl}/`);
      assert.equal(pageRes.status, 200);
      assert.match(await pageRes.text(), /シンプル録音/);

      const issueRes = await realFetch(`${baseUrl}/api/admin/codes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
        body: JSON.stringify({ count: 1 }),
      });
      const { codes } = await issueRes.json();

      const redeemRes = await realFetch(`${baseUrl}/api/auth/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: codes[0].code }),
      });
      const { sessionToken } = await redeemRes.json();

      const initRes = await realFetch(`${baseUrl}/api/upload/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ filename: "e2e.webm", mimeType: "audio/webm", fileSize: 16 }),
      });
      assert.equal(initRes.status, 200);

      const chunkRes = await realFetch(`${baseUrl}/api/upload/chunk`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/octet-stream",
          "X-Upload-Offset": "0",
        },
        body: new Uint8Array(16),
      });
      const chunkJson = await chunkRes.json();
      assert.equal(chunkJson.status, "completed");
      assert.equal(chunkJson.file.id, "e2e-file");
    });
  } finally {
    server.close();
  }
});

// ---- Discord Integration Helpers ----

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function generateEd25519KeyPair() {
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  return {
    privateKey: keyPair.privateKey,
    publicKeyHex: bytesToHex(rawPub),
  };
}

async function signedDiscordRequest(url, payload, { privateKey, timestamp = String(Math.floor(Date.now() / 1000)), signatureOverride } = {}) {
  const rawBody = JSON.stringify(payload);
  let signatureHex = signatureOverride;
  if (signatureHex === undefined) {
    const data = new TextEncoder().encode(timestamp + rawBody);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, data));
    signatureHex = bytesToHex(sig);
  }
  const headers = { "Content-Type": "application/json" };
  if (timestamp !== null) headers["X-Signature-Timestamp"] = timestamp;
  if (signatureHex !== null) headers["X-Signature-Ed25519"] = signatureHex;
  return new Request(url, {
    method: "POST",
    headers,
    body: rawBody,
  });
}

function makeCtx() {
  const tasks = [];
  return {
    tasks,
    waitUntil(promise) {
      tasks.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.all(tasks);
    },
  };
}

function makeDiscordEnv(overrides = {}) {
  return makeEnv({
    DISCORD_BOT_TOKEN: "mock-bot-token",
    DISCORD_PUBLIC_KEY: "",
    DISCORD_ISSUE_CHANNEL_ID: "111222333444555666",
    DISCORD_NOTIFY_CHANNEL_ID: "999888777666555444",
    PUBLIC_APP_URL: "https://nine9-japan.github.io/simple-recorder-web/",
    ...overrides,
  });
}

test("Discord auto-post on admin code issuance (multi-code, error resilience, disabled when token unset)", async () => {
  // 1. Multiple codes -> 1 code = 1 message with allowed_mentions, code, invite URL, expiry, label
  const env = makeDiscordEnv();
  const calls = [];
  await withMockedFetch(async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    return Response.json({ id: `msg-${calls.length}` }, { status: 200 });
  }, async () => {
    const res = await worker.fetch(
      new Request("https://w.example/api/admin/codes", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
        body: JSON.stringify({ count: 2, expiresInHours: 12, label: "Discord投稿テスト" }),
      }),
      env
    );
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal(json.codes.length, 2);
    assert.deepEqual(json.discord, {
      enabled: true,
      channel_id: "999888777666555444",
      posted: 2,
      failed: 0,
      errors: [],
    });

    assert.equal(calls.length, 2);
    for (let i = 0; i < 2; i += 1) {
      const c = calls[i];
      const issued = json.codes[i];
      assert.equal(c.method, "POST");
      assert.equal(c.url, "https://discord.com/api/v10/channels/999888777666555444/messages");
      assert.equal(c.headers.Authorization, "Bot mock-bot-token");
      assert.deepEqual(c.body.allowed_mentions, { parse: [] });
      assert.ok(c.body.content.includes(issued.code));
      assert.ok(c.body.content.includes(`?code=${issued.code}`));
      assert.ok(c.body.content.includes("JST"));
      assert.ok(c.body.content.includes("Discord投稿テスト"));

      const row = env.DB.rows.find((r) => r.id === issued.id);
      assert.equal(row.discord_channel_id, "999888777666555444");
      assert.equal(row.discord_message_id, `msg-${i + 1}`);
      assert.equal(row.discord_deleted_at, null);
    }
  });

  // 2. Discord API 500 -> code issuance still succeeds
  const env500 = makeDiscordEnv();
  await withMockedFetch(async () => {
    return Response.json({ message: "Internal Server Error" }, { status: 500 });
  }, async () => {
    const res = await worker.fetch(
      new Request("https://w.example/api/admin/codes", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env500.ADMIN_SECRET}` },
        body: JSON.stringify({ count: 2, expiresInHours: 24 }),
      }),
      env500
    );
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal(json.codes.length, 2);
    assert.equal(json.discord.enabled, true);
    assert.equal(json.discord.posted, 0);
    assert.equal(json.discord.failed, 2);
    assert.equal(json.discord.errors.length, 2);
    assert.equal(env500.DB.rows.length, 2);
    assert.equal(env500.DB.rows[0].discord_message_id, null);
  });

  // 3. DISCORD_BOT_TOKEN unset -> Discord API not called
  const envNoToken = makeDiscordEnv({ DISCORD_BOT_TOKEN: "" });
  let fetchCalled = false;
  await withMockedFetch(async () => {
    fetchCalled = true;
    throw new Error("Should not call fetch when DISCORD_BOT_TOKEN is unset");
  }, async () => {
    const res = await worker.fetch(
      new Request("https://w.example/api/admin/codes", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${envNoToken.ADMIN_SECRET}` },
        body: JSON.stringify({ count: 1, expiresInHours: 24 }),
      }),
      envNoToken
    );
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal(fetchCalled, false);
    assert.equal(json.discord.enabled, false);
    assert.equal(json.discord.posted, 0);
    assert.equal(json.discord.failed, 0);
  });
});

test("Discord message deleted on redeem (with & without waitUntil, 404 idempotent, 500 retry via scheduled)", async () => {
  const env = makeDiscordEnv();
  const postCalls = [];
  await withMockedFetch(async (url, init) => {
    if (init.method === "POST") {
      postCalls.push(String(url));
      return Response.json({ id: `post-${postCalls.length}` }, { status: 200 });
    }
    throw new Error(`Unexpected ${init.method} ${url}`);
  }, async () => {
    const res = await worker.fetch(
      new Request("https://w.example/api/admin/codes", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
        body: JSON.stringify({ count: 4, expiresInHours: 24 }),
      }),
      env
    );
    assert.equal(res.status, 201);
    const { codes } = await res.json();

    // Case A: redeem with ctx.waitUntil deletes only code[0]
    const deleteCallsA = [];
    const ctx = makeCtx();
    await withMockedFetch(async (url, init) => {
      deleteCallsA.push({ url: String(url), method: init.method });
      return new Response(null, { status: 204 });
    }, async () => {
      const redeemRes = await worker.fetch(
        new Request("https://w.example/api/auth/redeem", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: codes[0].code }),
        }),
        env,
        ctx
      );
      assert.equal(redeemRes.status, 200);
      await ctx.flush();
    });
    assert.deepEqual(deleteCallsA, [
      { url: "https://discord.com/api/v10/channels/999888777666555444/messages/post-1", method: "DELETE" },
    ]);
    assert.ok(env.DB.rows.find((r) => r.id === codes[0].id).discord_deleted_at !== null);
    assert.equal(env.DB.rows.find((r) => r.id === codes[1].id).discord_deleted_at, null);
    assert.equal(env.DB.rows.find((r) => r.id === codes[2].id).discord_deleted_at, null);
    assert.equal(env.DB.rows.find((r) => r.id === codes[3].id).discord_deleted_at, null);

    // Case B: redeem without ctx deletes code[1] synchronously
    const deleteCallsB = [];
    await withMockedFetch(async (url, init) => {
      deleteCallsB.push({ url: String(url), method: init.method });
      return new Response(null, { status: 204 });
    }, async () => {
      const redeemRes = await worker.fetch(
        new Request("https://w.example/api/auth/redeem", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: codes[1].code }),
        }),
        env
      );
      assert.equal(redeemRes.status, 200);
    });
    assert.deepEqual(deleteCallsB, [
      { url: "https://discord.com/api/v10/channels/999888777666555444/messages/post-2", method: "DELETE" },
    ]);
    assert.ok(env.DB.rows.find((r) => r.id === codes[1].id).discord_deleted_at !== null);

    // Case C: Discord 404 is idempotently treated as deleted
    await withMockedFetch(async () => new Response(null, { status: 404 }), async () => {
      const redeemRes = await worker.fetch(
        new Request("https://w.example/api/auth/redeem", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: codes[2].code }),
        }),
        env
      );
      assert.equal(redeemRes.status, 200);
    });
    assert.ok(env.DB.rows.find((r) => r.id === codes[2].id).discord_deleted_at !== null);

    // Case D: Discord 500 leaves discord_deleted_at NULL, then scheduled retries & deletes
    await withMockedFetch(async () => new Response("err", { status: 500 }), async () => {
      const redeemRes = await worker.fetch(
        new Request("https://w.example/api/auth/redeem", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: codes[3].code }),
        }),
        env
      );
      assert.equal(redeemRes.status, 200);
    });
    assert.equal(env.DB.rows.find((r) => r.id === codes[3].id).discord_deleted_at, null);

    const retryCalls = [];
    const cronCtx = makeCtx();
    await withMockedFetch(async (url, init) => {
      retryCalls.push({ url: String(url), method: init.method });
      return new Response(null, { status: 204 });
    }, async () => {
      await worker.scheduled({ cron: "* * * * *" }, env, cronCtx);
      await cronCtx.flush();
    });
    assert.deepEqual(retryCalls, [
      { url: "https://discord.com/api/v10/channels/999888777666555444/messages/post-4", method: "DELETE" },
    ]);
    assert.ok(env.DB.rows.find((r) => r.id === codes[3].id).discord_deleted_at !== null);
  });
});

test("Discord message deleted on admin revoke", async () => {
  const env = makeDiscordEnv();
  let issuedCode;
  await withMockedFetch(async () => Response.json({ id: "revoke-msg-1" }, { status: 200 }), async () => {
    const res = await worker.fetch(
      new Request("https://w.example/api/admin/codes", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
        body: JSON.stringify({ count: 1, expiresInHours: 24 }),
      }),
      env
    );
    assert.equal(res.status, 201);
    issuedCode = (await res.json()).codes[0];
  });

  const deleteCalls = [];
  const ctx = makeCtx();
  await withMockedFetch(async (url, init) => {
    deleteCalls.push({ url: String(url), method: init.method });
    return new Response(null, { status: 204 });
  }, async () => {
    const res = await worker.fetch(
      new Request("https://w.example/api/admin/codes/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ADMIN_SECRET}` },
        body: JSON.stringify({ id: issuedCode.id }),
      }),
      env,
      ctx
    );
    assert.equal(res.status, 200);
    await ctx.flush();
  });

  assert.deepEqual(deleteCalls, [
    { url: "https://discord.com/api/v10/channels/999888777666555444/messages/revoke-msg-1", method: "DELETE" },
  ]);
  assert.ok(env.DB.rows.find((r) => r.id === issuedCode.id).discord_deleted_at !== null);
});

test("Scheduled Cron deletes only expired & undeleted Discord messages", async () => {
  const env = makeDiscordEnv();
  const now = Date.now();
  env.DB.rows.push(
    {
      id: "expired-pending",
      code_hash: "h1",
      code_hint: "AAAA-****-****",
      label: "",
      created_at: now - 10000,
      expires_at: now - 1000,
      used_at: null,
      revoked_at: null,
      session_token_id: null,
      session_expires_at: null,
      drive_session_uri: null,
      drive_filename: null,
      drive_mime_type: null,
      drive_file_size: null,
      upload_completed_at: null,
      drive_file_id: null,
      drive_web_view_link: null,
      used_ip_hash: null,
      discord_channel_id: "ch-1",
      discord_message_id: "msg-expired",
      discord_deleted_at: null,
    },
    {
      id: "active-unused",
      code_hash: "h2",
      code_hint: "BBBB-****-****",
      label: "",
      created_at: now - 9000,
      expires_at: now + 60000,
      used_at: null,
      revoked_at: null,
      session_token_id: null,
      session_expires_at: null,
      drive_session_uri: null,
      drive_filename: null,
      drive_mime_type: null,
      drive_file_size: null,
      upload_completed_at: null,
      drive_file_id: null,
      drive_web_view_link: null,
      used_ip_hash: null,
      discord_channel_id: "ch-1",
      discord_message_id: "msg-active",
      discord_deleted_at: null,
    },
    {
      id: "already-deleted",
      code_hash: "h3",
      code_hint: "CCCC-****-****",
      label: "",
      created_at: now - 8000,
      expires_at: now - 1000,
      used_at: null,
      revoked_at: null,
      session_token_id: null,
      session_expires_at: null,
      drive_session_uri: null,
      drive_filename: null,
      drive_mime_type: null,
      drive_file_size: null,
      upload_completed_at: null,
      drive_file_id: null,
      drive_web_view_link: null,
      used_ip_hash: null,
      discord_channel_id: "ch-1",
      discord_message_id: "msg-done",
      discord_deleted_at: now - 500,
    },
    {
      id: "unlimited-unused",
      code_hash: "h4",
      code_hint: "DDDD-****-****",
      label: "",
      created_at: now - 7000,
      expires_at: null,
      used_at: null,
      revoked_at: null,
      session_token_id: null,
      session_expires_at: null,
      drive_session_uri: null,
      drive_filename: null,
      drive_mime_type: null,
      drive_file_size: null,
      upload_completed_at: null,
      drive_file_id: null,
      drive_web_view_link: null,
      used_ip_hash: null,
      discord_channel_id: "ch-1",
      discord_message_id: "msg-unlimited",
      discord_deleted_at: null,
    }
  );

  const deleteCalls = [];
  await withMockedFetch(async (url, init) => {
    deleteCalls.push({ url: String(url), method: init.method });
    return new Response(null, { status: 204 });
  }, async () => {
    await worker.scheduled({ cron: "* * * * *" }, env);
  });

  assert.deepEqual(deleteCalls, [
    { url: "https://discord.com/api/v10/channels/ch-1/messages/msg-expired", method: "DELETE" },
  ]);
  assert.ok(env.DB.rows.find((r) => r.id === "expired-pending").discord_deleted_at !== null);
  assert.equal(env.DB.rows.find((r) => r.id === "active-unused").discord_deleted_at, null);
  assert.equal(env.DB.rows.find((r) => r.id === "already-deleted").discord_deleted_at, now - 500);
  assert.equal(env.DB.rows.find((r) => r.id === "unlimited-unused").discord_deleted_at, null);
});

test("Discord Interactions: signature verification, missing public key, PING", async () => {
  const { privateKey, publicKeyHex } = await generateEd25519KeyPair();

  // 1. DISCORD_PUBLIC_KEY unset -> 503
  const envNoKey = makeDiscordEnv({ DISCORD_PUBLIC_KEY: "" });
  const res503 = await worker.fetch(
    await signedDiscordRequest("https://w.example/api/discord/interactions", { type: 1 }, { privateKey }),
    envNoKey
  );
  assert.equal(res503.status, 503);

  const env = makeDiscordEnv({ DISCORD_PUBLIC_KEY: publicKeyHex });

  // 2. Missing signature headers -> 401
  const resNoSig = await worker.fetch(
    new Request("https://w.example/api/discord/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: 1 }),
    }),
    env
  );
  assert.equal(resNoSig.status, 401);

  // 3. Invalid signature -> 401
  const resBadSig = await worker.fetch(
    await signedDiscordRequest("https://w.example/api/discord/interactions", { type: 1 }, {
      privateKey,
      signatureOverride: "00".repeat(64),
    }),
    env
  );
  assert.equal(resBadSig.status, 401);

  // 4. Valid PING (type: 1) -> 200 { type: 1 }
  const resPing = await worker.fetch(
    await signedDiscordRequest("https://w.example/api/discord/interactions", { type: 1 }, { privateKey }),
    env
  );
  assert.equal(resPing.status, 200);
  assert.deepEqual(await resPing.json(), { type: 1 });
});

test("Discord Interactions /code: allowed channel (multi-ID), end-to-end redeem deletes post, disallowed channel rejected", async () => {
  const { privateKey, publicKeyHex } = await generateEd25519KeyPair();
  const env = makeDiscordEnv({
    DISCORD_PUBLIC_KEY: publicKeyHex,
    DISCORD_ISSUE_CHANNEL_ID: "111111, 222222",
    DISCORD_NOTIFY_CHANNEL_ID: "999999",
  });

  // 1. Disallowed channel -> no code in D1, no Discord post, ephemeral reject
  let postAttempted = false;
  await withMockedFetch(async () => {
    postAttempted = true;
    throw new Error("Should not post from disallowed channel");
  }, async () => {
    const req = await signedDiscordRequest(
      "https://w.example/api/discord/interactions",
      {
        type: 2,
        channel_id: "333333",
        data: { name: "code", options: [] },
      },
      { privateKey }
    );
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.type, 4);
    assert.equal(body.data.flags, 64);
    assert.equal(postAttempted, false);
    assert.equal(env.DB.rows.length, 0);
  });

  // 2. Allowed channel (second ID in comma-separated list) -> issue -> post to same channel -> save D1 -> ephemeral without code -> redeem deletes post
  const posted = [];
  let issuedPlainCode = "";
  await withMockedFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    posted.push({ url: String(url), method: init.method, body });
    const match = body.content.match(/`([A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})`/);
    assert.ok(match, "Discord message must contain formatted code");
    issuedPlainCode = match[1];
    return Response.json({ id: "slash-msg-1" }, { status: 200 });
  }, async () => {
    const req = await signedDiscordRequest(
      "https://w.example/api/discord/interactions",
      {
        type: 2,
        channel_id: "222222",
        member: { user: { username: "alice" } },
        data: { name: "code", options: [] },
      },
      { privateKey }
    );
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.type, 4);
    assert.equal(body.data.flags, 64);
    assert.ok(!body.data.content.includes(issuedPlainCode), "Ephemeral response must not leak code");

    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, "https://discord.com/api/v10/channels/222222/messages");
    assert.deepEqual(posted[0].body.allowed_mentions, { parse: [] });
    assert.equal(env.DB.rows.length, 1);
    assert.equal(env.DB.rows[0].discord_channel_id, "222222");
    assert.equal(env.DB.rows[0].discord_message_id, "slash-msg-1");
    assert.equal(env.DB.rows[0].label, "alice");
  });

  // 3. Redeeming the /code-issued code deletes the Discord post
  const deleted = [];
  await withMockedFetch(async (url, init) => {
    deleted.push({ url: String(url), method: init.method });
    return new Response(null, { status: 204 });
  }, async () => {
    const redeemRes = await worker.fetch(
      new Request("https://w.example/api/auth/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: issuedPlainCode }),
      }),
      env
    );
    assert.equal(redeemRes.status, 200);
  });
  assert.deepEqual(deleted, [
    { url: "https://discord.com/api/v10/channels/222222/messages/slash-msg-1", method: "DELETE" },
  ]);
  assert.ok(env.DB.rows[0].discord_deleted_at !== null);
});

test("Discord Interactions /code options (expires_hours: 0/12, label, count: 2, out-of-range) and post failure revocation", async () => {
  const { privateKey, publicKeyHex } = await generateEd25519KeyPair();
  const env = makeDiscordEnv({
    DISCORD_PUBLIC_KEY: publicKeyHex,
    DISCORD_ISSUE_CHANNEL_ID: "555555",
  });

  // 1. Out-of-range options rejected ephemerally without DB writes
  for (const badOptions of [
    [{ name: "expires_hours", value: 721 }],
    [{ name: "expires_hours", value: -1 }],
    [{ name: "count", value: 11 }],
    [{ name: "count", value: 0 }],
    [{ name: "label", value: "a".repeat(101) }],
  ]) {
    const req = await signedDiscordRequest(
      "https://w.example/api/discord/interactions",
      { type: 2, channel_id: "555555", data: { name: "code", options: badOptions } },
      { privateKey }
    );
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.type, 4);
    assert.equal(body.data.flags, 64);
    assert.equal(env.DB.rows.length, 0);
  }

  // 2. expires_hours: 0 (unlimited) + label
  const msgContents = [];
  await withMockedFetch(async (_url, init) => {
    msgContents.push(JSON.parse(init.body).content);
    return Response.json({ id: `opt-msg-${msgContents.length}` }, { status: 200 });
  }, async () => {
    const reqUnlimited = await signedDiscordRequest(
      "https://w.example/api/discord/interactions",
      {
        type: 2,
        channel_id: "555555",
        data: {
          name: "code",
          options: [
            { name: "expires_hours", value: 0 },
            { name: "label", value: "無期限テスト" },
          ],
        },
      },
      { privateKey }
    );
    const res = await worker.fetch(reqUnlimited, env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.flags, 64);
    assert.equal(env.DB.rows.length, 1);
    assert.equal(env.DB.rows[0].expires_at, null);
    assert.equal(env.DB.rows[0].label, "無期限テスト");
    assert.ok(msgContents[0].includes("無期限"));

    // 3. expires_hours: 12 + count: 2
    const reqBatch = await signedDiscordRequest(
      "https://w.example/api/discord/interactions",
      {
        type: 2,
        channel_id: "555555",
        data: {
          name: "code",
          options: [
            { name: "expires_hours", value: 12 },
            { name: "count", value: 2 },
            { name: "label", value: "2件発行" },
          ],
        },
      },
      { privateKey }
    );
    const before = Date.now();
    const resBatch = await worker.fetch(reqBatch, env);
    const after = Date.now();
    assert.equal(resBatch.status, 200);
    const bodyBatch = await resBatch.json();
    assert.equal(bodyBatch.data.flags, 64);
    assert.equal(env.DB.rows.length, 3);
    for (const row of env.DB.rows.slice(1)) {
      assert.equal(row.label, "2件発行");
      assert.ok(row.expires_at >= before + 12 * 3600 * 1000 - 1000);
      assert.ok(row.expires_at <= after + 12 * 3600 * 1000 + 1000);
    }
  });

  // 4. Discord POST failure revokes orphaned code and returns ephemeral error
  await withMockedFetch(async () => {
    return Response.json({ message: "Missing Access" }, { status: 403 });
  }, async () => {
    const reqFail = await signedDiscordRequest(
      "https://w.example/api/discord/interactions",
      {
        type: 2,
        channel_id: "555555",
        data: { name: "code", options: [{ name: "label", value: "失敗テスト" }] },
      },
      { privateKey }
    );
    const resFail = await worker.fetch(reqFail, env);
    assert.equal(resFail.status, 200);
    const bodyFail = await resFail.json();
    assert.equal(bodyFail.type, 4);
    assert.equal(bodyFail.data.flags, 64);
    assert.ok(bodyFail.data.content.includes("失敗"));
    const failedRow = env.DB.rows.find((r) => r.label === "失敗テスト");
    assert.ok(failedRow);
    assert.ok(failedRow.revoked_at !== null, "Orphaned code must be revoked on Discord POST failure");
    assert.equal(failedRow.discord_message_id, null);
  });
});

