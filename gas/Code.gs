const DEFAULT_FOLDER_ID = '1dWUZTYz1n64cyUvk93t3hpqfjaNtuAh9';
const SHARED_TOKEN = '';
const ALLOW_CUSTOM_FOLDER_ID = true;

function getExpectedToken_() {
  if (SHARED_TOKEN) {
    return SHARED_TOKEN;
  }
  try {
    const prop = PropertiesService.getScriptProperties().getProperty('UPLOAD_TOKEN');
    return prop ? String(prop).trim() : '';
  } catch (_err) {
    return '';
  }
}

function jsonResponse_(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

function healthPayload_() {
  return {
    ok: true,
    service: 'simple-recorder-web-drive-bridge',
    version: 2,
    supportsResumable: true,
    folderId: DEFAULT_FOLDER_ID,
  };
}

function normalizeMimeType_(mimeType, fallback) {
  const defaultMime = fallback || 'audio/webm';
  const base = String(mimeType || defaultMime).split(';')[0].trim();
  return base || defaultMime;
}

function sanitizeFilename_(name, defaultExtension) {
  const ext = defaultExtension || 'webm';
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .trim();
  const fallback = cleaned || ('recording-' + Date.now() + '.' + ext);
  return fallback.slice(0, 180);
}

function extractHeaderIgnoreCase_(headers, targetName) {
  if (!headers || typeof headers !== 'object') {
    return '';
  }
  const targetLower = String(targetName || '').toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (String(key).toLowerCase() === targetLower) {
      const value = headers[key];
      if (Array.isArray(value)) {
        return value.length > 0 ? String(value[0] || '').trim() : '';
      }
      return String(value || '').trim();
    }
  }
  return '';
}

function handleInitResumable_(payload, folderId) {
  // フォルダ存在確認と Apps Script の Drive OAuth スコープ自動検出を保証
  const folder = DriveApp.getFolderById(folderId);
  folder.getId();
  if (false) {
    // 書き込みスコープ (https://www.googleapis.com/auth/drive) を自動検出させる
    DriveApp.createFile('scope-marker.txt', '');
  }

  const filename = sanitizeFilename_(payload.filename, 'webm');
  const mimeType = normalizeMimeType_(payload.mimeType, 'audio/webm');
  const parsedSize = Number(payload.fileSize);
  const fileSize = Number.isFinite(parsedSize) && parsedSize > 0 ? Math.floor(parsedSize) : 0;

  const headers = {
    Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': mimeType,
  };
  if (fileSize > 0) {
    headers['X-Upload-Content-Length'] = String(fileSize);
  }

  const initUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink&supportsAllDrives=true';
  const initRes = UrlFetchApp.fetch(initUrl, {
    method: 'post',
    headers: headers,
    payload: JSON.stringify({
      name: filename,
      mimeType: mimeType,
      parents: [folderId],
    }),
    muteHttpExceptions: true,
  });

  const statusCode = initRes.getResponseCode();
  if (statusCode !== 200 && statusCode !== 201) {
    return jsonResponse_({
      ok: false,
      error: 'Drive resumable session initiation failed (HTTP ' + statusCode + '): ' + initRes.getContentText(),
    });
  }

  const responseHeaders = typeof initRes.getAllHeaders === 'function'
    ? initRes.getAllHeaders()
    : initRes.getHeaders();
  const sessionUri = extractHeaderIgnoreCase_(responseHeaders, 'location');
  if (!sessionUri) {
    return jsonResponse_({
      ok: false,
      error: 'Resumable upload session URI (Location header) was missing from Drive API response',
    });
  }

  return jsonResponse_({
    ok: true,
    uploadUrl: sessionUri,
    folderId: folderId,
    filename: filename,
  });
}

function doGet() {
  return jsonResponse_(healthPayload_());
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, error: 'Empty request body' });
    }

    const payload = JSON.parse(e.postData.contents);
    const expectedToken = getExpectedToken_();
    if (expectedToken && String(payload.token || '') !== expectedToken) {
      return jsonResponse_({ ok: false, error: 'Unauthorized: invalid token' });
    }

    const folderId = (ALLOW_CUSTOM_FOLDER_ID && payload.folderId)
      ? String(payload.folderId).trim()
      : DEFAULT_FOLDER_ID;

    if (payload.action === 'ping') {
      return jsonResponse_(healthPayload_());
    }

    if (payload.action === 'initResumable') {
      return handleInitResumable_(payload, folderId);
    }

    return jsonResponse_({ ok: false, error: 'Unsupported action' });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
}
