(() => {
  'use strict';

  // デプロイした Cloudflare Worker URL をここに設定すると、画面上の URL 入力欄が自動で非表示になります。
  const FIXED_WORKER_URL = 'https://simple-recorder-web.teikyo-notifier.workers.dev';
  const FIXED_FOLDER_ID = '1dWUZTYz1n64cyUvk93t3hpqfjaNtuAh9';
  const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB (256 KiB の整数倍)
  const TIMESLICE_MS = 10000; // 10秒ごとに IndexedDB へチャンク退避

  const WORKER_URL_KEY = 'simple-recorder-web-worker-url-v1';
  const SESSION_KEY = 'simple-recorder-web-session-v1';
  const DRIVE_AUTO_KEY = 'simple-recorder-web-auto-upload-v1';
  const ADMIN_SECRET_SESSION_KEY = 'simple-recorder-web-admin-secret-v1';
  const ACTIVE_REC_META_KEY = 'simple-recorder-web-active-rec-v1';

  const DB_NAME = 'simple-recorder-web-db';
  const DB_VERSION = 2;
  const RECORDINGS_STORE = 'recordings';
  const CHUNKS_STORE = 'active_chunks';

  const PREFERRED_MIME_TYPES = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];

  // DOM Elements
  const apiStatusBadge = document.getElementById('api-status-badge');
  const workerConfigCard = document.getElementById('worker-config-card');
  const workerUrlInput = document.getElementById('worker-url-input');
  const saveWorkerUrlBtn = document.getElementById('save-worker-url-btn');
  const workerConfigMessage = document.getElementById('worker-config-message');

  const tabRecorderBtn = document.getElementById('tab-recorder-btn');
  const tabAdminBtn = document.getElementById('tab-admin-btn');
  const panelRecorder = document.getElementById('panel-recorder');
  const panelAdmin = document.getElementById('panel-admin');

  const errorBanner = document.getElementById('error-banner');
  const recoveryBanner = document.getElementById('recovery-banner');

  const authLockedView = document.getElementById('auth-locked-view');
  const authActiveView = document.getElementById('auth-active-view');
  const redeemForm = document.getElementById('redeem-form');
  const accessCodeInput = document.getElementById('access-code-input');
  const redeemBtn = document.getElementById('redeem-btn');
  const sessionBadge = document.getElementById('session-badge');
  const sessionDetailText = document.getElementById('session-detail-text');
  const switchCodeBtn = document.getElementById('switch-code-btn');

  const statusBadge = document.getElementById('status-badge');
  const statusText = document.getElementById('status-text');
  const timerEl = document.getElementById('timer');
  const recordingLiveMeta = document.getElementById('recording-live-meta');
  const visualizerCanvas = document.getElementById('visualizer');
  const qualitySelect = document.getElementById('quality-select');
  const recordBtn = document.getElementById('record-btn');
  const recordBtnLabel = document.getElementById('record-btn-label');
  const pauseBtn = document.getElementById('pause-btn');
  const pauseBtnLabel = document.getElementById('pause-btn-label');
  const powerSavingBtn = document.getElementById('power-saving-btn');

  const driveAutoUploadToggle = document.getElementById('drive-auto-upload-toggle');
  const driveStatusBadge = document.getElementById('drive-status-badge');
  const driveHintText = document.getElementById('drive-hint-text');
  const driveFolderLink = document.getElementById('drive-folder-link');

  const recordingCountEl = document.getElementById('recording-count');
  const emptyStateEl = document.getElementById('empty-state');
  const recordingsListEl = document.getElementById('recordings-list');

  const powerSavingOverlay = document.getElementById('power-saving-overlay');
  const powerStatusText = document.getElementById('power-status-text');
  const powerTimer = document.getElementById('power-timer');
  const exitPowerSavingBtn = document.getElementById('exit-power-saving-btn');

  const adminSecretInput = document.getElementById('admin-secret-input');
  const adminRememberSession = document.getElementById('admin-remember-session');
  const adminConnectBtn = document.getElementById('admin-connect-btn');
  const issueForm = document.getElementById('issue-form');
  const issueCountInput = document.getElementById('issue-count');
  const issueHoursSelect = document.getElementById('issue-hours');
  const issueLabelInput = document.getElementById('issue-label');
  const issueBtn = document.getElementById('issue-btn');
  const issuedCodesPanel = document.getElementById('issued-codes-panel');
  const issuedCodesList = document.getElementById('issued-codes-list');
  const adminRefreshBtn = document.getElementById('admin-refresh-btn');
  const adminEmptyText = document.getElementById('admin-empty-text');
  const adminCodesList = document.getElementById('admin-codes-list');

  // State
  let recState = 'idle'; // 'idle' | 'starting' | 'recording' | 'paused' | 'stopping'
  let activeSession = loadStoredSession();
  let autoUploadEnabled = loadAutoUploadSetting();
  let activeUploadsCount = 0;

  let mediaStream = null;
  let mediaRecorder = null;
  let selectedMimeType = '';
  let activeRecordingId = null;
  let activeChunkSeq = 0;
  let savedBytesEstimate = 0;
  let chunkWriteChain = Promise.resolve();
  let finalDurationMs = 0;
  let wakeLockSentinel = null;

  let accumulatedMs = 0;
  let segmentStartMs = 0;
  let timerIntervalId = null;

  let audioContext = null;
  let analyser = null;
  let sourceNode = null;
  let animationFrameId = null;
  let freqData = null;

  let recordings = [];
  const objectUrls = new Map();
  const recordingItemElements = new Map();

  // ---- URL & Storage Helpers ----

  function normalizeBaseUrl(raw) {
    return String(raw || '').trim().replace(/\/+$/, '');
  }

  function isValidHttpUrl(raw) {
    try {
      const parsed = new URL(normalizeBaseUrl(raw));
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  function isWorkerUrlFixed() {
    return isValidHttpUrl(FIXED_WORKER_URL);
  }

  function getWorkerBaseUrl() {
    if (isWorkerUrlFixed()) {
      return normalizeBaseUrl(FIXED_WORKER_URL);
    }
    try {
      return normalizeBaseUrl(window.localStorage.getItem(WORKER_URL_KEY) || '');
    } catch {
      return '';
    }
  }

  function saveWorkerBaseUrl(url) {
    const clean = normalizeBaseUrl(url);
    try {
      window.localStorage.setItem(WORKER_URL_KEY, clean);
    } catch {
      // ignore
    }
    return clean;
  }

  function loadStoredSession() {
    try {
      const raw = window.localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.sessionToken || !parsed.expiresAt) return null;
      if (Date.now() >= Number(parsed.expiresAt)) {
        window.localStorage.removeItem(SESSION_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function saveStoredSession(session) {
    activeSession = session;
    try {
      if (session) {
        window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      } else {
        window.localStorage.removeItem(SESSION_KEY);
      }
    } catch {
      // ignore
    }
  }

  function loadAutoUploadSetting() {
    try {
      const raw = window.localStorage.getItem(DRIVE_AUTO_KEY);
      return raw === null ? true : raw === 'true';
    } catch {
      return true;
    }
  }

  function saveAutoUploadSetting(enabled) {
    autoUploadEnabled = Boolean(enabled);
    try {
      window.localStorage.setItem(DRIVE_AUTO_KEY, autoUploadEnabled ? 'true' : 'false');
    } catch {
      // ignore
    }
  }

  // ---- Formatting & Error Helpers ----

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatDurationHMS(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  }

  function formatDateTime(ms) {
    if (!ms) return '無期限';
    const d = new Date(ms);
    return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatDefaultTitle(ms) {
    const d = new Date(ms);
    return `録音 ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function formatBytes(bytes) {
    const safe = Math.max(0, Number(bytes) || 0);
    if (safe < 1024) return `${safe} B`;
    if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
    return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
  }

  function getExtensionFromMimeType(mimeType) {
    const lower = String(mimeType || '').toLowerCase();
    if (lower.includes('mp4')) return 'm4a';
    if (lower.includes('ogg')) return 'ogg';
    if (lower.includes('wav')) return 'wav';
    return 'webm';
  }

  function sanitizeFilename(name) {
    const cleaned = String(name || '').replace(/[\\/:*?"<>|]+/g, '_').trim();
    return cleaned || 'recording';
  }

  function showError(msg) {
    errorBanner.textContent = msg;
    errorBanner.hidden = false;
  }

  function hideError() {
    errorBanner.textContent = '';
    errorBanner.hidden = true;
  }

  function showRecovery(msg) {
    recoveryBanner.textContent = msg;
    recoveryBanner.hidden = false;
  }

  function setConfigNotice(msg, isErr) {
    if (!msg) {
      workerConfigMessage.textContent = '';
      workerConfigMessage.hidden = true;
      return;
    }
    workerConfigMessage.textContent = msg;
    workerConfigMessage.style.color = isErr ? 'var(--error)' : 'var(--success)';
    workerConfigMessage.hidden = false;
  }

  function switchTab(target) {
    hideError();
    const isRec = target === 'recorder';
    tabRecorderBtn.classList.toggle('active', isRec);
    tabAdminBtn.classList.toggle('active', !isRec);
    tabRecorderBtn.setAttribute('aria-selected', isRec ? 'true' : 'false');
    tabAdminBtn.setAttribute('aria-selected', isRec ? 'false' : 'true');
    panelRecorder.hidden = !isRec;
    panelAdmin.hidden = isRec;
  }

  // ---- API Helpers ----

  async function requestJson(url, options) {
    const res = await fetch(url, options);
    const raw = await res.text();
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(`サーバーから JSON 応答を得られませんでした (HTTP ${res.status})`);
    }
    if (!res.ok || !data || !data.ok) {
      const err = new Error((data && data.error) || `通信エラー (HTTP ${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function requireWorkerBaseUrl() {
    const base = getWorkerBaseUrl();
    if (!isValidHttpUrl(base)) {
      throw new Error('先に Cloudflare Worker URL を入力して「保存・接続確認」を押してください。');
    }
    return base;
  }

  async function checkApiHealth(baseUrl) {
    if (!isValidHttpUrl(baseUrl)) {
      apiStatusBadge.className = 'badge badge-neutral';
      apiStatusBadge.textContent = 'URL 未設定';
      return false;
    }
    apiStatusBadge.className = 'badge badge-warn';
    apiStatusBadge.textContent = '接続確認中...';
    try {
      const data = await requestJson(`${baseUrl}/api/health`);
      if (data.folderId) {
        driveFolderLink.href = `https://drive.google.com/drive/folders/${encodeURIComponent(data.folderId)}`;
      }
      if (!data.dbReady || !data.gasConfigured) {
        apiStatusBadge.className = 'badge badge-warn';
        apiStatusBadge.textContent = !data.dbReady ? 'DB 未設定' : 'GAS 未設定';
        setConfigNotice('Worker に接続しましたが、D1 (DB) または GAS_URL が未設定です。', true);
        return true;
      }
      apiStatusBadge.className = 'badge badge-success';
      apiStatusBadge.textContent = '接続済み';
      setConfigNotice('Worker に正常に接続できました。', false);
      return true;
    } catch (err) {
      apiStatusBadge.className = 'badge badge-error';
      apiStatusBadge.textContent = '接続エラー';
      setConfigNotice(`接続できませんでした: ${err.message}`, true);
      return false;
    }
  }

  async function verifyStoredSession() {
    if (!activeSession) return;
    const baseUrl = getWorkerBaseUrl();
    if (!isValidHttpUrl(baseUrl)) return;

    try {
      const data = await requestJson(`${baseUrl}/api/auth/session`, {
        headers: { Authorization: `Bearer ${activeSession.sessionToken}` },
      });
      saveStoredSession({
        ...activeSession,
        expiresAt: data.expiresAt,
        label: data.label,
        uploadCompleted: Boolean(data.uploadCompleted),
      });
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        saveStoredSession(null);
      }
    }
    updateAuthAndControlsUI();
  }

  function hasActiveRecordingPermission() {
    return Boolean(
      activeSession &&
      activeSession.sessionToken &&
      Number(activeSession.expiresAt) > Date.now() &&
      !activeSession.uploadCompleted
    );
  }

  function updateAuthAndControlsUI() {
    const canRecord = hasActiveRecordingPermission();

    if (activeSession && Number(activeSession.expiresAt) > Date.now()) {
      authLockedView.hidden = true;
      authActiveView.hidden = false;
      if (activeSession.uploadCompleted) {
        sessionBadge.className = 'badge badge-neutral';
        sessionBadge.textContent = '1回分アップロード完了済み';
        sessionDetailText.textContent = '新しく録音・保存するには次のコードを入力してください';
      } else {
        sessionBadge.className = 'badge badge-success';
        sessionBadge.textContent = '利用許可済み';
        sessionDetailText.textContent = `有効期限: ${formatDateTime(activeSession.expiresAt)} ・ アップロード残り 1 回`;
      }
    } else {
      authLockedView.hidden = false;
      authActiveView.hidden = true;
    }

    const isRecordingOrPaused = recState === 'recording' || recState === 'paused';
    const isBusy = recState === 'starting' || recState === 'stopping';

    statusBadge.dataset.state = isRecordingOrPaused ? recState : 'idle';
    if (recState === 'starting') {
      statusText.textContent = '準備中...';
      recordBtnLabel.textContent = '準備中...';
    } else if (recState === 'recording') {
      statusText.textContent = '録音中';
      recordBtnLabel.textContent = '録音停止';
    } else if (recState === 'paused') {
      statusText.textContent = '一時停止中';
      recordBtnLabel.textContent = '録音停止';
    } else if (recState === 'stopping') {
      statusText.textContent = '保存中...';
      recordBtnLabel.textContent = '保存中...';
    } else {
      statusText.textContent = '待機中';
      recordBtnLabel.textContent = canRecord ? '録音開始' : 'コード認証後に録音可能';
    }

    recordBtn.dataset.recording = isRecordingOrPaused ? 'true' : 'false';
    recordBtn.disabled = isBusy || (!isRecordingOrPaused && !canRecord);
    qualitySelect.disabled = isRecordingOrPaused || isBusy;

    const canPause = Boolean(mediaRecorder && typeof mediaRecorder.pause === 'function');
    if (isRecordingOrPaused && canPause) {
      pauseBtn.hidden = false;
      pauseBtn.disabled = false;
      pauseBtnLabel.textContent = recState === 'paused' ? '再開' : '一時停止';
    } else {
      pauseBtn.hidden = true;
      pauseBtn.disabled = true;
    }

    powerSavingBtn.hidden = !isRecordingOrPaused;
    powerStatusText.textContent = recState === 'paused' ? '一時停止中' : '省電力録音中';

    updateDriveUI();
  }

  function updateDriveUI() {
    driveAutoUploadToggle.checked = autoUploadEnabled;
    if (activeUploadsCount > 0) {
      driveStatusBadge.className = 'badge badge-info';
      driveStatusBadge.textContent = 'アップロード中...';
      driveHintText.textContent = '4 MiB チャンクで Google Drive へ送信しています';
    } else if (!autoUploadEnabled) {
      driveStatusBadge.className = 'badge badge-neutral';
      driveStatusBadge.textContent = 'OFF';
      driveHintText.textContent = '自動アップロードは無効です（録音一覧から手動保存可能）';
    } else if (hasActiveRecordingPermission()) {
      driveStatusBadge.className = 'badge badge-success';
      driveStatusBadge.textContent = '自動保存 ON';
      driveHintText.textContent = '録音停止後に 4 MiB チャンクで指定フォルダへ自動保存します';
    } else {
      driveStatusBadge.className = 'badge badge-warn';
      driveStatusBadge.textContent = 'コード認証待ち';
      driveHintText.textContent = 'ワンタイムコード認証後に自動保存が有効になります';
    }
  }

  // ---- IndexedDB Persistence ----

  function openDb() {
    return new Promise((resolve, reject) => {
      if (typeof window.indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(RECORDINGS_STORE)) {
          db.createObjectStore(RECORDINGS_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
          db.createObjectStore(CHUNKS_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB error'));
    });
  }

  async function dbGetAll(storeName) {
    let db = null;
    try {
      db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return [];
    } finally {
      if (db) db.close();
    }
  }

  async function dbPut(storeName, value) {
    let db = null;
    try {
      db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore storage errors
    } finally {
      if (db) db.close();
    }
  }

  async function dbDelete(storeName, key) {
    let db = null;
    try {
      db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore
    } finally {
      if (db) db.close();
    }
  }

  async function clearChunksForSession(sessionId) {
    const all = await dbGetAll(CHUNKS_STORE);
    const targets = all.filter((c) => c && c.sessionId === sessionId);
    for (const c of targets) {
      await dbDelete(CHUNKS_STORE, c.id);
    }
    try {
      window.localStorage.removeItem(ACTIVE_REC_META_KEY);
    } catch {
      // ignore
    }
  }

  async function putRecordingInDb(record) {
    await dbPut(RECORDINGS_STORE, {
      id: record.id,
      title: record.title,
      createdAt: record.createdAt,
      durationMs: record.durationMs,
      mimeType: record.mimeType,
      size: record.size,
      blob: record.blob,
      driveStatus: record.driveStatus || 'idle',
      driveFileUrl: record.driveFileUrl || null,
      driveError: record.driveError || null,
      uploadProgress: record.uploadProgress || 0,
      isRecovered: Boolean(record.isRecovered),
    });
  }

  // ---- Timer & Wake Lock ----

  function getElapsedMs() {
    if (recState === 'recording') {
      return accumulatedMs + (performance.now() - segmentStartMs);
    }
    return accumulatedMs;
  }

  function renderTimer() {
    const formatted = formatDurationHMS(getElapsedMs());
    timerEl.textContent = formatted;
    powerTimer.textContent = formatted;
    if (recState === 'recording' || recState === 'paused') {
      recordingLiveMeta.textContent = `保護済み容量 ${formatBytes(savedBytesEstimate)} ・ 10秒ごと自動保存`;
    }
  }

  function startTimer() {
    clearInterval(timerIntervalId);
    accumulatedMs = 0;
    segmentStartMs = performance.now();
    renderTimer();
    timerIntervalId = setInterval(renderTimer, 200);
  }

  function pauseTimer() {
    if (recState === 'recording') {
      accumulatedMs += performance.now() - segmentStartMs;
    }
    clearInterval(timerIntervalId);
    renderTimer();
  }

  function resumeTimer() {
    clearInterval(timerIntervalId);
    segmentStartMs = performance.now();
    renderTimer();
    timerIntervalId = setInterval(renderTimer, 200);
  }

  function resetTimer() {
    clearInterval(timerIntervalId);
    timerIntervalId = null;
    accumulatedMs = 0;
    segmentStartMs = 0;
    timerEl.textContent = '00:00:00';
    powerTimer.textContent = '00:00:00';
    recordingLiveMeta.textContent = '最大120分録音対応（48 kbps ≒ 約 43 MB）';
  }

  async function acquireWakeLock() {
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
    } catch {
      wakeLockSentinel = null;
    }
  }

  function releaseWakeLock() {
    if (wakeLockSentinel) {
      wakeLockSentinel.release().catch(() => {});
      wakeLockSentinel = null;
    }
  }

  // ---- Visualizer ----

  function drawIdleVisualizer() {
    const ctx = visualizerCanvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = visualizerCanvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || 480));
    const h = Math.max(1, Math.round(rect.height || 64));
    visualizerCanvas.width = Math.round(w * dpr);
    visualizerCanvas.height = Math.round(h * dpr);
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#cbd5e1';
    const bars = 32;
    const gap = 4;
    const barW = Math.max(2, (w - gap * (bars - 1)) / bars);
    for (let i = 0; i < bars; i += 1) {
      ctx.fillRect(i * (barW + gap), h / 2 - 2, barW, 4);
    }
    ctx.restore();
  }

  function drawLiveFrame() {
    if (recState !== 'recording' || !analyser || !freqData) {
      animationFrameId = null;
      return;
    }
    const ctx = visualizerCanvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = visualizerCanvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || 480));
    const h = Math.max(1, Math.round(rect.height || 64));
    visualizerCanvas.width = Math.round(w * dpr);
    visualizerCanvas.height = Math.round(h * dpr);
    analyser.getByteFrequencyData(freqData);
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#e11d48';
    const bars = Math.min(32, freqData.length);
    const gap = 4;
    const barW = Math.max(2, (w - gap * (bars - 1)) / bars);
    const maxH = Math.max(8, h - 8);
    for (let i = 0; i < bars; i += 1) {
      const barH = Math.max(4, (freqData[i] / 255) * maxH);
      ctx.fillRect(i * (barW + gap), (h - barH) / 2, barW, barH);
    }
    ctx.restore();
    animationFrameId = requestAnimationFrame(drawLiveFrame);
  }

  function setupVisualizer(stream) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      audioContext = new AudioCtx();
      if (audioContext.state === 'suspended') {
        audioContext.resume().catch(() => {});
      }
      sourceNode = audioContext.createMediaStreamSource(stream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 128;
      sourceNode.connect(analyser);
      freqData = new Uint8Array(analyser.frequencyBinCount);
      animationFrameId = requestAnimationFrame(drawLiveFrame);
    } catch {
      teardownVisualizer();
    }
  }

  function teardownVisualizer() {
    if (animationFrameId !== null) {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = null;
    }
    if (sourceNode) {
      try { sourceNode.disconnect(); } catch { /* ignore */ }
      sourceNode = null;
    }
    analyser = null;
    freqData = null;
    if (audioContext) {
      audioContext.close().catch(() => {});
      audioContext = null;
    }
    drawIdleVisualizer();
  }

  // ---- Recording Lifecycle ----

  function pickSupportedMimeType() {
    if (typeof window.MediaRecorder === 'undefined' || typeof window.MediaRecorder.isTypeSupported !== 'function') {
      return '';
    }
    for (const type of PREFERRED_MIME_TYPES) {
      if (window.MediaRecorder.isTypeSupported(type)) return type;
    }
    return '';
  }

  function stopMediaStream() {
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) track.stop();
      mediaStream = null;
    }
  }

  function cleanupActiveRecording() {
    stopMediaStream();
    teardownVisualizer();
    resetTimer();
    releaseWakeLock();
    powerSavingOverlay.hidden = true;
    mediaRecorder = null;
    selectedMimeType = '';
    activeRecordingId = null;
    activeChunkSeq = 0;
    savedBytesEstimate = 0;
    finalDurationMs = 0;
  }

  async function startRecording() {
    if (recState !== 'idle') return;
    hideError();

    if (!hasActiveRecordingPermission()) {
      showError('録音を開始する前に、ワンタイム利用コードを認証してください。');
      return;
    }

    recState = 'starting';
    updateAuthAndControlsUI();

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      recState = 'idle';
      updateAuthAndControlsUI();
      showError(`マイクにアクセスできませんでした (${err.name || 'Error'})。サイト設定でマイク許可を確認してください。`);
      return;
    }

    try {
      mediaStream = stream;
      selectedMimeType = pickSupportedMimeType();
      const bps = Number(qualitySelect.value) || 48000;
      const options = selectedMimeType
        ? { mimeType: selectedMimeType, audioBitsPerSecond: bps }
        : { audioBitsPerSecond: bps };

      mediaRecorder = new window.MediaRecorder(mediaStream, options);
      activeRecordingId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `rec-${Date.now()}`;
      activeChunkSeq = 0;
      savedBytesEstimate = 0;
      chunkWriteChain = Promise.resolve();
      finalDurationMs = 0;

      const createdAt = Date.now();
      try {
        window.localStorage.setItem(
          ACTIVE_REC_META_KEY,
          JSON.stringify({ id: activeRecordingId, createdAt, mimeType: selectedMimeType })
        );
      } catch {
        // ignore
      }

      const currentId = activeRecordingId;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          const seq = activeChunkSeq;
          activeChunkSeq += 1;
          savedBytesEstimate += event.data.size;
          const chunkBlob = event.data;
          chunkWriteChain = chunkWriteChain.then(() =>
            dbPut(CHUNKS_STORE, {
              id: `${currentId}:${seq}`,
              sessionId: currentId,
              seq,
              mimeType: chunkBlob.type || selectedMimeType,
              createdAt,
              blob: chunkBlob,
            })
          );
        }
      };

      mediaRecorder.onerror = () => {
        cleanupActiveRecording();
        recState = 'idle';
        updateAuthAndControlsUI();
        showError('録音中にエラーが発生しました。');
      };

      mediaRecorder.onstop = async () => {
        const durationMs = finalDurationMs > 0 ? finalDurationMs : getElapsedMs();
        const fallbackMime = mediaRecorder?.mimeType || selectedMimeType || 'audio/webm';
        await chunkWriteChain;

        const allChunks = await dbGetAll(CHUNKS_STORE);
        const sessionChunks = allChunks
          .filter((c) => c && c.sessionId === currentId && c.blob instanceof Blob)
          .sort((a, b) => a.seq - b.seq);

        const firstType = sessionChunks[0]?.blob?.type || '';
        const actualMime = firstType || fallbackMime;
        const blob = new Blob(sessionChunks.map((c) => c.blob), { type: actualMime });

        await clearChunksForSession(currentId);
        cleanupActiveRecording();
        recState = 'idle';
        updateAuthAndControlsUI();

        if (blob.size === 0) {
          showError('録音データが空のため保存できませんでした。');
          return;
        }

        const record = {
          id: currentId,
          title: formatDefaultTitle(createdAt),
          createdAt,
          durationMs,
          mimeType: actualMime,
          size: blob.size,
          blob,
          driveStatus: 'idle',
          driveFileUrl: null,
          driveError: null,
          uploadProgress: 0,
          isRecovered: false,
        };

        recordings.unshift(record);
        recordingsListEl.prepend(createRecordingItemElement(record));
        updateListMetaUI();
        await putRecordingInDb(record);

        if (autoUploadEnabled && hasActiveRecordingPermission()) {
          void uploadRecordToDrive(record, { triggeredManually: false });
        }
      };

      mediaRecorder.start(TIMESLICE_MS);
      recState = 'recording';
      startTimer();
      setupVisualizer(mediaStream);
      void acquireWakeLock();
      updateAuthAndControlsUI();
    } catch {
      cleanupActiveRecording();
      recState = 'idle';
      updateAuthAndControlsUI();
      showError('録音の開始に失敗しました。対応ブラウザか確認してください。');
    }
  }

  function togglePause() {
    if (!mediaRecorder) return;
    if (recState === 'recording') {
      mediaRecorder.pause();
      pauseTimer();
      recState = 'paused';
      updateAuthAndControlsUI();
    } else if (recState === 'paused') {
      mediaRecorder.resume();
      recState = 'recording';
      resumeTimer();
      animationFrameId = requestAnimationFrame(drawLiveFrame);
      updateAuthAndControlsUI();
    }
  }

  function stopRecording() {
    if (recState !== 'recording' && recState !== 'paused') return;
    finalDurationMs = getElapsedMs();
    recState = 'stopping';
    clearInterval(timerIntervalId);
    updateAuthAndControlsUI();

    if (!mediaRecorder || mediaRecorder.state === 'inactive') {
      cleanupActiveRecording();
      recState = 'idle';
      updateAuthAndControlsUI();
      return;
    }

    try {
      mediaRecorder.stop();
    } catch {
      cleanupActiveRecording();
      recState = 'idle';
      updateAuthAndControlsUI();
      showError('録音の停止に失敗しました。');
    }
  }

  // ---- Chunked Google Drive Upload via Worker ----

  function updateRecordingDriveRow(record) {
    const refs = recordingItemElements.get(record.id);
    if (!refs) return;
    const { driveStatusEl, driveBtn } = refs;
    const status = record.driveStatus || 'idle';

    driveStatusEl.replaceChildren();
    driveStatusEl.dataset.driveStatus = status;

    if (status === 'uploading') {
      driveStatusEl.hidden = false;
      const pct = Math.min(100, Math.max(0, Math.round((record.uploadProgress || 0) * 100)));
      const label = document.createElement('div');
      label.textContent = `Google Drive に送信中... ${pct}%`;
      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = 'progress-fill';
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      driveStatusEl.append(label, track);

      driveBtn.disabled = true;
      driveBtn.textContent = '送信中...';
    } else if (status === 'uploaded') {
      driveStatusEl.hidden = false;
      if (record.driveFileUrl) {
        const link = document.createElement('a');
        link.className = 'text-link';
        link.href = record.driveFileUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Drive 保存済み ↗';
        driveStatusEl.appendChild(link);
      } else {
        driveStatusEl.textContent = 'Drive 保存済み';
      }
      driveBtn.disabled = true;
      driveBtn.textContent = '保存済み';
    } else if (status === 'error') {
      driveStatusEl.hidden = false;
      driveStatusEl.textContent = `Drive エラー: ${record.driveError || '送信に失敗しました'}`;
      driveBtn.disabled = false;
      driveBtn.textContent = '再試行';
    } else {
      driveStatusEl.hidden = true;
      driveBtn.disabled = false;
      driveBtn.textContent = 'Drive に保存';
    }
  }

  async function uploadRecordToDrive(record, { triggeredManually }) {
    if (!record || record.driveStatus === 'uploading') return;

    let baseUrl;
    try {
      baseUrl = requireWorkerBaseUrl();
    } catch (err) {
      record.driveStatus = 'error';
      record.driveError = err.message;
      updateRecordingDriveRow(record);
      await putRecordingInDb(record);
      return;
    }

    if (!hasActiveRecordingPermission()) {
      const msg = 'アップロードするには有効なワンタイムコードを認証してください。';
      record.driveStatus = 'error';
      record.driveError = msg;
      updateRecordingDriveRow(record);
      await putRecordingInDb(record);
      if (triggeredManually) showError(msg);
      return;
    }

    const ext = getExtensionFromMimeType(record.mimeType);
    const filename = `${sanitizeFilename(record.title)}.${ext}`;
    const totalSize = record.blob.size;
    const token = activeSession.sessionToken;

    record.driveStatus = 'uploading';
    record.driveError = null;
    record.uploadProgress = 0;
    activeUploadsCount += 1;
    updateDriveUI();
    updateRecordingDriveRow(record);

    try {
      let initRes = await requestJson(`${baseUrl}/api/upload/init`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          filename,
          mimeType: record.mimeType,
          fileSize: totalSize,
        }),
      });

      if (initRes.status === 'completed' && initRes.file) {
        record.driveStatus = 'uploaded';
        record.driveFileUrl = initRes.file.webViewLink || null;
        record.uploadProgress = 1;
        saveStoredSession({ ...activeSession, uploadCompleted: true });
        updateAuthAndControlsUI();
        updateRecordingDriveRow(record);
        await putRecordingInDb(record);
        return;
      }

      let offset = Number(initRes.nextOffset) || 0;
      let refreshedExpired = false;

      while (offset < totalSize) {
        const end = Math.min(totalSize, offset + UPLOAD_CHUNK_SIZE);
        const chunkBlob = record.blob.slice(offset, end);

        let chunkRes;
        try {
          chunkRes = await requestJson(`${baseUrl}/api/upload/chunk`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              'X-Upload-Offset': String(offset),
            },
            body: chunkBlob,
          });
        } catch (err) {
          if (err.status === 410 && !refreshedExpired) {
            refreshedExpired = true;
            initRes = await requestJson(`${baseUrl}/api/upload/init`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                filename,
                mimeType: record.mimeType,
                fileSize: totalSize,
              }),
            });
            offset = Number(initRes.nextOffset) || 0;
            continue;
          }
          throw err;
        }

        if (chunkRes.status === 'completed' && chunkRes.file) {
          record.driveStatus = 'uploaded';
          record.driveFileUrl = chunkRes.file.webViewLink || null;
          record.uploadProgress = 1;
          saveStoredSession({ ...activeSession, uploadCompleted: true });
          updateAuthAndControlsUI();
          updateRecordingDriveRow(record);
          await putRecordingInDb(record);
          return;
        }

        offset = Number(chunkRes.nextOffset) || end;
        record.uploadProgress = Math.min(0.99, offset / totalSize);
        updateRecordingDriveRow(record);
      }
    } catch (err) {
      record.driveStatus = 'error';
      record.driveError = err.message || 'アップロードに失敗しました。';
      updateRecordingDriveRow(record);
      await putRecordingInDb(record);
      if (err.status === 401 || err.status === 403) {
        void verifyStoredSession();
      }
    } finally {
      activeUploadsCount = Math.max(0, activeUploadsCount - 1);
      updateDriveUI();
    }
  }

  // ---- Recordings List UI ----

  function updateListMetaUI() {
    recordingCountEl.textContent = String(recordings.length);
    emptyStateEl.hidden = recordings.length > 0;
  }

  function createRecordingItemElement(record) {
    const li = document.createElement('li');
    li.className = 'recording-item';

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'recording-title';
    titleInput.value = record.title;
    titleInput.maxLength = 120;
    titleInput.setAttribute('aria-label', '録音タイトル');

    const meta = document.createElement('div');
    meta.className = 'hint-text';
    const recoveredLabel = record.isRecovered ? ' ・ 自動復元' : '';
    meta.textContent = `${formatDateTime(record.createdAt)} ・ ${formatDurationHMS(record.durationMs)} ・ ${formatBytes(record.size)}${recoveredLabel}`;

    let url = objectUrls.get(record.id);
    if (!url) {
      url = URL.createObjectURL(record.blob);
      objectUrls.set(record.id, url);
    }

    const audioEl = document.createElement('audio');
    audioEl.className = 'recording-audio';
    audioEl.controls = true;
    audioEl.preload = 'metadata';
    audioEl.src = url;

    const driveStatusEl = document.createElement('div');
    driveStatusEl.className = 'recording-drive-status';
    driveStatusEl.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'recording-actions';

    const ext = getExtensionFromMimeType(record.mimeType);

    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'btn btn-small btn-secondary';
    shareBtn.textContent = '共有';
    shareBtn.addEventListener('click', () => shareRecording(record));

    const driveBtn = document.createElement('button');
    driveBtn.type = 'button';
    driveBtn.className = 'btn btn-small btn-primary';
    driveBtn.textContent = 'Drive に保存';
    driveBtn.addEventListener('click', () => uploadRecordToDrive(record, { triggeredManually: true }));

    const downloadLink = document.createElement('a');
    downloadLink.className = 'btn btn-small btn-secondary';
    downloadLink.href = url;
    downloadLink.download = `${sanitizeFilename(record.title)}.${ext}`;
    downloadLink.textContent = 'ダウンロード';

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn btn-small btn-danger';
    deleteBtn.textContent = '削除';
    deleteBtn.addEventListener('click', () => {
      audioEl.pause();
      audioEl.removeAttribute('src');
      const cached = objectUrls.get(record.id);
      if (cached) {
        URL.revokeObjectURL(cached);
        objectUrls.delete(record.id);
      }
      recordings = recordings.filter((item) => item.id !== record.id);
      recordingItemElements.delete(record.id);
      li.remove();
      updateListMetaUI();
      void dbDelete(RECORDINGS_STORE, record.id);
    });

    actions.append(shareBtn, driveBtn, downloadLink, deleteBtn);
    recordingItemElements.set(record.id, { driveStatusEl, driveBtn });
    updateRecordingDriveRow(record);

    const commitTitle = () => {
      const trimmed = titleInput.value.trim();
      if (!trimmed) {
        titleInput.value = record.title;
        return;
      }
      if (trimmed !== record.title) {
        record.title = trimmed;
        downloadLink.download = `${sanitizeFilename(trimmed)}.${ext}`;
        void putRecordingInDb(record);
      }
    };
    titleInput.addEventListener('change', commitTitle);
    titleInput.addEventListener('blur', commitTitle);

    li.append(titleInput, meta, audioEl, driveStatusEl, actions);
    return li;
  }

  async function shareRecording(record) {
    hideError();
    const ext = getExtensionFromMimeType(record.mimeType);
    const filename = `${sanitizeFilename(record.title)}.${ext}`;
    const mime = String(record.mimeType || 'audio/webm').split(';')[0].trim();
    if (typeof navigator.share === 'function' && typeof window.File === 'function') {
      const file = new window.File([record.blob], filename, { type: mime });
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ title: record.title, files: [file] });
        } catch (err) {
          if (err?.name !== 'AbortError') showError('共有に失敗しました。');
        }
        return;
      }
    }
    if (record.driveFileUrl && navigator.clipboard) {
      await navigator.clipboard.writeText(record.driveFileUrl);
      showRecovery('Drive 保存済みリンクをクリップボードにコピーしました。');
      return;
    }
    showError('このブラウザは直接共有に対応していません。ダウンロードまたは Drive 保存後に共有してください。');
  }

  // ---- Auth & Admin Handlers ----

  async function handleRedeemSubmit(event) {
    event.preventDefault();
    hideError();
    let baseUrl;
    try {
      baseUrl = requireWorkerBaseUrl();
    } catch (err) {
      showError(err.message);
      return;
    }

    const code = accessCodeInput.value.trim();
    if (!code) {
      showError('ワンタイムコードを入力してください。');
      return;
    }

    redeemBtn.disabled = true;
    redeemBtn.textContent = '認証中...';

    try {
      const data = await requestJson(`${baseUrl}/api/auth/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });

      saveStoredSession({
        sessionToken: data.sessionToken,
        expiresAt: data.expiresAt,
        label: data.label || '',
        uploadCompleted: false,
      });
      accessCodeInput.value = '';
      updateAuthAndControlsUI();
    } catch (err) {
      showError(err.message || 'コード認証に失敗しました。');
    } finally {
      redeemBtn.disabled = false;
      redeemBtn.textContent = 'コードで認証';
    }
  }

  function getAdminSecret() {
    return adminSecretInput.value.trim();
  }

  function syncAdminSecretStorage() {
    try {
      if (adminRememberSession.checked && getAdminSecret()) {
        window.sessionStorage.setItem(ADMIN_SECRET_SESSION_KEY, getAdminSecret());
      } else {
        window.sessionStorage.removeItem(ADMIN_SECRET_SESSION_KEY);
      }
    } catch {
      // ignore
    }
  }

  function adminStatusBadge(status) {
    switch (status) {
      case 'active': return { text: '未使用', cls: 'badge badge-success' };
      case 'in_session': return { text: '利用中', cls: 'badge badge-info' };
      case 'completed': return { text: 'Drive 保存完了', cls: 'badge badge-neutral' };
      case 'used': return { text: '使用済み', cls: 'badge badge-neutral' };
      case 'expired': return { text: '期限切れ', cls: 'badge badge-warn' };
      case 'revoked': return { text: '失効', cls: 'badge badge-error' };
      default: return { text: status || '不明', cls: 'badge badge-neutral' };
    }
  }

  function renderAdminCodes(codes) {
    adminCodesList.replaceChildren();
    adminEmptyText.hidden = codes.length > 0;

    for (const item of codes) {
      const row = document.createElement('div');
      row.className = 'history-item';

      const left = document.createElement('div');
      const top = document.createElement('div');
      top.className = 'inline-row';

      const hint = document.createElement('span');
      hint.className = 'issued-code-text';
      hint.textContent = item.hint;

      const meta = adminStatusBadge(item.status);
      const badge = document.createElement('span');
      badge.className = meta.cls;
      badge.textContent = meta.text;

      top.append(hint, badge);
      if (item.label) {
        const lbl = document.createElement('span');
        lbl.className = 'hint-text';
        lbl.textContent = item.label;
        top.appendChild(lbl);
      }

      const sub = document.createElement('div');
      sub.className = 'hint-text';
      const parts = [`作成: ${formatDateTime(item.createdAt)}`, `期限: ${formatDateTime(item.expiresAt)}`];
      if (item.uploadCompletedAt) parts.push(`保存: ${formatDateTime(item.uploadCompletedAt)}`);
      sub.textContent = parts.join(' ・ ');

      left.append(top, sub);
      row.appendChild(left);

      const right = document.createElement('div');
      right.className = 'inline-row';
      if (item.driveWebViewLink) {
        const link = document.createElement('a');
        link.className = 'text-link';
        link.href = item.driveWebViewLink;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Drive ↗';
        right.appendChild(link);
      }
      if (item.status === 'active' || item.status === 'in_session') {
        const revokeBtn = document.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.className = 'btn btn-small btn-danger';
        revokeBtn.textContent = '失効させる';
        revokeBtn.addEventListener('click', () => revokeCode(item.id));
        right.appendChild(revokeBtn);
      }
      if (right.childNodes.length > 0) row.appendChild(right);

      adminCodesList.appendChild(row);
    }
  }

  async function loadAdminCodes() {
    hideError();
    let baseUrl;
    try {
      baseUrl = requireWorkerBaseUrl();
    } catch (err) {
      showError(err.message);
      return;
    }

    const secret = getAdminSecret();
    if (!secret) {
      showError('管理者シークレット（ADMIN_SECRET）を入力してください。');
      return;
    }

    syncAdminSecretStorage();
    adminConnectBtn.disabled = true;
    adminRefreshBtn.disabled = true;
    try {
      const data = await requestJson(`${baseUrl}/api/admin/codes?limit=50`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      renderAdminCodes(Array.isArray(data.codes) ? data.codes : []);
    } catch (err) {
      showError(err.message || 'コード一覧の取得に失敗しました。');
    } finally {
      adminConnectBtn.disabled = false;
      adminRefreshBtn.disabled = false;
    }
  }

  async function handleIssueCodes(event) {
    event.preventDefault();
    hideError();
    let baseUrl;
    try {
      baseUrl = requireWorkerBaseUrl();
    } catch (err) {
      showError(err.message);
      return;
    }

    const secret = getAdminSecret();
    if (!secret) {
      showError('管理者シークレット（ADMIN_SECRET）を入力してください。');
      return;
    }

    syncAdminSecretStorage();
    issueBtn.disabled = true;
    const hoursRaw = issueHoursSelect.value;

    try {
      const data = await requestJson(`${baseUrl}/api/admin/codes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          count: Number(issueCountInput.value) || 1,
          expiresInHours: hoursRaw === '' ? null : Number(hoursRaw),
          label: issueLabelInput.value.trim(),
        }),
      });

      issuedCodesList.replaceChildren();
      const basePageUrl = `${window.location.origin}${window.location.pathname}`;
      for (const issued of data.codes || []) {
        const li = document.createElement('li');
        li.className = 'issued-item';

        const codeSpan = document.createElement('span');
        codeSpan.className = 'issued-code-text';
        codeSpan.textContent = issued.code;

        const actions = document.createElement('div');
        actions.className = 'inline-row';

        const copyCodeBtn = document.createElement('button');
        copyCodeBtn.type = 'button';
        copyCodeBtn.className = 'btn btn-small btn-secondary';
        copyCodeBtn.textContent = 'コードをコピー';
        copyCodeBtn.addEventListener('click', () => copyText(issued.code, copyCodeBtn, 'コードをコピー'));

        const inviteUrl = `${basePageUrl}?code=${encodeURIComponent(issued.code)}`;
        const copyUrlBtn = document.createElement('button');
        copyUrlBtn.type = 'button';
        copyUrlBtn.className = 'btn btn-small btn-secondary';
        copyUrlBtn.textContent = '招待URLをコピー';
        copyUrlBtn.addEventListener('click', () => copyText(inviteUrl, copyUrlBtn, '招待URLをコピー'));

        actions.append(copyCodeBtn, copyUrlBtn);
        li.append(codeSpan, actions);
        issuedCodesList.appendChild(li);
      }
      issuedCodesPanel.hidden = (data.codes || []).length === 0;
      await loadAdminCodes();
    } catch (err) {
      showError(err.message || '発行に失敗しました。');
    } finally {
      issueBtn.disabled = false;
    }
  }

  async function revokeCode(id) {
    hideError();
    let baseUrl;
    try {
      baseUrl = requireWorkerBaseUrl();
    } catch (err) {
      showError(err.message);
      return;
    }

    const secret = getAdminSecret();
    if (!secret) {
      showError('管理者シークレットを入力してください。');
      return;
    }

    try {
      await requestJson(`${baseUrl}/api/admin/codes/revoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({ id }),
      });
      await loadAdminCodes();
    } catch (err) {
      showError(err.message || '失効に失敗しました。');
    }
  }

  async function copyText(text, btn, defaultLabel) {
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'コピーしました';
      setTimeout(() => {
        btn.textContent = defaultLabel;
      }, 1800);
    } catch {
      showError('クリップボードへのコピーに失敗しました。');
    }
  }

  // ---- Crash Recovery & Initialization ----

  async function recoverLeftoverChunks() {
    const allChunks = await dbGetAll(CHUNKS_STORE);
    if (!allChunks.length) return;

    const grouped = new Map();
    for (const c of allChunks) {
      if (!c || !c.sessionId || !(c.blob instanceof Blob)) continue;
      if (!grouped.has(c.sessionId)) grouped.set(c.sessionId, []);
      grouped.get(c.sessionId).push(c);
    }

    let recoveredCount = 0;
    for (const [sessionId, chunks] of grouped.entries()) {
      chunks.sort((a, b) => a.seq - b.seq);
      const createdAt = chunks[0].createdAt || Date.now();
      const mimeType = chunks[0].mimeType || chunks[0].blob.type || 'audio/webm';
      const blob = new Blob(chunks.map((c) => c.blob), { type: mimeType });

      if (blob.size > 0) {
        const record = {
          id: sessionId,
          title: `${formatDefaultTitle(createdAt)}（復元）`,
          createdAt,
          durationMs: chunks.length * TIMESLICE_MS,
          mimeType,
          size: blob.size,
          blob,
          driveStatus: 'idle',
          driveFileUrl: null,
          driveError: null,
          uploadProgress: 0,
          isRecovered: true,
        };
        await putRecordingInDb(record);
        recoveredCount += 1;
      }
      await clearChunksForSession(sessionId);
    }

    if (recoveredCount > 0) {
      showRecovery(`前回の未保存録音 ${recoveredCount} 件をブラウザ内の保護データから自動復元しました。`);
    }
  }

  async function init() {
    driveFolderLink.href = `https://drive.google.com/drive/folders/${encodeURIComponent(FIXED_FOLDER_ID)}`;

    const params = new URLSearchParams(window.location.search);
    const apiParam = params.get('api');
    if (apiParam && isValidHttpUrl(apiParam) && !isWorkerUrlFixed()) {
      saveWorkerBaseUrl(apiParam);
    }
    const codeParam = params.get('code');
    if (codeParam) {
      accessCodeInput.value = codeParam.trim();
    }
    if (params.get('admin') === '1') {
      switchTab('admin');
    }

    if (isWorkerUrlFixed()) {
      workerConfigCard.hidden = true;
    } else {
      workerUrlInput.value = getWorkerBaseUrl();
    }

    try {
      const savedSecret = window.sessionStorage.getItem(ADMIN_SECRET_SESSION_KEY);
      if (savedSecret) {
        adminSecretInput.value = savedSecret;
        adminRememberSession.checked = true;
      }
    } catch {
      // ignore
    }

    drawIdleVisualizer();
    updateAuthAndControlsUI();

    const baseUrl = getWorkerBaseUrl();
    if (baseUrl) {
      await checkApiHealth(baseUrl);
      await verifyStoredSession();
    } else {
      apiStatusBadge.className = 'badge badge-neutral';
      apiStatusBadge.textContent = 'URL 未設定';
    }

    await recoverLeftoverChunks();
    const stored = await dbGetAll(RECORDINGS_STORE);
    recordings = stored
      .filter((item) => item && item.id && item.blob instanceof Blob)
      .map((item) => ({
        ...item,
        driveStatus: item.driveStatus === 'uploading' ? 'idle' : (item.driveStatus || 'idle'),
      }))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    const frag = document.createDocumentFragment();
    for (const r of recordings) {
      frag.appendChild(createRecordingItemElement(r));
    }
    recordingsListEl.replaceChildren(frag);
    updateListMetaUI();

    saveWorkerUrlBtn.addEventListener('click', () => {
      const candidate = workerUrlInput.value.trim();
      if (!isValidHttpUrl(candidate)) {
        setConfigNotice('https:// または http:// の正しい Worker URL を入力してください。', true);
        return;
      }
      const saved = saveWorkerBaseUrl(candidate);
      workerUrlInput.value = saved;
      void checkApiHealth(saved).then(() => verifyStoredSession());
    });

    tabRecorderBtn.addEventListener('click', () => switchTab('recorder'));
    tabAdminBtn.addEventListener('click', () => switchTab('admin'));

    redeemForm.addEventListener('submit', handleRedeemSubmit);
    switchCodeBtn.addEventListener('click', () => {
      saveStoredSession(null);
      updateAuthAndControlsUI();
      accessCodeInput.focus();
    });

    recordBtn.addEventListener('click', () => {
      if (recState === 'idle') {
        void startRecording();
      } else if (recState === 'recording' || recState === 'paused') {
        stopRecording();
      }
    });
    pauseBtn.addEventListener('click', togglePause);

    powerSavingBtn.addEventListener('click', () => {
      powerSavingOverlay.hidden = false;
    });
    exitPowerSavingBtn.addEventListener('click', () => {
      powerSavingOverlay.hidden = true;
    });
    powerSavingOverlay.addEventListener('dblclick', () => {
      powerSavingOverlay.hidden = true;
    });

    driveAutoUploadToggle.addEventListener('change', () => {
      saveAutoUploadSetting(driveAutoUploadToggle.checked);
      updateDriveUI();
    });

    adminConnectBtn.addEventListener('click', loadAdminCodes);
    adminRefreshBtn.addEventListener('click', loadAdminCodes);
    adminRememberSession.addEventListener('change', syncAdminSecretStorage);
    issueForm.addEventListener('submit', handleIssueCodes);

    window.addEventListener('resize', () => {
      if (recState !== 'recording') drawIdleVisualizer();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && recState === 'recording') {
        void acquireWakeLock();
      }
    });
    window.addEventListener('beforeunload', (event) => {
      if (recState === 'recording' || recState === 'paused' || activeUploadsCount > 0) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
  }

  void init();
})();
