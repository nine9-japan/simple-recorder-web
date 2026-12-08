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
          });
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
          return { id: row.id };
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
