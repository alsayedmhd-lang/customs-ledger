const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard } = require("electron");
const fs = require("fs");
const path = require("path");
const restoreTestArgument = process.argv.find(arg => arg.startsWith("--ledger-restore-test="));
const restoreTestProfile = restoreTestArgument?.slice("--ledger-restore-test=".length);
const isRestoreTest = Boolean(restoreTestArgument);
if (isRestoreTest) {
  const testRoot = path.resolve(restoreTestProfile, "..");
  const tempRoot = path.resolve(app.getPath("temp"));
  if (!restoreTestProfile || restoreTestProfile !== path.join(testRoot, "profile") ||
      path.dirname(testRoot).toLowerCase() !== tempRoot.toLowerCase() ||
      !path.basename(testRoot).startsWith("Ledger-Desktop-Restore-") ||
      !fs.existsSync(path.join(restoreTestProfile, "storage-config.json"))) {
    app.exit(1);
    return;
  }
}
let pendingRestoreTest;
let restoreTestBackendReady = false;
app.commandLine.appendSwitch('force-device-scale-factor', '1');
// Acquire the lock before update handling, IPC registration or backend startup.
const ledgerHasInstanceLock = app.requestSingleInstanceLock();
if (!ledgerHasInstanceLock) {
  app.exit(0);
  return;
}
if (isRestoreTest) app.setPath("userData", restoreTestProfile);
let ledgerDuplicateNoticeOpen = false;
function notifyLedgerAlreadyRunning() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (ledgerDuplicateNoticeOpen) return;
  ledgerDuplicateNoticeOpen = true;
  dialog.showMessageBox(mainWindow, {
    type: "info",
    title: "Ledger",
    message: "برنامج Ledger مفتوح بالفعل",
    detail: "تم إظهار النافذة الحالية. / Ledger is already running.",
    buttons: ["موافق / OK"],
    noLink: true,
  }).catch(() => {}).finally(() => { ledgerDuplicateNoticeOpen = false; });
}
app.on("second-instance", () => {
  if (app.isReady()) notifyLedgerAlreadyRunning();
  else app.whenReady().then(() => setImmediate(notifyLedgerAlreadyRunning));
});

const os = require("node:os");
const crypto = require("node:crypto");
const { autoUpdater } = require("electron-updater");
const { spawn } = require("child_process");
const { execFileSync } = require("child_process");
let backendProcess;
let mainWindow;
let mainCloseAfterPrinting = false;
let updateInfo;
let updateDownloaded = false;
const printPreviewWindows = new Set();
const printPreviewWebContentsIds = new Set();
const printPreviewJobs = new Map();
const PRINT_PREVIEW_IDLE_MS = 5_000;
const PRINT_PREVIEW_UNUSED_MS = 10_000;
const MIN_ZOOM_FACTOR = 0.5;
const MAX_ZOOM_FACTOR = 3;
const ZOOM_STEP = 0.1;
const LICENSE_SECRET = "customs-ledger-sqlite-offline-license-v2-2026";
const INVALID_LICENSE_SIGNATURE_MESSAGE =
  "ملف الترخيص غير صالح أو تم تعديله / License file is invalid or has been modified";

  function getInternalUpdateHandoffPath() {
  return path.join(resolveDataRoot(), "config", "internal-update-handoff.json");
}


function createInternalUpdateHandoff() {
  const createdAt = new Date().toISOString();

  const token = crypto
    .createHash("sha256")
    .update(`${app.getVersion()}|${createdAt}|${LICENSE_SECRET}`)
    .digest("hex");

  const handoff = {
    token,
    createdAt,
    sourceVersion: app.getVersion(),
  };

  const handoffPath = getInternalUpdateHandoffPath();

  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  fs.writeFileSync(handoffPath, JSON.stringify(handoff, null, 2), "utf8");

  return token;
}

function clampZoomFactor(value) {
  const zoomFactor = Number(value);
  if (!Number.isFinite(zoomFactor)) return 1;
  return Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, zoomFactor));
}

function getUserPreferencesPath() {
  return path.join(app.getPath("userData"), "user-preferences.json");
}

function readUserPreferences() {
  const preferencesPath = getUserPreferencesPath();

  try {
    if (!fs.existsSync(preferencesPath)) {
      return { zoomFactor: 1 };
    }

    const preferences = JSON.parse(fs.readFileSync(preferencesPath, "utf8"));
    return {
      ...preferences,
      zoomFactor: clampZoomFactor(preferences?.zoomFactor),
    };
  } catch (error) {
    console.error("Failed to read user preferences:", error);
    return { zoomFactor: 1 };
  }
}

function saveUserPreferences(nextPreferences) {
  const preferencesPath = getUserPreferencesPath();

  try {
    fs.mkdirSync(path.dirname(preferencesPath), { recursive: true });
    fs.writeFileSync(
      preferencesPath,
      JSON.stringify(
        {
          ...readUserPreferences(),
          ...nextPreferences,
          zoomFactor: clampZoomFactor(nextPreferences.zoomFactor),
        },
        null,
        2
      )
    );
  } catch (error) {
    console.error("Failed to save user preferences:", error);
  }
}

let appZoomFactor = 1;

function setAppZoomFactor(zoomFactor, options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  appZoomFactor = Number(clampZoomFactor(zoomFactor).toFixed(2));
  const contents = mainWindow.webContents;
  if (Math.abs(contents.getZoomFactor() - appZoomFactor) > 0.001) {
    contents.setZoomFactor(appZoomFactor);
  }

  if (options.save !== false || options.notify) {
    contents.send("app:zoom-changed", appZoomFactor);
  }

  if (options.save !== false) {
    saveUserPreferences({ zoomFactor: appZoomFactor });
  }
}

function adjustAppZoom(direction) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (direction !== "in" && direction !== "out") return;

  const delta = direction === "in" ? ZOOM_STEP : -ZOOM_STEP;
  setAppZoomFactor(appZoomFactor + delta);
}

function setPreviewDocumentZoom(printWindow, factor) {
  const zoom = Number(clampZoomFactor(factor).toFixed(2));
  printWindow.previewDocumentZoom = zoom;
  void printWindow.webContents.executeJavaScript(
    `document.documentElement.style.setProperty("--ledger-preview-document-zoom", "${zoom}");`
  ).catch(() => {
    // The preview can close or navigate before the update arrives.
  });
}

function adjustPrintPreviewZoom(webContents, direction) {
  if (!webContents || webContents.isDestroyed()) return;
  if (direction !== "in" && direction !== "out") return;

  const delta = direction === "in" ? ZOOM_STEP : -ZOOM_STEP;
  const printWindow = BrowserWindow.fromWebContents(webContents);
  if (printWindow?.usesPrintPreviewToolbar) {
    setPreviewDocumentZoom(printWindow, printWindow.previewDocumentZoom + delta);
    return;
  }

  const currentZoomFactor = webContents.getZoomFactor();
  const nextZoomFactor = Number(clampZoomFactor(currentZoomFactor + delta).toFixed(2));
  webContents.setZoomFactor(nextZoomFactor);
}

function adjustPrintPreviewWindowZoom(printWindow, direction) {
  if (!printWindow || printWindow.isDestroyed()) return;

  adjustPrintPreviewZoom(printWindow.webContents, direction);
}

function resetPrintPreviewWindowZoom(printWindow) {
  if (!printWindow || printWindow.isDestroyed()) return;

  if (printWindow.usesPrintPreviewToolbar) {
    setPreviewDocumentZoom(printWindow, 1);
    return;
  }
  printWindow.webContents.setZoomFactor(1);
}

function closeAllPrintPreviewWindows() {
  for (const printWindow of Array.from(printPreviewWindows)) {
    if (!printWindow || printWindow.isDestroyed()) continue;
    const state = printPreviewJobs.get(printWindow);
    if (state?.timer) clearTimeout(state.timer);
    printWindow.destroy();
  }

  printPreviewWindows.clear();
}

function getPrintPreviewJob(printWindow) {
  let state = printPreviewJobs.get(printWindow);
  if (!state) {
    state = { pending: 0, printDialog: false, saveDialog: false, closeRequested: false, hasPrinted: false, timer: null };
    printPreviewJobs.set(printWindow, state);
  }
  return state;
}

function cancelPrintPreviewIdleClose(printWindow) {
  const state = printPreviewJobs.get(printWindow);
  if (state?.timer) clearTimeout(state.timer);
  if (state) state.timer = null;
}

function schedulePrintPreviewIdleClose(printWindow) {
  const state = printPreviewJobs.get(printWindow);
  if (!state || printWindow.isDestroyed()) return;
  cancelPrintPreviewIdleClose(printWindow);
  if (state.pending > 0 || state.closeRequested || printWindow.isFocused()) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!printWindow.isDestroyed() && !printWindow.isFocused() &&
        state.pending === 0 && !state.printDialog && !state.saveDialog) printWindow.close();
  }, PRINT_PREVIEW_UNUSED_MS);
}

function focusMainWindowAfterPrinting() {
  if (mainCloseAfterPrinting || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
}

function finishPrintPreviewJob(printWindow) {
  const state = printPreviewJobs.get(printWindow);
  if (!state) return;
  state.pending = Math.max(0, state.pending - 1);
  if (state.pending !== 0 || printWindow.isDestroyed()) return;
  if (state.closeRequested) {
    printWindow.close();
  } else {
    schedulePrintPreviewIdleClose(printWindow);
  }
}

function keepPrintPreviewOpenUntilFinished(printWindow) {
  getPrintPreviewJob(printWindow);
  printWindow.on("close", (event) => {
    const state = printPreviewJobs.get(printWindow);
    if (!state || state.pending === 0 || app.isQuittingForPrint) return;
    event.preventDefault();
    state.closeRequested = true;
    // Hiding while a native dialog is open can hide the dialog on Windows.
    if (!state.printDialog && !state.saveDialog) printWindow.hide();
  });
  printWindow.on("focus", () => cancelPrintPreviewIdleClose(printWindow));
  printWindow.webContents.on("before-input-event", () => schedulePrintPreviewIdleClose(printWindow));
  printWindow.on("blur", () => schedulePrintPreviewIdleClose(printWindow));
  printWindow.on("closed", () => {
    cancelPrintPreviewIdleClose(printWindow);
    printPreviewJobs.delete(printWindow);
  });
}

function safeFileName(name) {
  return String(name || "document")
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function safeRelativePath(relativePath) {
  if (typeof relativePath !== "string") return null;

  const normalized = path.normalize(relativePath).replace(/^([\\/])+/, "");
  if (!normalized || path.isAbsolute(normalized) || normalized.startsWith("..") || normalized.includes(`..${path.sep}`)) {
    return null;
  }

  return normalized;
}

function isPathInside(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function safeDeclarationBaseNumber(value) {
  const cleaned = String(value || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .trim();

  return cleaned || null;
}

function safeStoredAttachmentName(value) {
  const name = String(value || "").trim();

  if (
    !name ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    path.basename(name) !== name
  ) {
    return null;
  }

  return name;
}

function createAttachmentOpenLogContext(input) {
  return {
    dataRoot: null,
    attachmentsRoot: null,
    savedRelativePath: typeof input === "string" ? input : input?.relativePath,
    storedName: typeof input === "object" && input ? input.storedName : undefined,
    declarationBaseNumber: typeof input === "object" && input ? input.declarationBaseNumber : undefined,
    resolvedFullPath: null,
    exists: false,
    rejectedReason: null,
  };
}

function logAttachmentOpen(context) {
  console.log("[ATTACHMENT_OPEN]", context);
}

function normalizeAttachmentOpenPayload(input) {
  if (typeof input === "string") {
    return {
      relativePath: input,
      storedName: null,
      declarationBaseNumber: null,
      syncId: null,
      fileHash: null,
      fileSize: null,
    };
  }

  if (!input || typeof input !== "object") {
    return {
      relativePath: "",
      storedName: null,
      declarationBaseNumber: null,
      syncId: null,
      fileHash: null,
      fileSize: null,
    };
  }

  return {
    relativePath: String(input.relativePath || ""),
    storedName: safeStoredAttachmentName(input.storedName),
    declarationBaseNumber: safeDeclarationBaseNumber(input.declarationBaseNumber),
    syncId: typeof input.syncId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.syncId)
      ? input.syncId.toLowerCase() : null,
    fileHash: typeof input.fileHash === "string" && /^[a-f0-9]{64}$/i.test(input.fileHash) ? input.fileHash.toLowerCase() : null,
    fileSize: Number.isSafeInteger(input.fileSize) && input.fileSize >= 0 ? input.fileSize : null,
  };
}

function buildAttachmentOpenCandidates({ dataRoot, attachmentsRoot, relativePath, storedName, declarationBaseNumber }) {
  const candidates = [];
  const savedPath = String(relativePath || "").trim();

  if (savedPath) {
    if (path.isAbsolute(savedPath)) {
      candidates.push({
        reason: "saved absolute relativePath",
        fullPath: path.resolve(savedPath),
      });
    } else {
      const safePath = safeRelativePath(savedPath);

      if (safePath) {
        const parts = safePath.split(/[\\/]+/);
        const rootSegment = String(parts[0] || "").toLowerCase();

        candidates.push({
          reason: rootSegment === "attachments"
            ? "saved relativePath under dataRoot"
            : "saved relativePath under attachmentsRoot",
          fullPath: rootSegment === "attachments"
            ? path.resolve(dataRoot, safePath)
            : path.resolve(attachmentsRoot, safePath),
        });
      }
    }
  }

  if (storedName && declarationBaseNumber) {
    candidates.push({
      reason: "fallback storedName under declaration attachments",
      fullPath: path.resolve(attachmentsRoot, "declarations", declarationBaseNumber, storedName),
    });
  }

  return candidates;
}

function getAttachmentRelativePath(...segments) {
  return path.join("attachments", ...segments);
}

function getAttachmentFileMetadata(filePath) {
  const stats = fs.statSync(filePath);
  const ext = path.extname(filePath).replace(/^\./, "").toLowerCase();

  return {
    filePath,
    fileName: path.basename(filePath),
    size: stats.size,
    ext,
  };
}

function resolveExternalFilePath(relativePath) {
  const safePath = safeRelativePath(relativePath);
  if (!safePath) return null;

  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, "customs-accounting", "dist", "public", safePath),
        path.join(process.resourcesPath, "app.asar", "customs-accounting", "dist", "public", safePath),
      ]
    : [
        path.join(__dirname, "customs-accounting", "dist", "public", safePath),
        path.join(__dirname, "customs-accounting", "public", safePath),
      ];

  const sourcePath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!sourcePath) return null;

  if (!sourcePath.includes(".asar")) return sourcePath;

  const externalPath = path.join(app.getPath("userData"), "external-files", safePath);
  fs.mkdirSync(path.dirname(externalPath), { recursive: true });
  fs.copyFileSync(sourcePath, externalPath);
  return externalPath;
}

function appendBackendLog(message) {
  try {
    const logPath = path.join(app.getPath("userData"), "backend.log");
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
  } catch (error) {
    console.error("Failed to write backend log:", error);
  }
}

// LEDGER_BACKEND_RECOVERY_V1
function createLedgerBackendSupervisor({ launch, probe, log, setTimer = setTimeout,
  clearTimer = clearTimeout, clock = Date.now }) {
  let child = null, stopping = false, timer = null, checking = false;
  let failures = 0, startedAt = 0, lastHealth = null;
  function schedule(delay, reason) {
    if (stopping || timer) return;
    timer = setTimer(() => { timer = null; void check(reason); }, delay);
    timer?.unref?.();
  }
  function failedProcess(proc, reason) {
    if (child !== proc || stopping) return;
    child = null;
    if (clock() - startedAt > 60000) failures = 0;
    failures++;
    const delay = Math.min(60000, 2000 * 2 ** Math.min(failures - 1, 5));
    log(`[BACKEND_RECOVERY] ${reason}; restart in ${delay}ms`);
    if (timer) clearTimer(timer);
    timer = null;
    schedule(delay, 'process-exit');
  }
  function launchOne() {
    if (stopping || child) return;
    startedAt = clock();
    lastHealth = null;
    try {
      const proc = launch();
      child = proc;
      log(`[BACKEND_RECOVERY] started pid=${proc.pid || 'pending'}`);
      proc.once('exit', (code, signal) => failedProcess(proc, `exit code=${code} signal=${signal}`));
      proc.once('error', err => {
        // A spawn failure has no PID. Other process errors do not prove exit.
        if (!proc.pid) failedProcess(proc, `spawn failed: ${err.message}`);
      });
    } catch (err) {
      failures++;
      log(`[BACKEND_RECOVERY] launch failed: ${err.message}`);
      schedule(60000, 'launch-failure');
    }
  }
  async function check(reason = 'periodic') {
    if (stopping) return false;
    if (checking) { schedule(1000, reason); return false; }
    checking = true;
    try {
      // Respect restart backoff even if focus and resume arrive together.
      if (!child && timer) return false;
      if (!child) launchOne();
      if (!child) return false;
      const observed = child;
      const healthy = await probe();
      if (stopping || child !== observed) return false;
      if (healthy !== lastHealth || reason !== 'periodic') {
        log(`[BACKEND_RECOVERY] check=${reason} pid=${child.pid || 'pending'} healthy=${healthy}`);
      }
      lastHealth = healthy;
      if (healthy && clock() - startedAt > 60000) failures = 0;
      // Never kill a live server solely because a request timed out: it may
      // still be saving or syncing. Unexpected process exit is recovered above.
      return healthy;
    } finally {
      checking = false;
      schedule(30000, 'periodic');
    }
  }
  return {
    start() { launchOne(); void check('startup'); },
    check,
    status: () => checking ? "checking" : !child ? "recovering" : lastHealth ? "healthy" : "unreachable",
    stop() {
      stopping = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}
let ledgerBackendSupervisor;
let ledgerBrowserPort;
function getLedgerBackendPort(apiPath) {
  let configured = process.env.PORT;
  if (!configured) {
    try {
      const envText = fs.readFileSync(path.join(apiPath, '.env'), 'utf8');
      configured = envText.match(/^\s*(?:export\s+)?PORT\s*=\s*["']?(\d+)["']?\s*(?:#.*)?$/m)?.[1];
    } catch {}
  }
  const port = Number(configured || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid backend PORT');
  return port;
}
function probeLedgerBackend(port) {
  return new Promise(resolve => {
    let done = false, body = '';
    const finish = ok => { if (!done) { done = true; clearTimeout(deadline); resolve(ok); } };
    // Absolute deadline also covers responses that trickle bytes indefinitely.
    const deadline = setTimeout(() => { finish(false); req.destroy(); }, 5000);
    const req = require('node:http').get({ hostname: '127.0.0.1', port,
      path: '/api/healthz', agent: false }, res => {
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 4096) { finish(false); req.destroy(); }
      });
      res.on('end', () => {
        try { finish(res.statusCode === 200 && JSON.parse(body).status === 'ok'); }
        catch { finish(false); }
      });
      res.on('error', () => finish(false));
    });
    req.on('error', () => finish(false));
  });
}
let activeDesktopDatabasePath;

function startLedgerBackendRecovery(options) {
  activeDesktopDatabasePath = options.appDataDbPath;
  const port = getLedgerBackendPort(options.apiPath);
  ledgerBrowserPort = port;
  ledgerBackendSupervisor = createLedgerBackendSupervisor({
    launch: () => { startBackend({ ...options, backendPort: port }); return backendProcess; },
    probe: () => probeLedgerBackend(port),
    log: appendBackendLog,
  });
  ledgerBackendSupervisor.start();
  if (!isRestoreTest) scheduleInternalBackup();
  const { powerMonitor } = require('electron');
  powerMonitor.on('resume', () => void ledgerBackendSupervisor.check('resume'));
  powerMonitor.on('unlock-screen', () => void ledgerBackendSupervisor.check('unlock'));
}
// END_LEDGER_BACKEND_RECOVERY_V1

function startBackend({ apiPath, serverFile, appDataDbPath, backendPort }) {
  console.log("Starting backend from:", serverFile);
  console.log("Using SQLite DB:", appDataDbPath);
  appendBackendLog(`Starting backend: exe=${process.execPath}`);
  appendBackendLog(`Backend script: ${serverFile}`);
  appendBackendLog(`Backend cwd: ${apiPath}`);

  const browserFrontendDir = app.isPackaged
    ? path.join(process.resourcesPath, "app.asar.unpacked", "customs-accounting", "dist", "public")
    : path.join(__dirname, "customs-accounting", "dist", "public");

  backendProcess = spawn(
  app.isPackaged
    ? process.execPath
    : path.join(__dirname, "node_modules", "electron", "dist", "electron.exe"),
  isRestoreTest ? [path.join(restoreTestProfile, "start-backend.cjs"), serverFile] : [serverFile],
  {
    cwd: apiPath,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      PORT: String(backendPort),
      NODE_ENV: "production",
      SQLITE_DB_PATH: appDataDbPath,
      DB_PROVIDER: "sqlite",
      APP_DATA_ROOT: path.dirname(path.dirname(appDataDbPath)),
      LEDGER_ELECTRON_USER_DATA: app.getPath("userData"),
      LEDGER_BROWSER_FRONTEND_DIR: isRestoreTest ? "" : browserFrontendDir,
    },
    detached: false,
  });

  const child = backendProcess;
  if (isRestoreTest) {
    child.once("message", message => {
      if (message?.type === "ledger-restore-test-listening") restoreTestBackendReady = true;
    });
    child.once("exit", () => {
      restoreTestBackendReady = false;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    });
  }
  child.on("message", (message) => {
    if (message?.type !== "ledger-browser-license-request" || !child.connected) return;
    child.send({
      type: "ledger-browser-license-response",
      id: message.id,
      valid: getLicenseStatus().valid === true,
    }, (error) => {
      if (error) appendBackendLog(`Browser license response failed: ${error.message}`);
    });
  });

  backendProcess.stdout.on("data", (data) => {
    const output = data.toString();
    console.log("API:", output);
    appendBackendLog(`API: ${output.trimEnd()}`);
  });

  backendProcess.stderr.on("data", (data) => {
    const output = data.toString();
    console.error("API ERR:", output);
    appendBackendLog(`API ERR: ${output.trimEnd()}`);
  });

  backendProcess.on("error", (err) => {
    console.error("Backend process error:", err);
    appendBackendLog(`Backend process error: ${err?.stack || err}`);
  });

  backendProcess.on("exit", (code, signal) => {
    console.error("Backend process exited:", { code, signal });
    appendBackendLog(`Backend process exited: code=${code} signal=${signal}`);
  });
}

function resolveDataRoot() {
  const userDataPath = app.getPath("userData");
  const configPath = path.join(userDataPath, "storage-config.json");
  const legacyDbPath = path.join(userDataPath, "local.db");

  let dataRoot = userDataPath;

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf8");
      const config = JSON.parse(raw);

      if (config && typeof config.dataRoot === "string" && config.dataRoot.trim()) {
        dataRoot = config.dataRoot.trim();
      }
    } else {
      const bestDataRoot = detectBestDataDrive();

      if (bestDataRoot) {
        fs.mkdirSync(bestDataRoot, { recursive: true });

        if (!fs.existsSync(userDataPath)) {
          fs.mkdirSync(userDataPath, { recursive: true });
        }

        const storageConfig = {
          dataRoot: bestDataRoot,
          createdAt: new Date().toISOString(),
          createdBy: "auto-first-run",
          version: 1,
        };

        fs.writeFileSync(configPath, `${JSON.stringify(storageConfig, null, 2)}\n`, "utf8");

        const dataRootConfigPath = path.join(bestDataRoot, "config", "storage-config.json");
        fs.mkdirSync(path.dirname(dataRootConfigPath), { recursive: true });
        fs.writeFileSync(dataRootConfigPath, `${JSON.stringify(storageConfig, null, 2)}\n`, "utf8");

        dataRoot = bestDataRoot;
      }
    }
  } catch (error) {
    console.warn("[DATA_ROOT] Failed to read storage-config.json, falling back to userData", error);
    dataRoot = userDataPath;
  }

  if (!fs.existsSync(dataRoot)) {
    fs.mkdirSync(dataRoot, { recursive: true });
  }

  ensureDataRootFolders(dataRoot);
  hideDataRoot(dataRoot);

  return dataRoot;
}
function getResolvedDatabasePath() {
  const dataRoot = resolveDataRoot();
  const databaseDir = path.join(dataRoot, "database");

  if (!fs.existsSync(databaseDir)) {
    fs.mkdirSync(databaseDir, { recursive: true });
  }

  return path.join(databaseDir, "local.db");
}

function ensureDataRootFolders(dataRoot) {
  const folders = ["database", "attachments", "backups", "license", "logs", "config"];

  for (const folder of folders) {
    const folderPath = path.join(dataRoot, folder);
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }
  }
}


function hideDataRoot(dataRoot) {
  if (process.platform !== "win32") {
    return;
  }

  try {
    execFileSync("attrib.exe", ["+h", "+s", dataRoot], {
      windowsHide: true,
      stdio: "pipe",
    });
  } catch (error) {
    console.error("[DATA_ROOT] Failed to hide data root:", error);
  }
}

function detectBestDataDrive() {
  const driveLetters = "DEFGHIJKLMNOPQRSTUVWXYZ";

  for (const letter of driveLetters) {
    const driveRoot = `${letter}:\\`;
    const probePath = path.join(driveRoot, `.ledger-write-test-${process.pid}-${Date.now()}`);

    try {
      if (!fs.existsSync(driveRoot)) {
        continue;
      }

      fs.writeFileSync(probePath, "test");
      fs.unlinkSync(probePath);

      return path.join(driveRoot, "ProgramLedgerData");
    } catch (error) {
      try {
        if (fs.existsSync(probePath)) {
          fs.unlinkSync(probePath);
        }
      } catch (cleanupError) {
        // Ignore cleanup errors while probing available data drives.
      }
    }
  }

  return null;
}

function analyzeDataRootMigration() {
  const sourceRoot = resolveDataRoot();
  const targetRoot = detectBestDataDrive();
  const warnings = [];
  let targetWritable = false;

  const items = [
    { name: "local.db", type: "file" },
    { name: "attachments", type: "folder" },
    { name: "backups", type: "folder" },
    { name: "license", type: "folder" },
    { name: "logs", type: "folder" },
    { name: "config", type: "folder" },
  ].map((item) => {
    const itemPath =
  item.name === "local.db"
    ? path.join(sourceRoot, "database", "local.db")
    : path.join(sourceRoot, item.name);

    return {
      name: item.name,
      path: itemPath,
      exists: fs.existsSync(itemPath),
      type: item.type,
    };
  });

  if (!targetRoot) {
    warnings.push("No suitable target drive detected");

    return {
      canAnalyze: true,
      sourceRoot,
      targetRoot: null,
      targetWritable,
      items,
      warnings,
    };
  }

  const probePath = path.join(targetRoot, `.ledger-migration-test-${process.pid}-${Date.now()}`);

  try {
    if (!fs.existsSync(targetRoot)) {
      fs.mkdirSync(targetRoot, { recursive: true });
    }

    fs.writeFileSync(probePath, "test");
    fs.unlinkSync(probePath);
    targetWritable = true;
  } catch (error) {
    warnings.push(`Target root is not writable: ${error?.message || error}`);

    try {
      if (fs.existsSync(probePath)) {
        fs.unlinkSync(probePath);
      }
    } catch (cleanupError) {
      warnings.push(`Failed to clean up target write test: ${cleanupError?.message || cleanupError}`);
    }
  }

  return {
    canAnalyze: true,
    sourceRoot,
    targetRoot,
    targetWritable,
    items,
    warnings,
  };
}

function analyzeBackupReadiness() {
  const warnings = [];
  const dataRoot = resolveDataRoot();
  const databasePath = getResolvedDatabasePath();
  const backupsRoot = path.join(dataRoot, "backups");
  const databaseExists = fs.existsSync(databasePath);
  let databaseReadable = false;
  let databaseSizeBytes = 0;
  let backupsRootExists = false;
  let backupsRootWritable = false;

  if (databaseExists) {
    try {
      const databaseHandle = fs.openSync(databasePath, "r");
      fs.closeSync(databaseHandle);
      databaseReadable = true;
    } catch (error) {
      warnings.push(`Database is not readable: ${error?.message || error}`);
    }

    try {
      databaseSizeBytes = fs.statSync(databasePath).size;
    } catch (error) {
      warnings.push(`Could not read database size: ${error?.message || error}`);
    }
  } else {
    warnings.push("Database file does not exist");
  }

  try {
    if (!fs.existsSync(backupsRoot)) {
      fs.mkdirSync(backupsRoot, { recursive: true });
    }

    backupsRootExists = fs.existsSync(backupsRoot);
  } catch (error) {
    warnings.push(`Could not create backups root: ${error?.message || error}`);
  }

  const probePath = path.join(backupsRoot, `.ledger-backup-test-${process.pid}-${Date.now()}`);

  try {
    if (backupsRootExists) {
      fs.writeFileSync(probePath, "test");
      fs.unlinkSync(probePath);
      backupsRootWritable = true;
    }
  } catch (error) {
    warnings.push(`Backups root is not writable: ${error?.message || error}`);

    try {
      if (fs.existsSync(probePath)) {
        fs.unlinkSync(probePath);
      }
    } catch (cleanupError) {
      warnings.push(`Failed to clean up backup write test: ${cleanupError?.message || cleanupError}`);
    }
  }

  return {
    ok: databaseExists && databaseReadable && backupsRootWritable,
    dataRoot,
    databasePath,
    databaseExists,
    databaseReadable,
    databaseSizeBytes,
    backupsRoot,
    backupsRootExists,
    backupsRootWritable,
    warnings,
  };
}

function createBackupManifest() {
  const dataRoot = resolveDataRoot();
  const timestamp = new Date().toISOString();
  const backupId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const databasePath = getResolvedDatabasePath();
  const attachmentsPath = path.join(dataRoot, "attachments");
  const backupsRoot = path.join(dataRoot, "backups");
  let databaseExists = false;
  let databaseSizeBytes = 0;
  let attachmentsExists = false;

  try {
    databaseExists = fs.existsSync(databasePath);
  } catch (error) {
    databaseExists = false;
  }

  if (databaseExists) {
    try {
      databaseSizeBytes = fs.statSync(databasePath).size;
    } catch (error) {
      databaseSizeBytes = 0;
    }
  }

  try {
    attachmentsExists = fs.existsSync(attachmentsPath);
  } catch (error) {
    attachmentsExists = false;
  }

  return {
    backupId,
    createdAt: timestamp,
    appVersion: app.getVersion(),
    platform: process.platform,
    dataRoot,
    database: {
      path: databasePath,
      exists: databaseExists,
      sizeBytes: databaseSizeBytes,
    },
    attachments: {
      path: attachmentsPath,
      exists: attachmentsExists,
    },
    backup: {
      formatVersion: 1,
      type: "database-only",
      compression: "none",
    },
  };
}

function assertBackupIntegrity(database) {
  const results = database.pragma("integrity_check");
  if (results.length !== 1 || results[0].integrity_check !== "ok") {
    throw new Error("Backup integrity check failed / فشل فحص سلامة النسخة");
  }
}

function getBackupDatabaseConstructor() {
  return app.isPackaged
    ? require(path.join(process.resourcesPath, "api-server", "node_modules", "better-sqlite3"))
    : require("better-sqlite3");
}

async function backupAndVerifyDatabase(sourcePath, databasePath, standalone = false) {
  let sourceDatabase;
  let backupDatabase;
  try {
    const Database = getBackupDatabaseConstructor();
    sourceDatabase = new Database(sourcePath, { readonly: true, fileMustExist: true });
    await sourceDatabase.backup(databasePath);
    sourceDatabase.close();
    sourceDatabase = null;
    backupDatabase = new Database(databasePath, { readonly: !standalone, fileMustExist: true });
    if (standalone && backupDatabase.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
      throw new Error("Could not finalize the standalone database snapshot");
    }
    assertBackupIntegrity(backupDatabase);
    backupDatabase.close();
    backupDatabase = null;
    const databaseSizeBytes = fs.statSync(databasePath).size;
    if (databaseSizeBytes <= 0) throw new Error("Backup database is empty");
    return databaseSizeBytes;
  } finally {
    if (backupDatabase?.open) backupDatabase.close();
    if (sourceDatabase?.open) sourceDatabase.close();
  }
}

async function createBackupDirectory() {
  const manifest = createBackupManifest();
  if (!manifest.database.exists) throw new Error("Database file does not exist / ملف قاعدة البيانات غير موجود");
  const backupsRoot = path.join(manifest.dataRoot, "backups");
  fs.mkdirSync(backupsRoot, { recursive: true });
  const backupDir = path.join(backupsRoot, `backup-${manifest.createdAt.replace(/[:.]/g, "-")}-${manifest.backupId}`);
  fs.mkdirSync(backupDir);
  const manifestPath = path.join(backupDir, "manifest.json");
  const databasePath = path.join(backupDir, "local.db");
  try {
    const databaseSizeBytes = await backupAndVerifyDatabase(manifest.database.path, databasePath);
    manifest.database.backupFile = "local.db";
    manifest.database.backupSizeBytes = databaseSizeBytes;
    manifest.backup.type = "database-only";
    manifest.attachments.included = false;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return { ok: true, backupDir, manifestPath, databasePath, databaseCopied: true, databaseSizeBytes, manifest };
  } catch (error) {
    // Remove only the new, incomplete backup created by this operation.
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }
}

function verifyBackupDirectory(backupDir) {
  let database;
  try {
    if (!backupDir) throw new Error("Backup directory is required");
    const backupRoot = path.resolve(resolveDataRoot(), "backups");
    const resolvedDir = path.resolve(backupDir);
    const relativeDir = path.relative(backupRoot, resolvedDir);
    if (!relativeDir || relativeDir === ".." || relativeDir.startsWith(`..${path.sep}`) || path.isAbsolute(relativeDir)) {
      throw new Error("Backup directory must be inside the current backups folder");
    }
    const manifestPath = path.join(resolvedDir, "manifest.json");
    const databasePath = path.join(resolvedDir, "local.db");
    if (!fs.existsSync(manifestPath)) throw new Error("Backup manifest not found / ملف وصف النسخة غير موجود");
    if (!fs.existsSync(databasePath)) throw new Error("Backup database not found / قاعدة بيانات النسخة غير موجودة");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest?.backup?.formatVersion !== 1) throw new Error("Unsupported backup manifest formatVersion");
    if (typeof manifest.createdAt !== "string" || !Number.isFinite(Date.parse(manifest.createdAt))) {
      throw new Error("Invalid backup creation date");
    }
    const databaseSizeBytes = fs.statSync(databasePath).size;
    if (databaseSizeBytes <= 0) throw new Error("Backup database is empty");
    if (typeof manifest.database?.backupSizeBytes === "number" && manifest.database.backupSizeBytes !== databaseSizeBytes) {
      throw new Error("Backup database size differs from its manifest");
    }
    const Database = app.isPackaged
      ? require(path.join(process.resourcesPath, "api-server", "node_modules", "better-sqlite3"))
      : require("better-sqlite3");
    database = new Database(databasePath, { readonly: true, fileMustExist: true });
    const results = database.pragma("integrity_check");
    if (results.length !== 1 || results[0].integrity_check !== "ok") {
      throw new Error("Backup integrity check failed / فشل فحص سلامة النسخة");
    }
    database.close();
    database = null;
    return { ok: true, verified: true, backupDir: resolvedDir, databaseSizeBytes, manifest,
      warnings: ["تم التحقق من قاعدة البيانات فقط؛ ملفات المرفقات غير مشمولة / Database verified only; attachment files are not included."] };
  } catch (error) {
    return { ok: false, verified: false, backupDir, error: error?.message || String(error) };
  } finally {
    if (database?.open) database.close();
  }
}

function getAttachmentsRoot() {
  return path.join(resolveDataRoot(), "attachments");
}

function getUpdateInstallMarkerPath() {
  return path.join(
    app.getPath("appData"),
    "ledger",
    "ledger-install-marker.json"
  );
}

function consumeUpdateInstallMarker() {
  const markerPath = getUpdateInstallMarkerPath();

  try {
    if (!fs.existsSync(markerPath)) {
      return null;
    }

    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));

    fs.rmSync(markerPath, { force: true });

    if (!marker || typeof marker.type !== "string") {
      return null;
    }

    if (marker.type === "external") {
      return "external";
    }

    if (
      marker.type === "internal" &&
      typeof marker.token === "string" &&
      marker.token.trim()
    ) {
      const handoffPath = getInternalUpdateHandoffPath();

      if (!fs.existsSync(handoffPath)) {
        return "external";
      }

      const handoff = JSON.parse(
        fs.readFileSync(handoffPath, "utf8")
      );

      const expectedToken = crypto
        .createHash("sha256")
        .update(
          `${handoff.sourceVersion}|${handoff.createdAt}|${LICENSE_SECRET}`
        )
        .digest("hex");

      const tokenIsValid =
        timingSafeStringEqual(marker.token, expectedToken) &&
        timingSafeStringEqual(handoff.token, expectedToken);

      fs.rmSync(handoffPath, { force: true });

      return tokenIsValid ? "internal" : "external";
    }

    return "external";
  } catch (error) {
    console.error("[UPDATE][MARKER ERROR]", error);

    try {
      fs.rmSync(markerPath, { force: true });
    } catch {}

    return "external";
  }
}

async function getConfiguredStartupDatabase() {
  const configPath = path.join(app.getPath("userData"), "storage-config.json");
  let configText;
  try {
    configText = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`تعذرت قراءة إعدادات التخزين / Cannot read storage settings.\n${configPath}`, { cause: error });
  }

  let dataRoot;
  try {
    const config = JSON.parse(configText);
    dataRoot = typeof config?.dataRoot === "string" ? config.dataRoot.trim() : "";
    if (!dataRoot || !path.isAbsolute(dataRoot)) throw new Error("Invalid dataRoot");
  } catch (error) {
    throw new Error(`إعدادات مسار التخزين غير صالحة / Invalid storage settings.\n${configPath}`, { cause: error });
  }

  const databasePath = path.join(dataRoot, "database", "local.db");
  try {
    if (!fs.statSync(databasePath).isFile()) throw new Error("Expected a file");
    fs.accessSync(databasePath, fs.constants.R_OK | fs.constants.W_OK);
    return databasePath;
  } catch (error) {
    if (error.code === "ENOENT" && !isRestoreTest) {
      return recoverMissingStartupDatabase(dataRoot, databasePath);
    }
    throw new Error(`تعذر الوصول إلى قاعدة البيانات المحفوظة / Cannot access the configured database.\n${databasePath}`, { cause: error });
  }
}

async function assertRecoveryDestinationEmpty(databasePath) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = databasePath + suffix;
    try {
      await fs.promises.lstat(file);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    throw new Error(`يوجد ملف قاعدة بيانات في المسار المحدد / A database file already exists.\n${file}`);
  }
}

async function recoverMissingStartupDatabase(dataRoot, databasePath) {
  try {
    if (!(await fs.promises.stat(dataRoot)).isDirectory()) throw new Error("Expected a directory");
  } catch (error) {
    throw new Error(`مسار بيانات العمل غير متاح. تحقق من القرص وأعد فتح Ledger. / The configured data folder is unavailable.\n${dataRoot}`, { cause: error });
  }

  await assertRecoveryDestinationEmpty(databasePath);
  const backup = getInternalBackupInfo();
  if (!backup.lastSuccessfulAt) {
    throw new Error(`قاعدة العمل مفقودة ولا توجد نسخة احتياطية داخلية. / The work database is missing and no internal backup is available.\n${databasePath}`);
  }

  const { response } = await dialog.showMessageBox({
    type: "warning",
    title: "Ledger",
    message: "ملف قاعدة العمل مفقود. هل تريد استعادة النسخة الداخلية؟",
    detail: [
      `تاريخ النسخة / Backup date: ${new Date(backup.lastSuccessfulAt).toLocaleString()}`,
      `مسار الاستعادة / Restore destination: ${databasePath}`,
      "ستُستعاد البيانات المحفوظة حتى تاريخ النسخة. / Data will be restored as of the backup date.",
    ].join("\n"),
    buttons: ["إغلاق / Close", "استعادة قاعدة العمل / Restore Work Database"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (response !== 1) return undefined;

  const databaseDir = path.dirname(databasePath);
  try {
    await fs.promises.mkdir(databaseDir);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const temporaryFolder = await fs.promises.mkdtemp(path.join(databaseDir, ".restore-"));
  try {
    const candidate = path.join(temporaryFolder, "local.db");
    await backupAndVerifyDatabase(backup.path, candidate, true);
    await assertRecoveryDestinationEmpty(databasePath);
    // A hard link publishes the complete file and fails if the destination already exists.
    await fs.promises.link(candidate, databasePath);
    return databasePath;
  } finally {
    await fs.promises.rm(temporaryFolder, { recursive: true, force: true }).catch(console.error);
  }
}

function createWindow(configuredDatabasePath) {
  const basePath = app.isPackaged ? process.resourcesPath : __dirname;
  const apiPath = path.join(basePath, "api-server");
  const serverFile = path.join(apiPath, "dist", "index.cjs");
  const starterDbPath = path.join(apiPath, "lib", "db", "local.db");
  const appDataDbPath = configuredDatabasePath ?? getResolvedDatabasePath();
  if (configuredDatabasePath) {
    const dataRoot = path.dirname(path.dirname(configuredDatabasePath));
    ensureDataRootFolders(dataRoot);
    hideDataRoot(dataRoot);
  }

  appendBackendLog(`Resolved starter DB: ${starterDbPath}`);
  appendBackendLog(`Starter DB exists: ${fs.existsSync(starterDbPath)}`);
  appendBackendLog(`Resolved app DB: ${appDataDbPath}`);

  console.log("AppData DB path:", appDataDbPath);
  console.log("Starter DB path:", starterDbPath);

  if (!configuredDatabasePath && !fs.existsSync(appDataDbPath)) {
    if (!fs.existsSync(starterDbPath)) {
      throw new Error(`Starter SQLite database not found: ${starterDbPath}`);
    }

    fs.copyFileSync(starterDbPath, appDataDbPath);
    console.log("Copied starter DB:", appDataDbPath);
  }

  startLedgerBackendRecovery({ apiPath, serverFile, appDataDbPath });

    mainWindow = new BrowserWindow({
      width: 1400,
      height: 900,
      minWidth: 800,   // تمنع تشوه العناصر والخطوط عند تصغير النافذة جداً
      minHeight: 600,  // تمنع تشوه العناصر والخطوط عند تصغير النافذة جداً
      title: isRestoreTest ? "Ledger — نسخة اختبار / Restore Test" : "Ledger",
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        zoomFactor: 1.0, // 👈 تثبيت نسبة الخط والعرض على 100% ويمنع ارتداد الويندوز
        preload: path.join(
          app.isPackaged ? process.resourcesPath : __dirname,
          "preload.js"
        ),
      },
    });


  // Document titles still supply print and PDF filenames.
  mainWindow.on("page-title-updated", (event) => event.preventDefault());

  mainWindow.on("minimize", () => mainWindow.webContents.send("ledger-health:window-minimized"));
  mainWindow.on('restore', () => void ledgerBackendSupervisor.check('restore'));
  mainWindow.on('focus', () => void ledgerBackendSupervisor.check('focus'));
  mainWindow.on('closed', () => ledgerBackendSupervisor.stop());

  const userPreferences = readUserPreferences();
  saveUserPreferences({ zoomFactor: userPreferences.zoomFactor });
  setAppZoomFactor(userPreferences.zoomFactor, { save: false });

  const restoreAppZoom = () => setAppZoomFactor(appZoomFactor, { save: false });
  mainWindow.on("resize", restoreAppZoom);
  mainWindow.webContents.on("did-finish-load", () =>
    setAppZoomFactor(appZoomFactor, { save: false, notify: true })
  );
  for (const event of ["maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) {
    mainWindow.on(event, restoreAppZoom);
  }

  mainWindow.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: "question",
      buttons: ["البقاء / Stay", "المغادرة دون حفظ / Leave without saving"],
      defaultId: 0,
      cancelId: 0,
      title: "Ledger",
      message: "توجد تغييرات غير محفوظة. هل تريد إغلاق البرنامج؟",
      detail: "Unsaved changes will be lost if you close Ledger.",
      noLink: true,
    });
    if (choice === 1) {
      event.preventDefault();
    } else if (pendingRestoreTest) {
      const testRoot = path.dirname(pendingRestoreTest);
      pendingRestoreTest = undefined;
      fs.promises.rm(testRoot, { recursive: true, force: true }).catch(console.error);
    }
  });

  mainWindow.on("close", (event) => {
    if (!app.isQuittingForPrint && Array.from(printPreviewWindows).some((win) =>
      !win.isDestroyed() && (printPreviewJobs.get(win)?.pending ?? 0) > 0)) {
      event.preventDefault();
      mainCloseAfterPrinting = true;
      mainWindow.hide();
      for (const win of printPreviewWindows) {
        if (!win.isDestroyed()) win.close();
      }
      return;
    }
    closeAllPrintPreviewWindows();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.webContents.on("context-menu", (event, params) => {
    const template = [];

    if (params.isEditable) {
      template.push(
        { role: "undo", label: "Undo" },
        { role: "redo", label: "Redo" },
        { type: "separator" },
        { role: "cut", label: "Cut" },
        { role: "copy", label: "Copy" },
        { role: "paste", label: "Paste" },
        { role: "selectAll", label: "Select All" }
      );
    } else {
      template.push(
        { role: "copy", label: "Copy", enabled: !!params.selectionText },
        { role: "selectAll", label: "Select All" }
      );
    }

    Menu.buildFromTemplate(template).popup({
      window: mainWindow,
    });
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (details.frameName === "ledger-diagnostics-report") {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 1100,
          height: 800,
          title: "Diagnostics Report",
          autoHideMenuBar: false,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
          },
        },
      };
    }

    return { action: "allow" };
  });

  mainWindow.webContents.on("did-create-window", (childWindow, details) => {
    if (details.frameName === "ledger-diagnostics-report") {
      printPreviewWindows.add(childWindow);
      printPreviewWebContentsIds.add(childWindow.webContents.id);
      keepPrintPreviewOpenUntilFinished(childWindow);
      const state = getPrintPreviewJob(childWindow);
      state.pending++;
      childWindow.diagnosticsPreparing = true;
      childWindow.diagnosticsPrepareTimer = setTimeout(() => {
        if (!childWindow.isDestroyed() && childWindow.diagnosticsPreparing) {
          childWindow.diagnosticsPreparing = false;
          finishPrintPreviewJob(childWindow);
        }
      }, 10000);
      const childId = childWindow.webContents.id;
      childWindow.on("closed", () => {
        clearTimeout(childWindow.diagnosticsPrepareTimer);
        printPreviewWindows.delete(childWindow);
        printPreviewWebContentsIds.delete(childId);
        if (mainCloseAfterPrinting && printPreviewWindows.size === 0 && mainWindow && !mainWindow.isDestroyed()) {
          mainCloseAfterPrinting = false;
          mainWindow.close();
        }
      });
      setupDiagnosticsReportWindowMenu(childWindow);
    }
  });

  const loadFrontend = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const indexPath = resolveFrontendIndexPath();
    if (!app.isPackaged) {
      console.log("FRONTEND INDEX PATH =", indexPath);
    }
    mainWindow.loadFile(indexPath);
  };

  if (isRestoreTest) {
    const deadline = Date.now() + 30000;
    const waitForTestBackend = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (restoreTestBackendReady) {
        loadFrontend();
      } else if (Date.now() < deadline) {
        setTimeout(waitForTestBackend, 250);
      } else {
        dialog.showErrorBox("Ledger", "تعذر تشغيل قاعدة الاختبار / Restore test database did not start");
        mainWindow.close();
      }
    };
    waitForTestBackend();
  } else {
    setTimeout(loadFrontend, 3000);
  }
}

function buildApplicationMenuTemplate() {
  return [
    {
      label: "File",
      submenu: [
        { role: "reload", label: "Reload" },
        { role: "forceReload", label: "Force Reload" },
        { type: "separator" },
        { role: "quit", label: "Exit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo", label: "Undo" },
        { role: "redo", label: "Redo" },
        { type: "separator" },
        { role: "cut", label: "Cut" },
        { role: "copy", label: "Copy" },
        { role: "paste", label: "Paste" },
        { role: "selectAll", label: "Select All" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "toggleDevTools", label: "Developer Tools" },
        {
          label: "Reset Zoom",
          accelerator: "CommandOrControl+0",
          click: () => setAppZoomFactor(1),
        },
        {
          label: "Zoom In",
          accelerator: "CommandOrControl+=",
          click: () => adjustAppZoom("in"),
        },
        {
          label: "Zoom Out",
          accelerator: "CommandOrControl+-",
          click: () => adjustAppZoom("out"),
        },
        { type: "separator" },
        { role: "togglefullscreen", label: "Full Screen" },
      ],
    },
  ];
}

function setupApplicationMenu() {
  const template = buildApplicationMenuTemplate();
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function setupDiagnosticsReportWindowMenu(reportWindow) {
  if (!reportWindow || reportWindow.isDestroyed()) return;
  const diagnosticsFileMenu = { label: "File", submenu: [
    { label: "Print", accelerator: "CommandOrControl+P", click: () => printPrintPreviewWindow(reportWindow) },
    { label: "Save As", accelerator: "CommandOrControl+S", click: () => savePrintPreviewWindowAsPdf(reportWindow) },
    { type: "separator" },
    { label: "Close", accelerator: "CommandOrControl+W", click: () => closePrintPreviewWindow(reportWindow) },
  ] };
  const template = buildApplicationMenuTemplate().map(item => item.label === "File" ? diagnosticsFileMenu : item);
  reportWindow.setAutoHideMenuBar(false);
  reportWindow.setMenu(Menu.buildFromTemplate(template));
}

async function getPrintPreviewDefaultPdfName(printWindow) {
  if (!printWindow || printWindow.isDestroyed()) return "invoice-print.pdf";

  try {
    const pageTitle = await printWindow.webContents.executeJavaScript(
      "document.title || ''",
      true
    );
    const safeTitle = safeFileName(pageTitle);

    if (safeTitle && safeTitle.toLowerCase() !== "print preview") {
      return `${safeTitle}.pdf`;
    }
  } catch {
    // Fall back to the generic invoice print filename.
  }

  return "invoice-print.pdf";
}

function isInvoiceOutputPage(window) {
  return /#\/invoices\/\d+\/receipt(?:\?|$)/.test(window.webContents.getURL());
}

async function allowInvoiceOutput(window) {
  const contents = window.webContents;
  const url = contents.getURL();
  const fallback = "انتظر حتى يكتمل تحميل الفاتورة. / Wait for the invoice to finish loading.";
  let state;
  try {
    state = await contents.executeJavaScript(`(() => {
      const marker = document.querySelector("[data-invoice-output]");
      return marker ? { output: marker.dataset.invoiceOutput, reason: marker.dataset.outputReason } : null;
    })()`);
  } catch {
    // The preview may have closed or navigated during the check.
  }
  if (window.isDestroyed() || contents.getURL() !== url) return false;
  if (state?.output === "allowed") return true;
  dialog.showMessageBoxSync(window, {
    type: "info",
    message: state?.reason || fallback,
  });
  return false;
}

async function printPrintPreviewWindow(printWindow) {
  if (!printWindow || printWindow.isDestroyed()) return;
  if (isInvoiceOutputPage(printWindow) && !(await allowInvoiceOutput(printWindow))) return;
  if (printWindow.isDestroyed()) return;
  const state = getPrintPreviewJob(printWindow);
  if (state.pending > 0) return;
  cancelPrintPreviewIdleClose(printWindow);
  state.pending++;
  state.printDialog = true;
  try {
    printWindow.webContents.print({}, (success, failureReason) => {
      state.printDialog = false;
      if (!success && failureReason) console.log("[PRINT PREVIEW] Print ended:", failureReason);
      state.hasPrinted = true;
      focusMainWindowAfterPrinting();
      finishPrintPreviewJob(printWindow);
    });
  } catch (error) {
    state.printDialog = false;
    finishPrintPreviewJob(printWindow);
    console.error("[PRINT PREVIEW] Print failed:", error);
  }
}

async function savePrintPreviewWindowAsPdf(printWindow) {
  if (!printWindow || printWindow.isDestroyed()) return;
  if (isInvoiceOutputPage(printWindow) && !(await allowInvoiceOutput(printWindow))) return;
  if (printWindow.isDestroyed()) return;
  const state = getPrintPreviewJob(printWindow);
  if (state.pending > 0) return;
  cancelPrintPreviewIdleClose(printWindow);
  state.pending++;
  state.saveDialog = true;
  try {
    const defaultPath = await getPrintPreviewDefaultPdfName(printWindow);
    const { canceled, filePath } = await dialog.showSaveDialog(printWindow, {
      title: "Save Print Preview",
      defaultPath,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    state.saveDialog = false;
    if (canceled || !filePath || printWindow.isDestroyed()) return;
    if (isInvoiceOutputPage(printWindow) && !(await allowInvoiceOutput(printWindow))) return;
    if (state.closeRequested) printWindow.hide();
    focusMainWindowAfterPrinting();
  console.log("[PRINT PREVIEW][PDF] Before printToPDF:", {
    isDestroyed: printWindow.isDestroyed(),
    isLoading: printWindow.webContents.isLoading(),
    isLoadingMainFrame: printWindow.webContents.isLoadingMainFrame(),
    url: printWindow.webContents.getURL(),
    title: await printWindow.webContents.executeJavaScript("document.title || ''", true),
    readyState: await printWindow.webContents.executeJavaScript("document.readyState", true),
  });

  const pdf = await printWindow.webContents.printToPDF({
    printBackground: true,
    pageSize: "A4",
    marginsType: 1,
  });
    fs.writeFileSync(filePath, pdf);
  } catch (error) {
    console.error("Failed to save print preview:", error);
    if (!printWindow.isDestroyed() && !state.closeRequested) {
      dialog.showErrorBox("Save Failed", "Failed to save the print preview.");
    }
  } finally {
    state.saveDialog = false;
    state.hasPrinted = true;
    focusMainWindowAfterPrinting();
    finishPrintPreviewJob(printWindow);
  }
}

function closePrintPreviewWindow(printWindow) {
  if (!printWindow || printWindow.isDestroyed()) return;

  printWindow.close();
}

function buildPrintPreviewCommandItems(printWindow) {
  return [
    {
      label: "Print",
      accelerator: "CommandOrControl+P",
      click: () => printPrintPreviewWindow(printWindow),
    },
    {
      label: "Save As",
      accelerator: "CommandOrControl+S",
      click: () => void savePrintPreviewWindowAsPdf(printWindow),
    },
    { type: "separator" },
    {
      label: "Zoom In",
      accelerator: "CommandOrControl+=",
      click: () => adjustPrintPreviewWindowZoom(printWindow, "in"),
    },
    {
      label: "Zoom Out",
      accelerator: "CommandOrControl+-",
      click: () => adjustPrintPreviewWindowZoom(printWindow, "out"),
    },
    {
      label: "Reset Zoom",
      accelerator: "CommandOrControl+0",
      click: () => resetPrintPreviewWindowZoom(printWindow),
    },
    { type: "separator" },
    {
      label: "Close",
      accelerator: "CommandOrControl+W",
      click: () => closePrintPreviewWindow(printWindow),
    },
  ];
}

function setupPrintPreviewWindowMenu(printWindow) {
  if (!printWindow || printWindow.isDestroyed()) return;

  const printPreviewFileMenu = {
    label: "File",
    submenu: [
      {
        label: "Print",
        accelerator: "CommandOrControl+P",
        click: () => printPrintPreviewWindow(printWindow),
      },
      {
        label: "Save As",
        accelerator: "CommandOrControl+S",
        click: () => void savePrintPreviewWindowAsPdf(printWindow),
      },
      { type: "separator" },
      {
        label: "Close",
        accelerator: "CommandOrControl+W",
        click: () => closePrintPreviewWindow(printWindow),
      },
    ],
  };
  const printPreviewViewMenu = {
    label: "View",
    submenu: [
      {
        label: "Reset Zoom",
        accelerator: "CommandOrControl+0",
        click: () => resetPrintPreviewWindowZoom(printWindow),
      },
      {
        label: "Zoom In",
        accelerator: "CommandOrControl+=",
        click: () => adjustPrintPreviewWindowZoom(printWindow, "in"),
      },
      {
        label: "Zoom Out",
        accelerator: "CommandOrControl+-",
        click: () => adjustPrintPreviewWindowZoom(printWindow, "out"),
      },
      { type: "separator" },
      {
        role: "togglefullscreen",
        label: "Full Screen",
      },
    ],
  };
  const printPreviewMenuTemplate = buildApplicationMenuTemplate().map((item) =>
    item.label === "File"
      ? printPreviewFileMenu
      : item.label === "View"
      ? printPreviewViewMenu
      : item
  );
  const menu = Menu.buildFromTemplate(printPreviewMenuTemplate);

  printWindow.setAutoHideMenuBar(false);
  printWindow.setMenu(menu);
  printWindow.webContents.on("context-menu", () => {
    if (printWindow.isDestroyed()) return;

    Menu.buildFromTemplate(buildPrintPreviewCommandItems(printWindow)).popup({
      window: printWindow,
    });
  });
}

function sendUpdateStatus(channel, payload = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

autoUpdater.on("checking-for-update", () => {
  sendUpdateStatus("update-checking");
});

autoUpdater.on("update-available", (info) => {
  updateInfo = info;
  updateDownloaded = false;
  sendUpdateStatus("update-available", info);
});

autoUpdater.on("update-not-available", (info) => {
  updateInfo = info;
  updateDownloaded = false;
  sendUpdateStatus("update-not-available", info);
});

autoUpdater.on("download-progress", (progress) => {
  sendUpdateStatus("update-download-progress", progress);
});

autoUpdater.on("update-downloaded", (info) => {
  updateInfo = info;
  updateDownloaded = true;
  sendUpdateStatus("update-downloaded", info);
});

autoUpdater.on("error", (error) => {
  sendUpdateStatus("update-error", {
    message: error?.message || String(error),
  });
});

ipcMain.handle("device:get-identity", async (event) => {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throw new Error("Device identity access denied");
  }

  const basePath = app.isPackaged ? process.resourcesPath : __dirname;

  const {
    getDeviceIdentity,
    getPairingFingerprint,
  } = require(
    path.join(basePath, "api-server", "dist", "device-identity.cjs")
  );

  const identity = await getDeviceIdentity(app);

  return {
    deviceId: identity.deviceId,
    publicKey: identity.publicKey,
    fingerprint: getPairingFingerprint(identity.publicKey),
    createdAt: identity.createdAt,
  };
});
let ledgerPairingSessions = null;

function getLedgerDeviceModule() {
  const basePath = app.isPackaged ? process.resourcesPath : __dirname;

  return require(
    path.join(basePath, "api-server", "dist", "device-identity.cjs")
  );
}

function assertLedgerDeviceIPC(event) {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throw new Error("Device pairing access denied");
  }
}

function getLedgerPairingSessions() {
  if (!ledgerPairingSessions) {
    const { PairingSessionStore } = getLedgerDeviceModule();
    ledgerPairingSessions = new PairingSessionStore();
  }

  return ledgerPairingSessions;
}

ipcMain.handle("device:pairing-export-file", async (event, transfer) => {
  assertLedgerDeviceIPC(event);
  const { validatePairingTransfer } = getLedgerDeviceModule();
  const file = validatePairingTransfer(transfer);
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Ledger — تصدير ملف توثيق الجهاز / Export pairing file",
    defaultPath: `Ledger-device-${file.kind}.ledger-pairing`,
    filters: [{ name: "Ledger Device Pairing", extensions: ["ledger-pairing"] }],
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  validatePairingTransfer(file); // It may have expired while the dialog was open.
  await fs.promises.writeFile(result.filePath, JSON.stringify(file, null, 2), { mode: 0o600 });
  return { canceled: false };
});

ipcMain.handle("device:pairing-import-file", async (event) => {
  assertLedgerDeviceIPC(event);
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Ledger — استيراد ملف توثيق الجهاز / Import pairing file",
    properties: ["openFile"],
    filters: [{ name: "Ledger Device Pairing", extensions: ["ledger-pairing"] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const handle = await fs.promises.open(result.filePaths[0], "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 32768) throw new Error("ملف التوثيق غير صالح أو حجمه كبير / Invalid pairing file");
    const bytes = Buffer.alloc(32769);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 32768) throw new Error("ملف التوثيق كبير / Pairing file too large");
    const { validatePairingTransfer } = getLedgerDeviceModule();
    return validatePairingTransfer(JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")));
  } finally {
    await handle.close();
  }
});

ipcMain.handle("device:pairing-create-request", async (event) => {
  assertLedgerDeviceIPC(event);

  const { createPairingRequest } = getLedgerDeviceModule();
  return createPairingRequest(app);
});

ipcMain.handle("device:pairing-receive-request", async (event, request) => {
  assertLedgerDeviceIPC(event);

  const {
    createPairingResponse,
  } = getLedgerDeviceModule();

  // Validate the request before retaining a pairing session.
  const response = createPairingResponse(request);

  const session = getLedgerPairingSessions().create(
    response.pairingId,
    response.deviceId,
    response.publicKey
  );

  // The response MUST contain the saved single-use challenge.
  return {
    ...response,
    challenge: session.challenge,
  };
});

ipcMain.handle("device:pairing-sign-response", async (event, response) => {
  assertLedgerDeviceIPC(event);

  const { createSignedPairingProof } = getLedgerDeviceModule();

  return createSignedPairingProof(app, response);
});

ipcMain.handle(
  "device:pairing-complete",
  async (event, response, proof, approvedFingerprint, name) => {
    assertLedgerDeviceIPC(event);

    const {
      completeApprovedPairing,
      getPairingFingerprint,
    } = getLedgerDeviceModule();

    const fingerprint = getPairingFingerprint(response.publicKey);

    if (
      typeof approvedFingerprint !== "string" ||
      approvedFingerprint.trim().toUpperCase() !== fingerprint
    ) {
      throw new Error("Device fingerprint approval does not match");
    }

    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      buttons: ["إلغاء / Cancel", "اعتماد الجهاز / Approve Device"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: "Ledger — توثيق الأجهزة / Device Pairing",
      message: "اعتمد الجهاز بعد مقارنة بصمته من شاشة هويته. / Compare the fingerprint independently before approval.",
      detail: `Device: ${response.deviceId}\nFingerprint: ${fingerprint}`,
    });

    if (confirmation.response !== 1) {
      throw new Error("Device pairing was not approved");
    }

    return completeApprovedPairing(
      app,
      getLedgerPairingSessions(),
      response,
      proof,
      approvedFingerprint,
      name ?? null
    );
  }
);

let ledgerMutualPairing = null;
let ledgerCompactPairing = null;
ipcMain.handle("device:mutual-pairing", async (event, action, payload, approvedFingerprint, name) => {
  assertLedgerDeviceIPC(event);
  const { MutualPairingStore, validateMutualTransfer, getPairingFingerprint } = getLedgerDeviceModule();
  if (["create-simple", "approve-request", "approve-response"].includes(action)) {
    const { CompactPairingStore, validateCompactTransfer } = getLedgerDeviceModule();
    ledgerCompactPairing ??= new CompactPairingStore();
    if (action === "create-simple") return ledgerCompactPairing.create(app);
    validateCompactTransfer({ format: "ledger-device-pairing", version: 3, kind: action === "approve-request" ? "request" : "response", payload });
    const fingerprint = getPairingFingerprint(payload.publicKey);
    if (typeof approvedFingerprint !== "string" || approvedFingerprint.trim().toUpperCase() !== fingerprint) throw new Error("Device fingerprint approval does not match");
    if (name != null && (typeof name !== "string" || name.length > 100)) throw new Error("Invalid device name");
    const result = await dialog.showMessageBox(mainWindow, {
      type: "warning", buttons: ["إلغاء / Cancel", "اعتماد الجهاز / Approve Device"], defaultId: 0, cancelId: 0, noLink: true,
      title: "Ledger — توثيق الأجهزة / Device Pairing",
      message: "قارن بصمة الجهاز الآخر من شاشة هويته قبل الموافقة. / Independently compare the other device fingerprint before approval.",
      detail: `Device: ${payload.deviceId}\nFingerprint: ${fingerprint}`,
    });
    if (result.response !== 1) throw new Error("Device pairing was not approved");
    return action === "approve-request"
      ? ledgerCompactPairing.receive(app, payload, approvedFingerprint, name ?? null)
      : ledgerCompactPairing.finish(app, payload, approvedFingerprint, name ?? null);
  }
  ledgerMutualPairing ??= new MutualPairingStore();
  if (action === "create") return ledgerMutualPairing.create(app);
  const expected = { receive: "request", prove: "response", approve: "proof", finish: "confirmation" }[action];
  if (!expected) throw new Error("Invalid mutual pairing action");
  validateMutualTransfer({ format: "ledger-device-pairing", version: 2, kind: expected, payload });
  if (action === "prove" || action === "approve") {
    const peer = action === "prove" ? payload : payload.response.request;
    const fingerprint = getPairingFingerprint(peer.publicKey);
    if (typeof approvedFingerprint !== "string" || approvedFingerprint.trim().toUpperCase() !== fingerprint) throw new Error("Device fingerprint approval does not match");
    const result = await dialog.showMessageBox(mainWindow, {
      type: "warning", buttons: ["إلغاء / Cancel", "اعتماد الجهاز / Approve Device"], defaultId: 0, cancelId: 0, noLink: true,
      title: "Ledger — توثيق الأجهزة / Device Pairing",
      message: "قارن بصمة الجهاز الآخر من شاشة هويته قبل الموافقة. / Independently compare the other device fingerprint before approval.",
      detail: `Device: ${peer.deviceId}\nFingerprint: ${fingerprint}`,
    });
    if (result.response !== 1) throw new Error("Device pairing was not approved");
  }
  if (name != null && (typeof name !== "string" || name.length > 100)) throw new Error("Invalid device name");
  if (action === "receive") return ledgerMutualPairing.receive(app, payload);
  if (action === "prove") return ledgerMutualPairing.prove(app, payload, approvedFingerprint, name ?? null);
  if (action === "approve") return ledgerMutualPairing.approve(app, payload, approvedFingerprint, name ?? null);
  return ledgerMutualPairing.finish(app, payload);
});

ipcMain.handle("device:trusted-list", async (event) => {
  assertLedgerDeviceIPC(event);

  const { listTrustedDevices } = getLedgerDeviceModule();

  const devices = await listTrustedDevices(app);

  return devices.map(({ deviceId, publicKey, name, trustedAt, revokedAt }) => ({
    deviceId,
    publicKey,
    name,
    trustedAt,
    revokedAt,
  }));
});

// Pairing remains manual. A private LAN endpoint is saved separately from trust.
function validatePeerChannel(channel = "lan") {
  if (channel !== "lan" && channel !== "netbird") throw new Error("Invalid connection type");
  return channel;
}
function normalizePeerEndpoint(input, channel = "lan") {
  validatePeerChannel(channel);
  if (typeof input !== "string" || input.length > 64) throw new Error("Invalid peer address");
  const raw = input.trim().replace(/^http:\/\//i, "").replace(/\/$/, "");
  const match = /^((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/.exec(raw);
  if (!match) throw new Error("Use a private IPv4 address and port, e.g. 192.168.1.20:3000");
  const [host, portText] = raw.split(":");
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some(x => !Number.isInteger(x) || x < 0 || x > 255)) throw new Error("Invalid IP address");
  const netbirdIP = parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
  const privateIP = parts[0] === 10 || parts[0] === 127 ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
  const port = Number(portText);
  if (!(channel === "netbird" ? netbirdIP : privateIP) || port < 1 || port > 65535) {
    throw new Error(channel === "netbird" ? "Use a NetBird IPv4 address (100.64.0.0/10) and port" : "Private LAN address required");
  }
  return `${parts.join(".")}:${port}`;
}
function peerEndpointFile(channel = "lan") {
  validatePeerChannel(channel);
  return path.join(app.getPath("userData"), channel === "netbird" ? "peer-netbird-endpoints.json" : "peer-endpoints.json");
}
function readPeerEndpoints(channel = "lan") {
  try { return JSON.parse(fs.readFileSync(peerEndpointFile(channel), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}
ipcMain.handle("device:peer-endpoints", async (event, channel = "lan") => {
  validatePeerChannel(channel);
  assertLedgerDeviceIPC(event);
  const { listTrustedDevices } = getLedgerDeviceModule();
  const peers = await listTrustedDevices(app);
  const saved = readPeerEndpoints(channel);
  return peers.filter(d => !d.revokedAt).map(d => ({
    deviceId: d.deviceId, name: d.name, address: saved[d.deviceId] || "",
  }));
});
ipcMain.handle("device:peer-set-endpoint", async (event, deviceId, address, channel = "lan") => {
  validatePeerChannel(channel);
  assertLedgerDeviceIPC(event);
  const { getTrustedDevice } = getLedgerDeviceModule();
  const trusted = await getTrustedDevice(app, deviceId);
  if (!trusted || trusted.revokedAt) throw new Error("Device is not trusted");
  const normalized = address?.trim() ? normalizePeerEndpoint(address, channel) : "";
  const saved = readPeerEndpoints(channel);
  if (normalized) saved[trusted.deviceId] = normalized;
  else delete saved[trusted.deviceId];
  const file = peerEndpointFile(channel);
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(saved, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { ok: true };
});

// A TCP check confirms reachability only. Attachment identity is verified separately.
ipcMain.handle("device:peer-test-endpoint", async (event, deviceId, address, channel = "lan") => {
  assertLedgerDeviceIPC(event);
  validatePeerChannel(channel);
  const { getTrustedDevice } = getLedgerDeviceModule();
  const trusted = await getTrustedDevice(app, deviceId);
  if (!trusted || trusted.revokedAt) throw new Error("Device is not trusted");
  const endpoint = normalizePeerEndpoint(address, channel);
  const [host, port] = endpoint.split(":");
  return await new Promise(resolve => {
    const socket = require("node:net").createConnection({ host, port: Number(port) });
    let settled = false;
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, error });
    };
    socket.setTimeout(5000);
    socket.once("connect", () => finish(true, null));
    socket.once("timeout", () => finish(false, "TIMEOUT"));
    socket.once("error", error => finish(false, error.code || "CONNECTION_FAILED"));
  });
});

async function tryTrustedPeerAttachment(payload, root) {
  if (!payload.syncId || !/^[a-f0-9]{64}$/i.test(payload.fileHash || "") ||
      !Number.isSafeInteger(payload.fileSize) || payload.fileSize < 0 ||
      !payload.storedName || !payload.declarationBaseNumber) return null;
  const { getDeviceIdentity, listTrustedDevices } = getLedgerDeviceModule();
  const identity = await getDeviceIdentity(app);
  const peers = (await listTrustedDevices(app)).filter(d => !d.revokedAt);
  const endpoints = readPeerEndpoints();
  const netbirdEndpoints = readPeerEndpoints("netbird");
  const baseRoutes = peers.flatMap(peer => [
    { peer, channel: "lan", address: endpoints[peer.deviceId] },
    { peer, channel: "netbird", address: netbirdEndpoints[peer.deviceId] },
  ]).filter(route => route.address);
  const { Readable } = require("node:stream");
  const { pipeline } = require("node:stream/promises");
  const fsp = fs.promises;
  const attachmentRoot = path.resolve(root, "attachments");
  const dir = path.resolve(attachmentRoot, "declarations", payload.declarationBaseNumber);
  const destination = path.resolve(dir, payload.storedName);
  if (!isPathInside(attachmentRoot, destination) ||
      !/^[a-z0-9]+$/i.test(payload.declarationBaseNumber) ||
      safeStoredAttachmentName(payload.storedName) !== payload.storedName) return null;

  // Dedicated read-only attachment service remains available when Ledger is closed.
  // Prefer the service and VPN to avoid waiting for a closed Ledger API.
  const routes = [...baseRoutes].sort((a, b) => Number(b.channel === "netbird") - Number(a.channel === "netbird")).flatMap(route => {
    if (!route.address) return [];
    try {
      const endpoint = normalizePeerEndpoint(route.address, route.channel);
      const host = endpoint.split(":")[0];
      return endpoint.endsWith(":3001") ? [route] :
        [{ ...route, address: `${host}:3001` }, route];
    } catch { return []; }
  });

  for (const { peer, address, channel } of routes) {
    if (!address) continue;
    let temp = null;
    try {
      const endpoint = normalizePeerEndpoint(address, channel);
      // Skip unreachable addresses quickly; the transfer keeps its existing timeout.
      const reachable = await new Promise(resolve => {
        const [host, port] = endpoint.split(":");
        const socket = require("node:net").createConnection({ host, port: Number(port) });
        let settled = false;
        const finish = ok => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve(ok);
        };
        socket.setTimeout(1500);
        socket.once("connect", () => finish(true));
        socket.once("timeout", () => finish(false));
        socket.once("error", () => finish(false));
      });
      if (!reachable) continue;
      const time = String(Date.now());
      const nonce = crypto.randomBytes(16).toString("hex");
      const canonical = ["LEDGER_PEER_ATTACHMENT_V1", identity.deviceId,
        peer.deviceId, payload.syncId, time, nonce].join("|");
      const signature = crypto.sign(null, Buffer.from(canonical), identity.privateKey).toString("base64");
      const reply = await fetch(`http://${endpoint}/api/peer-attachments/${payload.syncId}`, {
        headers: {
          "X-Ledger-Device-Id": identity.deviceId,
          "X-Ledger-Target-Id": peer.deviceId,
          "X-Ledger-Timestamp": time,
          "X-Ledger-Nonce": nonce,
          "X-Ledger-Signature": signature,
        },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!reply.ok || !reply.body ||
          reply.headers.get("content-length") !== String(payload.fileSize) ||
          reply.headers.get("x-ledger-file-hash")?.toLowerCase() !== payload.fileHash.toLowerCase()) continue;
      const signedReply = ["LEDGER_PEER_ATTACHMENT_REPLY_V1", peer.deviceId,
        identity.deviceId, payload.syncId, nonce, payload.fileHash.toLowerCase(),
        String(payload.fileSize)].join("|");
      if (!crypto.verify(null, Buffer.from(signedReply), peer.publicKey,
            Buffer.from(reply.headers.get("x-ledger-reply-signature") || "", "base64"))) continue;
      await fsp.mkdir(dir, { recursive: true });
      const realRoot = await fsp.realpath(attachmentRoot);
      const realDir = await fsp.realpath(dir);
      if (!isPathInside(realRoot, realDir)) continue;
      temp = path.join(realDir, `.ledger-peer-${crypto.randomBytes(8).toString("hex")}.tmp`);
      let bytes = 0;
      const hash = crypto.createHash("sha256");
      const { Transform } = require("node:stream");
      const guard = new Transform({ transform(chunk, _enc, cb) {
        bytes += chunk.length;
        if (bytes > payload.fileSize) return cb(new Error("Peer attachment exceeds expected size"));
        hash.update(chunk); cb(null, chunk);
      }});
      await pipeline(Readable.fromWeb(reply.body), guard, fs.createWriteStream(temp, { flags: "wx" }));
      if (bytes !== payload.fileSize || hash.digest("hex") !== payload.fileHash.toLowerCase()) continue;
      // Do not overwrite an existing mismatched file.
      try { await fsp.link(temp, destination); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      const stat = await fsp.stat(destination);
      if (!stat.isFile() || stat.size !== payload.fileSize) continue;
      const check = crypto.createHash("sha256");
      for await (const chunk of fs.createReadStream(destination)) check.update(chunk);
      if (check.digest("hex") !== payload.fileHash.toLowerCase()) continue;
      return destination;
    } catch (error) {
      console.warn("Trusted peer attachment unavailable:", peer.deviceId, error.message);
    } finally {
      if (temp) await fsp.rm(temp, { force: true }).catch(() => undefined);
    }
  }
  return null;
}

ipcMain.handle("app:get-version", () => app.getVersion());

ipcMain.handle("app:open-browser", async (event) => {
  if (!mainWindow || mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents || !ledgerBrowserPort) {
    return false;
  }
  await shell.openExternal(`http://127.0.0.1:${ledgerBrowserPort}/ledger/`);
  return true;
});
function healthReportWindow(event, report) {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed() ||
      (window !== mainWindow && !printPreviewWindows.has(window)) ||
      event.senderFrame !== event.sender.mainFrame ||
      typeof report !== "string" || !report.startsWith("Ledger Desktop ") ||
      Buffer.byteLength(report, "utf8") > 16 * 1024) return null;
  return window;
}

ipcMain.handle("ledger-health:copy-report", (event, report) => {
  if (!healthReportWindow(event, report)) return false;
  clipboard.writeText(report);
  return true;
});

ipcMain.handle("ledger-health:save-report", async (event, report) => {
  const window = healthReportWindow(event, report);
  if (!window) return "failed";
  try {
    const date = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const selection = await dialog.showSaveDialog(window, {
      defaultPath: path.join(app.getPath("desktop"), `Ledger-Diagnostic-${date}.txt`),
      filters: [{ name: "Text file", extensions: ["txt"] }],
    });
    if (selection.canceled || !selection.filePath) return "canceled";
    const file = selection.filePath;
    if (path.extname(file).toLowerCase() !== ".txt") return "failed";
    await fs.promises.writeFile(file, "\uFEFF" + report.replace(/\r?\n/g, "\r\n"), "utf8");
    try {
      return (await shell.openPath(file)) === "" ? "opened" : "saved";
    } catch {
      return "saved";
    }
  } catch {
    return "failed";
  }
});

ipcMain.handle("ledger-health:check", async (event) => {
  if (!ledgerBackendSupervisor || !mainWindow || mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents) return "unavailable";
  await ledgerBackendSupervisor.check("health-assistant");
  return ledgerBackendSupervisor.status();
});

console.log("Electron app.getVersion():", app.getVersion());

function readPackagedEnvValue(key) {
  try {
    const envPath = path.join(process.resourcesPath, "api-server", ".env");
    const content = fs.readFileSync(envPath, "utf8");

    const line = content
      .split(/\r?\n/)
      .find((entry) => entry.trim().startsWith(`${key}=`));

    if (!line) return "";

    return line
      .slice(line.indexOf("=") + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  } catch {
    return "";
  }
}

const desktopDeveloperSessions = new WeakSet();

ipcMain.handle("developer:lock", event => {
  if (canAccessInternalBackup(event)) desktopDeveloperSessions.delete(event.sender);
});

ipcMain.handle("developer:unlock", async (event, password) => {
  const expectedPassword =
    process.env.DEVELOPER_PASSWORD || readPackagedEnvValue("DEVELOPER_PASSWORD");

  if (!expectedPassword || password !== expectedPassword) {
    return { ok: false };
  }

  if (canAccessInternalBackup(event)) desktopDeveloperSessions.add(event.sender);
  return { ok: true };
});

ipcMain.handle("storage:open-data-folder", async () => {
  try {
    const { shell } = require("electron");
    const { resolveDataRoot } = require("./api-server/dist/utils/storage/resolve-data-root");

    const dataRoot = resolveDataRoot();

    await shell.openPath(dataRoot);

    return { ok: true, dataRoot };
  } catch (error) {
    console.error("[DATA ROOT][OPEN ERROR]", error);

    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("data-root:analyze-migration", async () => {
  try {
    return {
      ok: true,
      report: analyzeDataRootMigration(),
    };
  } catch (error) {
    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("backup:analyze-readiness", async () => {
  try {
    return {
      ok: true,
      report: analyzeBackupReadiness(),
    };
  } catch (error) {
    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("backup:create-manifest", async () => {
  try {
    return {
      ok: true,
      manifest: createBackupManifest(),
    };
  } catch (error) {
    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

let lastHealthBackupFailed = false;

ipcMain.handle("ledger-health:backup-status", async (event) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame) return null;
  let lastSuccessfulAt = null;
  let folderUnavailable = false;
  let lowSpace = false;
  try {
    const report = analyzeBackupReadiness();
    folderUnavailable = !report.backupsRootWritable;
    if (report.backupsRootExists) {
      const space = await fs.promises.statfs(report.backupsRoot);
      lowSpace = space.bavail * space.bsize < report.databaseSizeBytes;
      const candidates = await fs.promises.readdir(report.backupsRoot, { withFileTypes: true });
      const directories = candidates.filter(entry => entry.isDirectory() && /^backup-\d{4}-/.test(entry.name))
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const entry of directories) {
        const folder = path.join(report.backupsRoot, entry.name);
        try {
          const metadata = await fs.promises.stat(path.join(folder, "manifest.json"));
          if (!metadata.isFile() || metadata.size > 65536) continue;
          const manifest = JSON.parse(await fs.promises.readFile(path.join(folder, "manifest.json"), "utf8"));
          const database = await fs.promises.stat(path.join(folder, "local.db"));
          if (manifest.backup?.type === "database-only" && manifest.database?.backupFile === "local.db" &&
              database.isFile() && database.size > 0 && database.size === manifest.database.backupSizeBytes &&
              typeof manifest.createdAt === "string" && Number.isFinite(Date.parse(manifest.createdAt))) {
            lastSuccessfulAt = manifest.createdAt;
            break;
          }
        } catch {}
      }
    }
  } catch {
    folderUnavailable = true;
  }
  return { lastSuccessfulAt, folderUnavailable, lowSpace, lastAttemptFailed: lastHealthBackupFailed };
});

ipcMain.handle("backup:create-directory", async () => {
  try {
    const result = await createBackupDirectory();
    lastHealthBackupFailed = false;
    return result;
  } catch (error) {
    lastHealthBackupFailed = true;
    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

let internalBackupInProgress = false;
const internalBackupIntervalMs = 30_000;
let internalBackupTimer;
let internalBackupWatcher;
let internalBackupSourceIdentity;
let lastBackedUpDataVersion;
let automaticBackupError = null;
let internalBackupShuttingDown = false;

let internalBackupPaused = false;

function closeInternalBackupWatcher() {
  if (internalBackupWatcher?.open) internalBackupWatcher.close();
  internalBackupWatcher = undefined;
  internalBackupSourceIdentity = undefined;
  lastBackedUpDataVersion = undefined;
}

function scheduleInternalBackup() {
  if (internalBackupShuttingDown || internalBackupTimer || internalBackupPaused) return;
  internalBackupTimer = setTimeout(async () => {
    internalBackupTimer = undefined;
    try {
      await checkForAutomaticBackup();
    } catch (error) {
      automaticBackupError = error.message || String(error);
      console.error("[LEDGER][INTERNAL BACKUP]", automaticBackupError);
      closeInternalBackupWatcher();
    } finally {
      scheduleInternalBackup();
    }
  }, internalBackupIntervalMs);
  internalBackupTimer.unref();
}

async function checkForAutomaticBackup() {
  if (internalBackupShuttingDown || internalBackupPaused ||
      !activeDesktopDatabasePath || internalBackupInProgress) return;

  const stat = fs.statSync(activeDesktopDatabasePath, { bigint: true });
  const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  if (!internalBackupWatcher || internalBackupSourceIdentity !== identity) {
    closeInternalBackupWatcher();
    const Database = getBackupDatabaseConstructor();
    internalBackupWatcher = new Database(activeDesktopDatabasePath, { readonly: true, fileMustExist: true });
    internalBackupSourceIdentity = identity;
  }

  const dataVersion = internalBackupWatcher.pragma("data_version", { simple: true });
  if (dataVersion === lastBackedUpDataVersion && getInternalBackupInfo().lastSuccessfulAt) return;
  const result = await createInternalBackup();
  if (!result.ok) throw new Error(result.error);

  lastBackedUpDataVersion = dataVersion;
  automaticBackupError = null;
}

function stopAutomaticInternalBackup() {
  internalBackupShuttingDown = true;
  clearTimeout(internalBackupTimer);
  internalBackupTimer = undefined;
  closeInternalBackupWatcher();
}


function internalBackupPath() {
  return path.join(app.getPath("userData"), "backups", "internal", "local.db");
}

function canAccessInternalBackup(event) {
  return mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame;
}

function getInternalBackupInfo() {
  const path = internalBackupPath();
  let lastSuccessfulAt = null;
  try {
    const stat = fs.lstatSync(path);
    if (stat.isFile() && stat.size > 0) lastSuccessfulAt = stat.mtime.toISOString();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { ok: true, path, lastSuccessfulAt, automaticEnabled: !internalBackupPaused, automaticError: automaticBackupError };
}

ipcMain.handle("backup:internal-status", event => {
  if (!canAccessInternalBackup(event)) return { ok: false };
  try {
    return getInternalBackupInfo();
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("storage:show-active-database", event => {
  if (!canAccessInternalBackup(event)) return { ok: false };
  try {
    if (!activeDesktopDatabasePath || !fs.statSync(activeDesktopDatabasePath).isFile()) {
      return { ok: false, error: "Active database file was not found" };
    }
    shell.showItemInFolder(activeDesktopDatabasePath);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("backup:open-internal-folder", async event => {
  if (!canAccessInternalBackup(event)) return { ok: false };
  try {
    const backup = getInternalBackupInfo();
    if (!backup.lastSuccessfulAt) return { ok: false, error: "Internal backup file was not found" };
    const error = await shell.openPath(path.dirname(backup.path));
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("backup:verify-internal", event => {
  if (!canAccessInternalBackup(event)) return { ok: false };
  if (internalBackupInProgress) return { ok: false, error: "Internal backup is already running" };
  let database;
  try {
    const info = getInternalBackupInfo();
    if (!info.lastSuccessfulAt) return { ok: false, error: "Internal backup file was not found" };
    const Database = getBackupDatabaseConstructor();
    database = new Database(info.path, { readonly: true, fileMustExist: true });
    assertBackupIntegrity(database);
    return info;
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (database?.open) database.close();
  }
});

ipcMain.handle("backup:open-restore-test", async (event, password) => {
  if (!app.isPackaged || isRestoreTest || !canAccessInternalBackup(event)) {
    return { ok: false, error: "Restore testing is available in the packaged Ledger Desktop app" };
  }
  const expected = process.env.DEVELOPER_PASSWORD || readPackagedEnvValue("DEVELOPER_PASSWORD");
  if (!expected || password !== expected) return { ok: false, error: "Invalid developer password" };
  if (internalBackupInProgress || pendingRestoreTest || internalBackupShuttingDown) {
    return { ok: false, error: "A backup operation is already running" };
  }

  internalBackupInProgress = true;
  let testRoot;
  try {
    const backup = getInternalBackupInfo();
    if (!backup.lastSuccessfulAt) throw new Error("Internal backup file was not found");
    const license = readLicensePreferences();
    if (!getLicenseStatus().valid) throw new Error("Activate Ledger before opening a restore test");

    testRoot = await fs.promises.mkdtemp(path.join(app.getPath("temp"), "Ledger-Desktop-Restore-"));
    const profile = path.join(testRoot, "profile");
    const dataRoot = path.join(testRoot, "data");
    const databaseDir = path.join(dataRoot, "database");
    const licenseDir = path.join(dataRoot, "license");
    await fs.promises.mkdir(profile);
    await fs.promises.mkdir(databaseDir, { recursive: true });
    await fs.promises.mkdir(licenseDir);
    await backupAndVerifyDatabase(backup.path, path.join(databaseDir, "local.db"), true);
    await fs.promises.copyFile(resolveLicensePath(license), path.join(licenseDir, "license.json"));
    await fs.promises.writeFile(path.join(profile, "start-backend.cjs"), restoreTestBackendSource);
    await fs.promises.writeFile(path.join(profile, "storage-config.json"), JSON.stringify({ dataRoot }));

    if (!canAccessInternalBackup(event) || internalBackupShuttingDown) {
      throw new Error("Ledger is closing");
    }
    pendingRestoreTest = profile;
    setImmediate(() => mainWindow?.close());
    return { ok: true };
  } catch (error) {
    if (testRoot) await fs.promises.rm(testRoot, { recursive: true, force: true }).catch(console.error);
    return { ok: false, error: error.message };
  } finally {
    internalBackupInProgress = false;
  }
});

const restoreTestBackendSource = `
const net = require("node:net");
const originalListen = net.Server.prototype.listen;
const port = Number(process.env.PORT);
net.Server.prototype.listen = function (...args) {
  const first = args[0];
  const requestedPort = first && typeof first === "object" ? first.port : first;
  if (Number(requestedPort) !== port) throw new Error("Unexpected listener in restore test");
  const callback = args.find(arg => typeof arg === "function");
  this.once("listening", () => process.send?.({ type: "ledger-restore-test-listening" }));
  return originalListen.call(this, { port, host: "127.0.0.1" }, callback);
};
process.argv.splice(1, 1);
require(process.argv[1]);
`;

ipcMain.handle("backup:set-internal-paused", async (event, paused, token) => {
  if (!canAccessInternalBackup(event) || typeof paused !== "boolean") return { ok: false };
  try {
    if (!desktopDeveloperSessions.has(event.sender)) {
      if (typeof token !== "string" || !token || !ledgerBrowserPort) {
        return { ok: false, error: "An active developer or administrator session is required" };
      }
      const response = await fetch(`http://127.0.0.1:${ledgerBrowserPort}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok || (await response.json()).role !== "admin") {
        return { ok: false, error: "An active developer or administrator session is required" };
      }
    }
    if (!canAccessInternalBackup(event) || internalBackupShuttingDown) return { ok: false };
    if (internalBackupInProgress) return { ok: false, error: "Internal backup is already running" };

    internalBackupPaused = paused;
    if (paused) {
      clearTimeout(internalBackupTimer);
      internalBackupTimer = undefined;
      closeInternalBackupWatcher();
    } else {
      scheduleInternalBackup();
    }
    return getInternalBackupInfo();
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("backup:create-internal", async (event, password) => {
  if (!canAccessInternalBackup(event)) return { ok: false };
  const expected = process.env.DEVELOPER_PASSWORD || readPackagedEnvValue("DEVELOPER_PASSWORD");
  if (!expected || password !== expected) return { ok: false, error: "Invalid developer password" };
  return createInternalBackup();
});

async function createInternalBackup() {
  if (!activeDesktopDatabasePath) return { ok: false, error: "Ledger database is not active" };
  if (internalBackupInProgress) return { ok: false, error: "Internal backup is already running" };

  internalBackupInProgress = true;
  let temporaryFolder;
  try {
    const destination = internalBackupPath();
    const folder = path.dirname(destination);
    await fs.promises.mkdir(folder, { recursive: true });
    const realFolder = await fs.promises.realpath(folder);
    const realDestination = path.join(realFolder, path.basename(destination));
    const source = await fs.promises.realpath(activeDesktopDatabasePath);
    const samePath = process.platform === "win32"
      ? source.toLowerCase() === realDestination.toLowerCase()
      : source === realDestination;
    if (samePath) throw new Error("The backup path is the active database path");

    temporaryFolder = await fs.promises.mkdtemp(path.join(realFolder, ".snapshot-"));
    const temporaryDatabase = path.join(temporaryFolder, "local.db");
    await backupAndVerifyDatabase(source, temporaryDatabase, true);
    const stat = await fs.promises.stat(temporaryDatabase);
    await fs.promises.rename(temporaryDatabase, realDestination);
    automaticBackupError = null;
    return { ok: true, path: destination, lastSuccessfulAt: stat.mtime.toISOString(), size: stat.size,
      automaticEnabled: !internalBackupPaused, automaticError: null };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (temporaryFolder) {
      await fs.promises.rm(temporaryFolder, { recursive: true, force: true }).catch(console.error);
    }
    internalBackupInProgress = false;
  }
}

ipcMain.handle("backup:verify-directory", async (_event, backupDir) => {
  try {
    return verifyBackupDirectory(backupDir);
  } catch (error) {
    return {
      ok: false,
      verified: false,
      backupDir,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("storage:test-write", async (_event, targetPath) => {
  try {
    const fs = require("fs");
    const path = require("path");

    const normalizedTarget = path.resolve(targetPath).toLowerCase();

    const blockedPaths = [
      "c:\\windows",
      "c:\\program files",
      "c:\\program files (x86)",
    ];

    if (blockedPaths.some((blockedPath) => normalizedTarget.startsWith(blockedPath))) {
      return {
        ok: false,
        writable: false,
        path: targetPath,
        error: "This folder is protected and cannot be used as Data Root",
      };
    }

    const testFilePath = path.join(
      targetPath,
      `.write-test-${Date.now()}.tmp`
    );

    fs.writeFileSync(testFilePath, "Ledger Write Test", "utf8");

    const exists = fs.existsSync(testFilePath);

    if (!exists) {
      throw new Error("Write test failed");
    }

    fs.unlinkSync(testFilePath);

    return {
      ok: true,
      writable: true,
      path: targetPath,
    };
  } catch (error) {
    console.error("[DATA ROOT][WRITE TEST ERROR]", error);

    return {
      ok: false,
      writable: false,
      path: targetPath,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("storage:choose-data-root", async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: "Choose Data Root Folder",
      properties: ["openDirectory", "createDirectory"],
    });

    if (result.canceled || !result.filePaths?.[0]) {
      return {
        ok: false,
        canceled: true,
      };
    }

    return {
      ok: true,
      canceled: false,
      path: result.filePaths[0],
    };
  } catch (error) {
    console.error("[DATA ROOT][CHOOSE FOLDER ERROR]", error);

    return {
      ok: false,
      canceled: false,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("storage:save-data-root", async (_event, targetPath) => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  try {
    const fs = require("fs");
    const path = require("path");

    const configDir = path.join(targetPath, "config");
    const configPath = path.join(configDir, "storage-config.json");

    fs.mkdirSync(configDir, { recursive: true });

    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          dataRoot: targetPath,
          updatedAt: new Date().toISOString(),
          source: "developer-settings",
        },
        null,
        2
      ),
      "utf8"
    );

    return {
      ok: true,
      configPath,
      dataRoot: targetPath,
    };
  } catch (error) {
    console.error("[DATA ROOT][SAVE CONFIG ERROR]", error);

    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("storage:save-current-data-root", async (_event, expectedDataRoot) => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  try {
    const currentDataRoot = path.resolve(resolveDataRoot());
    const requestedDataRoot = expectedDataRoot ? path.resolve(String(expectedDataRoot)) : currentDataRoot;

    if (requestedDataRoot !== currentDataRoot) {
      return {
        ok: false,
        error: "Requested Data Root does not match the currently active Data Root",
        dataRoot: currentDataRoot,
      };
    }

    if (!fs.existsSync(currentDataRoot) || !fs.statSync(currentDataRoot).isDirectory()) {
      return {
        ok: false,
        error: "Current Data Root does not exist",
        dataRoot: currentDataRoot,
      };
    }

    const databasePath = path.join(currentDataRoot, "database", "local.db");
    if (!fs.existsSync(databasePath) || !fs.statSync(databasePath).isFile()) {
      return {
        ok: false,
        error: "local.db was not found under the current Data Root",
        dataRoot: currentDataRoot,
        databasePath,
      };
    }

    const normalizedCurrent = currentDataRoot.toLowerCase();
    const bestExternalDataRoot = detectBestDataDrive();
    if (
      normalizedCurrent.startsWith("c:\\") &&
      bestExternalDataRoot &&
      !path.resolve(bestExternalDataRoot).toLowerCase().startsWith("c:\\")
    ) {
      return {
        ok: false,
        error: "Refusing to save a C: Data Root while an external Data Root candidate is available",
        dataRoot: currentDataRoot,
        externalDataRoot: bestExternalDataRoot,
      };
    }

    const testFilePath = path.join(currentDataRoot, `.save-current-data-root-${Date.now()}.tmp`);
    try {
      fs.writeFileSync(testFilePath, "Ledger Data Root Save Test", "utf8");
    } finally {
      try {
        fs.rmSync(testFilePath, { force: true });
      } catch {
        // Ignore cleanup errors after the write permission result is known.
      }
    }

    const storageConfig = {
      dataRoot: currentDataRoot,
      updatedAt: new Date().toISOString(),
      source: "developer-save-current-data-root",
      version: 1,
    };
    const configText = `${JSON.stringify(storageConfig, null, 2)}\n`;
    const userDataConfigPath = path.join(app.getPath("userData"), "storage-config.json");
    const dataRootConfigPath = path.join(currentDataRoot, "config", "storage-config.json");

    fs.mkdirSync(path.dirname(userDataConfigPath), { recursive: true });
    fs.writeFileSync(userDataConfigPath, configText, "utf8");

    fs.mkdirSync(path.dirname(dataRootConfigPath), { recursive: true });
    fs.writeFileSync(dataRootConfigPath, configText, "utf8");

    return {
      ok: true,
      dataRoot: currentDataRoot,
      configPath: userDataConfigPath,
      mirrorConfigPath: dataRootConfigPath,
    };
  } catch (error) {
    console.error("[DATA ROOT][SAVE CURRENT CONFIG ERROR]", error);

    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("open-external-file", async (_event, relativePath) => {
  try {
    let filePath = relativePath;

    if (!path.isAbsolute(filePath)) {
      filePath = resolveExternalFilePath(relativePath);
    }

    if (!filePath) {
      return { success: false, error: "File not found" };
    }

    const errorMessage = await shell.openPath(filePath);

    if (errorMessage) {
      return { success: false, error: errorMessage };
    }

    return { success: true, filePath };
  } catch (error) {
    console.error("External file open error:", error);
    return { success: false, error: error.message };
  }
});

const selectedAttachmentPaths = new Set();

ipcMain.handle("attachments:select-file", async () => {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return { canceled: true, error: "Main window not found" };
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Supported Attachments", extensions: ["pdf", "jpg", "jpeg", "png", "doc", "docx", "xls", "xlsx"] }],
    });
    if (result.canceled || !result.filePaths?.length) return { canceled: true };
    const files = result.filePaths.map(filePath => getAttachmentFileMetadata(filePath));
    for (const file of files) selectedAttachmentPaths.add(path.resolve(file.filePath));
    return { canceled: false, ...files[0], files };
  } catch (error) {
    console.error("Attachment select error:", error);
    return { canceled: true, error: error.message };
  }
});

ipcMain.handle("attachments:open-selected-file", async (_event, filePath) => {
  try {
    if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return { ok: false, error: "Invalid file path" };
    const fullPath = path.resolve(filePath);
    if (!selectedAttachmentPaths.has(fullPath) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return { ok: false, error: "Selected attachment is unavailable" };
    }
    const error = await shell.openPath(fullPath);
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("attachment:save-file", async (_event, payload = {}) => {
  try {
    const sourcePath = String(payload.sourcePath || "");
    const declarationBaseNumber = safeDeclarationBaseNumber(payload.declarationBaseNumber);
    const storedName = safeStoredAttachmentName(payload.storedName);

    if (!sourcePath || !path.isAbsolute(sourcePath)) {
      return { ok: false, error: "sourcePath must be an absolute path" };
    }

    if (!declarationBaseNumber) {
      return { ok: false, error: "Invalid declarationBaseNumber" };
    }

    if (!storedName) {
      return { ok: false, error: "Invalid storedName" };
    }

    const sourceStats = fs.existsSync(sourcePath) ? fs.statSync(sourcePath) : null;
    if (!sourceStats?.isFile()) {
      return { ok: false, error: "Source file not found" };
    }

    const attachmentsRoot = getAttachmentsRoot();
    const targetDir = path.resolve(attachmentsRoot, "declarations", declarationBaseNumber);
    const targetPath = path.resolve(targetDir, storedName);

    if (!isPathInside(attachmentsRoot, targetPath)) {
      return { ok: false, error: "Invalid attachment path" };
    }

    // Keep lookup and copy synchronous: concurrent IPC calls cannot both save a duplicate.
    if (sourceStats.size <= 0 || sourceStats.size > 5 * 1024 * 1024) {
      return { ok: false, error: "Attachment must be nonempty and no larger than 5MB" };
    }
    const content = fs.readFileSync(sourcePath);
    if (!content.length || content.length > 5 * 1024 * 1024) {
      return { ok: false, error: "Attachment must be nonempty and no larger than 5MB" };
    }
    const fileHash = crypto.createHash("sha256").update(content).digest("hex");
    const Database = app.isPackaged
      ? require(path.join(process.resourcesPath, "api-server", "node_modules", "better-sqlite3"))
      : require("better-sqlite3");
    const attachmentDb = new Database(getResolvedDatabasePath(), { readonly: true, fileMustExist: true });
    try {
      const candidates = attachmentDb.prepare(`
        SELECT stored_name AS storedName FROM invoice_attachments
        WHERE declaration_base_number = ? AND deleted_at IS NULL
      `).all(declarationBaseNumber);
      for (const candidate of candidates) {
        const candidateName = safeStoredAttachmentName(candidate.storedName);
        if (!candidateName) continue;
        const existingPath = path.resolve(targetDir, candidateName);
        if (!isPathInside(attachmentsRoot, existingPath) || !fs.existsSync(existingPath)) continue;
        const stats = fs.lstatSync(existingPath);
        if (!stats.isFile() || stats.size !== content.length) continue;
        const existingHash = crypto.createHash("sha256").update(fs.readFileSync(existingPath)).digest("hex");
        if (existingHash === fileHash) {
          return { ok: true, duplicate: true, storedName: candidateName, fileHash,
            fullPath: existingPath,
            relativePath: getAttachmentRelativePath("declarations", declarationBaseNumber, candidateName) };
        }
      }
    } finally {
      attachmentDb.close();
    }
    fs.mkdirSync(targetDir, { recursive: true });
    // Also reuse an identical file left by an interrupted metadata request.
    for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
      if (!entry.isFile() || !safeStoredAttachmentName(entry.name)) continue;
      const existingPath = path.join(targetDir, entry.name);
      if (fs.statSync(existingPath).size !== content.length) continue;
      if (crypto.createHash("sha256").update(fs.readFileSync(existingPath)).digest("hex") === fileHash) {
        return { ok: true, storedName: entry.name, fileHash, fullPath: existingPath,
          relativePath: getAttachmentRelativePath("declarations", declarationBaseNumber, entry.name) };
      }
    }
    fs.writeFileSync(targetPath, content, { flag: "wx" });

    return {
      ok: true,
      relativePath: getAttachmentRelativePath("declarations", declarationBaseNumber, storedName),
      fullPath: targetPath,
      fileHash,
    };
  } catch (error) {
    console.error("Attachment save error:", error);
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("attachment:open-file", async (_event, input) => {
  const logContext = createAttachmentOpenLogContext(input);

  try {
    const payload = normalizeAttachmentOpenPayload(input);
    const dataRoot = path.resolve(resolveDataRoot());
    const attachmentsRoot = path.resolve(dataRoot, "attachments");
    const candidates = buildAttachmentOpenCandidates({
      dataRoot,
      attachmentsRoot,
      relativePath: payload.relativePath,
      storedName: payload.storedName,
      declarationBaseNumber: payload.declarationBaseNumber,
    });

    logContext.dataRoot = dataRoot;
    logContext.attachmentsRoot = attachmentsRoot;
    logContext.savedRelativePath = payload.relativePath;
    logContext.storedName = payload.storedName;
    logContext.declarationBaseNumber = payload.declarationBaseNumber;

    if (candidates.length === 0) {
      logContext.rejectedReason = "No safe attachment path candidate";
      logAttachmentOpen(logContext);
      return { ok: false, error: "Invalid attachment path" };
    }

    let outsideRootSeen = false;

    for (const candidate of candidates) {
      const targetPath = path.resolve(candidate.fullPath);
      logContext.resolvedFullPath = targetPath;
      logContext.exists = fs.existsSync(targetPath);

      if (!isPathInside(attachmentsRoot, targetPath)) {
        outsideRootSeen = true;
        logContext.rejectedReason = `${candidate.reason}: outside attachments root`;
        logAttachmentOpen(logContext);
        continue;
      }

      if (!logContext.exists || !fs.statSync(targetPath).isFile()) {
        logContext.rejectedReason = `${candidate.reason}: file not found`;
        logAttachmentOpen(logContext);
        continue;
      }

      logContext.rejectedReason = null;
      logAttachmentOpen(logContext);

      const errorMessage = await shell.openPath(targetPath);
      if (errorMessage) {
        return { ok: false, error: errorMessage };
      }

      return { ok: true, fullPath: targetPath };
    }

    if (!outsideRootSeen && payload.syncId) {
      const downloaded = await tryTrustedPeerAttachment(payload, dataRoot);
      if (downloaded) {
        const openError = await shell.openPath(downloaded);
        return openError ? { ok: false, error: openError } : { ok: true, fullPath: downloaded, fromPeer: true };
      }
    }
    return {
      ok: false,
      missing: !outsideRootSeen,
      error: outsideRootSeen ? "Attachment path is outside storage root" : "Attachment file not found locally or on linked devices",
    };
  } catch (error) {
    logContext.rejectedReason = error?.message || String(error);
    logAttachmentOpen(logContext);
    console.error("Attachment open error:", error);
    return { ok: false, error: error.message };
  }
});

async function matchesAttachmentRecoveryFile(file, payload, names) {
  const stat = await fs.promises.lstat(file).catch(() => null);
  if (!stat?.isFile() || (payload.fileSize !== null && stat.size !== payload.fileSize)) return false;
  if (!payload.fileHash) return names.includes(path.basename(file).toLowerCase());
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") === payload.fileHash;
}

ipcMain.handle("attachment:show-folder", async (event, declarationBaseNumber) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame) return { ok: false };

  const base = safeDeclarationBaseNumber(declarationBaseNumber);
  if (!base || base !== declarationBaseNumber) return { ok: false };
  try {
    const root = await fs.promises.realpath(getAttachmentsRoot());
    const folder = await fs.promises.realpath(path.join(root, "declarations", base));
    if (!isPathInside(root, folder) || !(await fs.promises.stat(folder)).isDirectory()) return { ok: false };
    const error = await shell.openPath(folder);
    return error ? { ok: false } : { ok: true };
  } catch {
    return { ok: false };
  }
});

async function chooseAttachmentRecoveryMatch(matches, ar) {
  const pageSize = 5;
  const pageCount = Math.ceil(matches.length / pageSize);
  let page = 0;
  while (matches.length) {
    const start = page * pageSize;
    const visible = matches.slice(start, start + pageSize);
    const options = visible.map((file, index) => ({ label: String(start + index + 1), file }));
    if (page > 0) options.push({ label: ar ? "السابق" : "Previous", page: page - 1 });
    if (page + 1 < pageCount) options.push({ label: ar ? "التالي" : "Next", page: page + 1 });
    options.push({ label: ar ? "اختيار ملف…" : "Choose file…" });
    const cancelId = options.length;
    const choice = await dialog.showMessageBox(mainWindow, {
      type: "question",
      message: ar ? "اختر المرفق المطابق" : "Choose the matching attachment",
      detail: visible.map((file, index) => `${start + index + 1}. ${file}`).join("\n"),
      buttons: [...options.map(option => option.label), ar ? "إلغاء" : "Cancel"],
      defaultId: cancelId,
      cancelId,
      noLink: true,
    });
    const option = options[choice.response];
    if (!option) return { canceled: true };
    if (option.page === undefined) return { file: option.file };
    page = option.page;
  }
  return {};
}

ipcMain.handle("attachment:recover-file", async (event, input) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame) return { ok: false };

  const payload = normalizeAttachmentOpenPayload(input);
  const extensions = ["pdf", "jpg", "jpeg", "png", "doc", "docx", "xls", "xlsx"];
  const supported = name => extensions.includes(path.extname(name).slice(1).toLowerCase());
  const names = [...new Set([payload.storedName, safeStoredAttachmentName(input?.fileName)]
    .filter(Boolean).map(name => name.toLowerCase()))];
  if (!payload.declarationBaseNumber || !payload.storedName ||
      /[:*?"<>|\x00-\x1f]/.test(payload.storedName) || !supported(payload.storedName)) {
    return { ok: false, error: "Invalid attachment metadata" };
  }

  const fsp = fs.promises;
  let temp;
  try {
    const root = path.resolve(resolveDataRoot(), "attachments");
    const dir = path.join(root, "declarations", payload.declarationBaseNumber);
    const destination = path.join(dir, payload.storedName);
    if (await fsp.lstat(destination).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    })) return { ok: false, error: "An attachment already exists in the Ledger folder" };

    const drives = process.platform === "win32" ? [..."CDEFGHIJKLMNOPQRSTUVWXYZ"] : [];
    const folders = [dir, ...drives.map(drive =>
      path.join(drive + ":\\", "ProgramLedgerData", "attachments", "declarations", payload.declarationBaseNumber)
    )];
    const scannedFolders = new Set();
    const matches = [];
    for (const folder of folders) {
      const normalizedFolder = process.platform === "win32" ? folder.toLowerCase() : folder;
      if (scannedFolders.has(normalizedFolder)) continue;
      scannedFolders.add(normalizedFolder);
      const entries = await fsp.readdir(folder, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !supported(entry.name) ||
            (!payload.fileHash && !names.includes(entry.name.toLowerCase()))) continue;
        const candidate = path.join(folder, entry.name);
        if (await matchesAttachmentRecoveryFile(candidate, payload, names).catch(() => false)) matches.push(candidate);
      }
    }

    const ar = input?.arabic === true;
    const choice = await chooseAttachmentRecoveryMatch(matches, ar);
    if (choice.canceled) return { ok: false, canceled: true };
    let selected = choice.file;
    if (!selected) {
      const choice = await dialog.showOpenDialog(mainWindow, {
        title: ar ? "حدد ملف المرفق" : "Locate attachment file",
        properties: ["openFile"],
        filters: [{ name: ar ? "مرفقات Ledger" : "Ledger attachments", extensions }],
      });
      if (choice.canceled || !choice.filePaths[0]) return { ok: false, canceled: true };
      selected = choice.filePaths[0];
    }
    if (!supported(selected) || !(await matchesAttachmentRecoveryFile(selected, payload, names))) {
      return { ok: false, error: ar ? "الملف المختار لا يطابق المرفق" : "The selected file does not match the attachment" };
    }

    await fsp.mkdir(dir, { recursive: true });
    const realRoot = await fsp.realpath(root);
    const realDir = await fsp.realpath(dir);
    if (!isPathInside(realRoot, realDir)) throw new Error("Invalid attachment folder");
    temp = path.join(realDir, `.ledger-recover-${crypto.randomUUID()}.tmp`);
    await fsp.copyFile(selected, temp, fs.constants.COPYFILE_EXCL);
    const tempStat = await fsp.stat(temp);
    const selectedStat = await fsp.lstat(selected);
    if (!selectedStat.isFile() || tempStat.size !== selectedStat.size ||
        (payload.fileHash && !(await matchesAttachmentRecoveryFile(temp, payload, names)))) {
      throw new Error("The attachment changed during recovery");
    }
    await fsp.link(temp, path.join(realDir, payload.storedName));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (temp) await fsp.rm(temp, { force: true }).catch(() => undefined);
  }
});

ipcMain.handle("update:select-installer", async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: "Choose Ledger Update Installer",
      properties: ["openFile"],
      filters: [
        {
          name: "Ledger Installer",
          extensions: ["exe"],
        },
      ],
    });

    if (result.canceled || !result.filePaths?.[0]) {
      return {
        ok: false,
        canceled: true,
      };
    }

    const installerPath = result.filePaths[0];
    const installerName = path.basename(installerPath);

    const versionMatch = installerName.match(
  /^Ledger Setup\s+(\d+\.\d+\.\d+)\.exe$/i
);

if (!versionMatch) {
  return {
    ok: false,
    canceled: false,
    error: "Please select a valid Ledger Setup installer.",
  };
}

const installerVersion = versionMatch[1];
const currentVersion = app.getVersion();

const compareVersions = (a, b) => {
  const aParts = a.split(".").map(Number);
  const bParts = b.split(".").map(Number);

  for (let i = 0; i < 3; i += 1) {
    if (aParts[i] !== bParts[i]) {
      return aParts[i] - bParts[i];
    }
  }

  return 0;
};

if (compareVersions(installerVersion, currentVersion) <= 0) {
  return {
    ok: false,
    canceled: false,
    error: `Selected installer version ${installerVersion} is not newer than the current version ${currentVersion}.`,
  };
}

    return {
      ok: true,
      canceled: false,
      path: installerPath,
      installerName,
      installerVersion,
      currentVersion,
    };
  } catch (error) {
    console.error("[UPDATE][SELECT INSTALLER ERROR]", error);

    return {
      ok: false,
      canceled: false,
      error: error?.message || String(error),
      installerVersion: null,
      currentVersion: null,
    };
  }
});

ipcMain.handle("update:run-installer", async (_event, installerPath) => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  try {
    if (typeof installerPath !== "string" || !installerPath.trim()) {
      return {
        ok: false,
        error: "Installer path is required.",
      };
    }

    if (!fs.existsSync(installerPath)) {
      return {
        ok: false,
        error: "Installer file was not found.",
      };
    }

    const installerName = path.basename(installerPath);

    const versionMatch = installerName.match(
      /^Ledger Setup\s+(\d+\.\d+\.\d+)\.exe$/i
    );

    if (!versionMatch) {
      return {
        ok: false,
        canceled: false,
        error: "Please select a valid Ledger Setup installer.",
      };
    }

    const installerVersion = versionMatch[1];
    const currentVersion = app.getVersion();

    const compareVersions = (a, b) => {
      const aParts = a.split(".").map(Number);
      const bParts = b.split(".").map(Number);

      for (let i = 0; i < 3; i += 1) {
        if (aParts[i] !== bParts[i]) {
          return aParts[i] - bParts[i];
        }
      }

      return 0;
    };

    if (compareVersions(installerVersion, currentVersion) <= 0) {
      return {
        ok: false,
        canceled: false,
        error: `Selected installer version ${installerVersion} is not newer than the current version ${currentVersion}.`,
      };
    }

    const internalUpdateToken = createInternalUpdateHandoff();

    const child = spawn(
      installerPath,
      [`/LEDGER_INTERNAL_UPDATE=${internalUpdateToken}`],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      }
    );

    child.unref();

    setImmediate(() => {
      app.quit();
    });

    return {
      ok: true,
      installerName,
      installerVersion,
      currentVersion,
      internalUpdate: true,
    };
  } catch (error) {
    console.error("[UPDATE][RUN INSTALLER ERROR]", error);

    return {
      ok: false,
      error: error?.message || String(error),
      installerVersion: null,
      currentVersion: null,
    };
  }
});

ipcMain.handle("update:quit-for-installer", async () => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  try {
    setImmediate(() => {
      app.quit();
    });

    return {
      ok: true,
    };
  } catch (error) {
    console.error("[UPDATE][QUIT ERROR]", error);

    return {
      ok: false,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle("app:get-zoom", (event) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return 1;
  return appZoomFactor;
});

ipcMain.on("app:zoom-wheel", (event, direction) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (event.sender !== mainWindow.webContents) return;

  adjustAppZoom(direction);
});

ipcMain.on("print-preview:command", (event, command) => {
  if (!printPreviewWebContentsIds.has(event.sender.id)) return;
  const printWindow = BrowserWindow.fromWebContents(event.sender);
  if (!printWindow || printWindow.isDestroyed()) return;
  switch (command) {
    case "ready":
      printWindow.usesPrintPreviewToolbar = true;
      printWindow.webContents.setZoomFactor(1);
      setPreviewDocumentZoom(printWindow, 1);
      printWindow.setMenu(null);
      break;
    case "save":
      void savePrintPreviewWindowAsPdf(printWindow);
      break;
    case "zoom-in":
      adjustPrintPreviewWindowZoom(printWindow, "in");
      break;
    case "zoom-out":
      adjustPrintPreviewWindowZoom(printWindow, "out");
      break;
    case "reset-zoom":
      resetPrintPreviewWindowZoom(printWindow);
      break;
    case "undo":
    case "redo":
    case "cut":
    case "copy":
    case "paste":
    case "selectAll":
      event.sender[command]();
      break;
    case "fullscreen":
      printWindow.setFullScreen(!printWindow.isFullScreen());
      break;
    case "close":
      closePrintPreviewWindow(printWindow);
      break;
  }
});

ipcMain.on("print-preview:zoom-wheel", (event, direction) => {
  if (!printPreviewWebContentsIds.has(event.sender.id)) return;

  adjustPrintPreviewZoom(event.sender, direction);
});

ipcMain.handle("diagnostics-report:print", async (event) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false;
  const reportWindow = Array.from(printPreviewWindows).find(win => !win.isDestroyed() && win.diagnosticsPreparing);
  if (!reportWindow) return false;
  clearTimeout(reportWindow.diagnosticsPrepareTimer);
  try {
    await reportWindow.webContents.executeJavaScript(`(async () => {
      if (document.fonts) await document.fonts.ready;
      await Promise.all(Array.from(document.images).map(img => img.complete ? Promise.resolve() : new Promise(resolve => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      })));
    })()`, true);
    if (reportWindow.isDestroyed()) return false;
    reportWindow.diagnosticsPreparing = false;
    const state = getPrintPreviewJob(reportWindow);
    // Keep the window protected until print() has taken over the pending job.
    state.pending = Math.max(0, state.pending - 1);
    printPrintPreviewWindow(reportWindow);
    return true;
  } catch (error) {
    reportWindow.diagnosticsPreparing = false;
    finishPrintPreviewJob(reportWindow);
    console.error("Diagnostics report print failed:", error);
    return false;
  }
});

ipcMain.handle("print-preview:print", (event) => {
  if (!printPreviewWebContentsIds.has(event.sender.id)) return false;
  const printWindow = BrowserWindow.fromWebContents(event.sender);
  if (!printWindow || printWindow.isDestroyed()) return false;
  printPrintPreviewWindow(printWindow);
  return true;
});

function resolveFrontendIndexPath() {
  const candidates = [
    path.join(process.resourcesPath, "app.asar", "customs-accounting", "dist", "public", "index.html"),
    path.join(process.resourcesPath, "customs-accounting", "dist", "public", "index.html"),
    path.join(__dirname, "customs-accounting", "dist", "public", "index.html"),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

function normalizePrintPreviewHash(url) {
  if (typeof url !== "string" || !url.startsWith("#/")) {
    throw new Error("Invalid print preview URL");
  }

  return url;
}

async function readMainWindowAuthToken() {
  if (!mainWindow || mainWindow.isDestroyed()) return "";

  try {
    const token = await mainWindow.webContents.executeJavaScript(
      'sessionStorage.getItem("auth_token") || ""',
      true
    );

    return typeof token === "string" ? token : "";
  } catch (error) {
    console.warn("[PRINT PREVIEW WINDOW] Failed to read auth token:", error);
    return "";
  }
}

async function ensurePrintWindowRouteAndAuth(printWindow, targetHash, authToken) {
  const result = await printWindow.webContents.executeJavaScript(
    `(() => {
      const targetHash = ${JSON.stringify(targetHash)};
      const authToken = ${JSON.stringify(authToken || "")};
      const hadTokenBefore = Boolean(sessionStorage.getItem("auth_token"));

      if (authToken && !hadTokenBefore) {
        sessionStorage.setItem("auth_token", authToken);
      }

      if (window.location.hash !== targetHash) {
        window.location.hash = targetHash;
      }

      return {
        hash: window.location.hash,
        hasToken: Boolean(sessionStorage.getItem("auth_token")),
        needsReload: Boolean(authToken) && !hadTokenBefore,
      };
    })()`,
    true
  );

  return result || { hash: "", hasToken: false, needsReload: false };
}

ipcMain.handle("print-preview:open-external-window", async (_event, url) => {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new Error("Main window not found");
    }

    const targetHash = normalizePrintPreviewHash(url);
    const authToken = await readMainWindowAuthToken();
    const printWindowArguments = [
      "--customs-external-print-window",
      ...(authToken
        ? [`--customs-print-auth-token-base64=${Buffer.from(authToken, "utf8").toString("base64")}`]
        : []),
    ];

    const printWindow = new BrowserWindow({
      width: 1100,
      height: 900,
      title: "Print Preview",
      modal: false,
      show: false,
      backgroundColor: "#ffffff",
      autoHideMenuBar: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        session: mainWindow.webContents.session,
        preload: path.join(
          app.isPackaged ? process.resourcesPath : __dirname,
          "preload.js"
        ),
        additionalArguments: printWindowArguments,
      },
    });

    printWindow.webContents.on("console-message", (_event, level, message, line, sourceId) => {
      console.error("[PRINT PREVIEW][CONSOLE]", {
        level,
        message,
        line,
        sourceId,
      });
    });

    printWindow.webContents.on("render-process-gone", (_event, details) => {
      console.error("[PRINT PREVIEW][RENDER GONE]", details);
    });

    printWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      console.error("[PRINT PREVIEW] did-fail-load:", {
        errorCode,
        errorDescription,
        validatedURL,
      });
    });


    const printWindowWebContentsId = printWindow.webContents.id;

    console.log("[PRINT PREVIEW] Window created:", printWindowWebContentsId);

    printWindow.on("minimize", () => printWindow.webContents.send("ledger-health:window-minimized"));
    printPreviewWindows.add(printWindow);
    printPreviewWebContentsIds.add(printWindowWebContentsId);
    keepPrintPreviewOpenUntilFinished(printWindow);
    printWindow.webContents.setZoomFactor(1);
    printWindow.on("closed", () => {
      printPreviewWindows.delete(printWindow);
      printPreviewWebContentsIds.delete(printWindowWebContentsId);
      if (mainCloseAfterPrinting && printPreviewWindows.size === 0 && mainWindow && !mainWindow.isDestroyed()) {
        mainCloseAfterPrinting = false;
        mainWindow.close();
      }
    });
    setupPrintPreviewWindowMenu(printWindow);

    const indexPath = resolveFrontendIndexPath();
    //const loadPrintRoute = () => printWindow.loadFile(indexPath, { hash: targetHash.slice(1) });
    const loadPrintRoute = () => {
      console.log("[PRINT PREVIEW] Loading:", {
        indexPath,
        targetHash,
      });
      return printWindow.loadFile(indexPath, { hash: targetHash.slice(1) });
    };


    await loadPrintRoute();

    const firstState = await ensurePrintWindowRouteAndAuth(printWindow, targetHash, authToken);
    if (firstState.needsReload) {
      await loadPrintRoute();
      await ensurePrintWindowRouteAndAuth(printWindow, targetHash, authToken);
    }

    if (!printWindow.isDestroyed()) {
      printWindow.show();
      printWindow.focus();
      schedulePrintPreviewIdleClose(printWindow);
    }

    return { success: true };
  } catch (error) {
    console.error("[PRINT PREVIEW WINDOW] Failed to open:", error);
    if (!_event.sender.isDestroyed()) _event.sender.send("ledger-health:print-failed");
    return {
      success: false,
      error: error?.message || "Failed to open print preview window",
    };
  }
});

function* reportFilePaths(filePath) {
  const { dir, name, ext } = path.parse(filePath);
  yield filePath;
  for (let index = 1; ; index++) {
    yield path.join(dir, `${name} (${index})${ext}`);
  }
}

async function saveSummaryReport(window, fileName, extension, getContents) {
  const requestedPath = path.join(app.getPath("documents"), `${safeFileName(fileName)}.${extension}`);
  let defaultPath = requestedPath;
  for (const candidate of reportFilePaths(requestedPath)) {
    if (fs.existsSync(candidate)) continue;
    defaultPath = candidate;
    break;
  }
  const { canceled, filePath } = await dialog.showSaveDialog(window, {
    title: extension === "pdf" ? "حفظ ملف PDF" : "حفظ ملف Excel",
    defaultPath,
    filters: [{ name: extension === "pdf" ? "PDF Files" : "Excel Files", extensions: [extension] }],
  });
  if (canceled || !filePath || window.isDestroyed()) return { success: false, canceled: true };

  const contents = await getContents();
  if (!contents) return { success: false, canceled: true };
  const outputPath = path.extname(filePath).toLowerCase() === `.${extension}` ? filePath : `${filePath}.${extension}`;
  for (const candidate of reportFilePaths(outputPath)) {
    let handle;
    try {
      handle = await fs.promises.open(candidate, "wx");
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    try {
      try {
        await handle.writeFile(contents);
      } finally {
        await handle.close();
      }
    } catch (error) {
      await fs.promises.unlink(candidate).catch(() => {});
      throw error;
    }
    return { success: true, filePath: candidate };
  }
}

ipcMain.handle("save-summary-excel", async (event, fileName, bytes) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame || !(bytes instanceof Uint8Array)) {
    return { success: false, canceled: true };
  }
  try {
    return await saveSummaryReport(mainWindow, fileName, "xlsx", () => bytes);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("save-current-page-pdf", async (event, fileName, options) => {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new Error("Main window not found");
    }

    if (event.sender !== mainWindow.webContents) return { success: false, canceled: true };

    if (isInvoiceOutputPage(mainWindow) && !(await allowInvoiceOutput(mainWindow))) {
      return { success: false, canceled: true };
    }

    const window = mainWindow;
    return await saveSummaryReport(window, fileName, "pdf", async () => {
      if (isInvoiceOutputPage(window) && !(await allowInvoiceOutput(window))) return null;

      return window.webContents.printToPDF({
        pageSize: "A4",
        printBackground: true,
        marginsType: 1,
        landscape: false,
        preferCSSPageSize: options?.preferCSSPageSize === true,
      });
    });
  } catch (error) {
    console.error("PDF save error:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("check-for-updates", async () => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  if (!app.isPackaged) {
    const payload = { message: "Updates are only available in the packaged app." };
    sendUpdateStatus("update-error", payload);
    return { success: false, ...payload };
  }

  updateDownloaded = false;
  const result = await autoUpdater.checkForUpdates();
  return { success: true, updateInfo: result?.updateInfo || updateInfo || null };
});

ipcMain.handle("download-update", async () => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  if (!app.isPackaged) {
    const payload = { message: "Updates are only available in the packaged app." };
    sendUpdateStatus("update-error", payload);
    return { success: false, ...payload };
  }

  const files = await autoUpdater.downloadUpdate();
  return { success: true, files };
});

ipcMain.handle("install-update", async () => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  if (!updateDownloaded) {
    return { success: false, message: "No downloaded update is ready to install." };
  }

  autoUpdater.quitAndInstall(false, true);
  return { success: true };
});


function generateLicenseDeviceId() {
  const hostname = os.hostname();
  const platform = os.platform();
  const arch = os.arch();
  const cpuInfo = os.cpus()?.[0]?.model || "unknown-cpu";

  const raw = [hostname, platform, arch, cpuInfo].join("|");

  return crypto
    .createHash("sha256")
    .update(raw)
    .digest("hex")
    .slice(0, 32)
    .toUpperCase();
}

function calculateLicenseSignature(license) {
  const payload = [
    license?.customerName,
    license?.deviceId,
    license?.expiryDate,
    license?.productSerial,
    LICENSE_SECRET,
  ]
    .map((value) => String(value ?? ""))
    .join("|");

  return crypto.createHash("sha256").update(payload).digest("hex");
}

function timingSafeStringEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;

  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");

  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function signLicense(license) {
  const signedLicense = {
    ...license,
  };

  signedLicense.signature = calculateLicenseSignature(signedLicense);
  return signedLicense;
}

function validateLicenseSignature(license) {
  if (!license || typeof license !== "object") return false;
  if (typeof license.signature !== "string" || !license.signature.trim()) return false;

  return timingSafeStringEqual(license.signature, calculateLicenseSignature(license));
}

ipcMain.handle("license:get-device-id", () => {
  return generateLicenseDeviceId();
});

function licensePreferencesPath() {
  return path.join(app.getPath("userData"), "license-storage.json");
}

function readLicensePreferences() {
  let raw;
  try {
    raw = fs.readFileSync(licensePreferencesPath(), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { folder: null, externalPolicy: "keep", reactivationRequired: false };
  }
  const settings = JSON.parse(raw);
  if (!settings || (settings.folder !== null && (typeof settings.folder !== "string" || !path.isAbsolute(settings.folder))) ||
      !["keep", "reactivate"].includes(settings.externalPolicy) ||
      typeof settings.reactivationRequired !== "boolean") {
    throw new Error("Invalid Ledger license storage settings");
  }
  return settings;
}

function writeLicensePreferences(settings) {
  const target = licensePreferencesPath();
  const temp = target + "." + crypto.randomUUID() + ".tmp";
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function resolveLicensePath(settings) {
  return path.join(settings.folder ?? path.join(resolveDataRoot(), "license"), "license.json");
}

function isLicenseSettingsWindow(event) {
  return mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame;
}

ipcMain.handle("license-storage:get", event => {
  if (!isLicenseSettingsWindow(event)) return { ok: false };
  try {
    const settings = readLicensePreferences();
    return { ok: true, folder: settings.folder, externalPolicy: settings.externalPolicy, path: resolveLicensePath(settings) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("license-storage:choose-folder", async event => {
  if (!isLicenseSettingsWindow(event)) return null;
  const result = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory"] });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

ipcMain.handle("license-storage:save", (event, input) => {
  if (isRestoreTest) return { ok: false, success: false, error: "Unavailable in a restore test" };
  if (!isLicenseSettingsWindow(event)) return { ok: false };
  const expected = process.env.DEVELOPER_PASSWORD || readPackagedEnvValue("DEVELOPER_PASSWORD");
  if (!expected || input?.password !== expected) return { ok: false, error: "Invalid developer password" };
  if (!["keep", "reactivate"].includes(input.externalPolicy) ||
      (input.folder !== null && (typeof input.folder !== "string" || !path.isAbsolute(input.folder)))) {
    return { ok: false, error: "Invalid license storage settings" };
  }

  try {
    const current = readLicensePreferences();
    const next = { ...current, folder: input.folder, externalPolicy: input.externalPolicy };
    const source = resolveLicensePath(current);
    const target = resolveLicensePath(next);
    const equivalent = process.platform === "win32"
      ? source.toLowerCase() === target.toLowerCase()
      : source === target;
    if (!equivalent) {
      if (!getLicenseStatus(true).valid) throw new Error("Activate the current license before moving it");
      const content = fs.readFileSync(source);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== "EEXIST" || !fs.readFileSync(target).equals(content)) throw error;
      }
    }
    writeLicensePreferences(next);
    return { ok: true, folder: next.folder, externalPolicy: next.externalPolicy, path: target };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

function getLicenseStatus(ignoreReactivation = false) {
  try {
    const settings = readLicensePreferences();
    const licensePath = resolveLicensePath(settings);
    if (!ignoreReactivation && settings.reactivationRequired) {
      return { valid: false, reason: "LICENSE_REACTIVATION_REQUIRED", licensePath };
    }

    if (!fs.existsSync(licensePath)) {
      return { valid: false, reason: "LICENSE_FILE_NOT_FOUND", licensePath };
    }

    const license = JSON.parse(fs.readFileSync(licensePath, "utf-8"));
    const currentDeviceId = generateLicenseDeviceId();

    if (!validateLicenseSignature(license)) {
      return {
        valid: false,
        reason: "LICENSE_SIGNATURE_INVALID",
        message: INVALID_LICENSE_SIGNATURE_MESSAGE,
        currentDeviceId,
      };
    }

    if (license.deviceId !== currentDeviceId) {
      return { valid: false, reason: "DEVICE_ID_MISMATCH", currentDeviceId };
    }

    const expiry = new Date(`${license.expiryDate}T23:59:59`);
    if (Number.isNaN(expiry.getTime())) {
      return { valid: false, reason: "INVALID_EXPIRY_DATE", currentDeviceId };
    }

    if (new Date() > expiry) {
      return { valid: false, reason: "LICENSE_EXPIRED", expiryDate: license.expiryDate, currentDeviceId };
    }

    return {
      valid: true,
      reason: "LICENSE_VALID",
      customerName: license.customerName,
      licenseType: license.licenseType,
      expiryDate: license.expiryDate,
      currentDeviceId,
    };
  } catch (error) {
    return { valid: false, reason: "LICENSE_CHECK_FAILED", message: String(error) };
  }
}

ipcMain.handle("license:get-status", () => {
  return getLicenseStatus();
});

ipcMain.handle("license:create-signed", async (_event, license) => {
  try {
    return { success: true, license: signLicense(license || {}) };
  } catch (error) {
    return { success: false, message: String(error) };
  }
});

ipcMain.handle("license:save-current", async (_event, license) => {
  try {
    if (!validateLicenseSignature(license)) {
      return {
        success: false,
        message: INVALID_LICENSE_SIGNATURE_MESSAGE,
      };
    }

    const settings = readLicensePreferences();
    const licensePath = resolveLicensePath(settings);
    const licenseDir = path.dirname(licensePath);
    if (settings.reactivationRequired && (license.deviceId !== generateLicenseDeviceId() ||
        !(new Date(`${license.expiryDate}T23:59:59`) >= new Date()))) {
      return { success: false, message: "A valid license for this device is required" };
    }

    fs.mkdirSync(licenseDir, { recursive: true });
    fs.writeFileSync(licensePath, JSON.stringify(license, null, 2), "utf-8");

    if (settings.reactivationRequired) {
      writeLicensePreferences({ ...settings, reactivationRequired: false });
    }
    return { success: true, licensePath };
  } catch (error) {
    return { success: false, message: String(error) };
  }
}
);

app.whenReady().then(async () => {
  let configuredDatabasePath;
  try {
    configuredDatabasePath = await getConfiguredStartupDatabase();
    if (configuredDatabasePath === undefined) {
      app.quit();
      return;
    }
    if (isRestoreTest) {
      const expectedDatabase = path.join(path.dirname(restoreTestProfile), "data", "database", "local.db");
      if (configuredDatabasePath !== expectedDatabase) {
        throw new Error("The restore test database is unavailable");
      }
    }
  } catch (error) {
    console.error("[LEDGER][STARTUP STORAGE]", error);
    dialog.showMessageBoxSync({
      type: "error",
      title: "Ledger",
      message: "تعذر فتح بيانات Ledger / Ledger could not open its data",
      detail: `${error.message}\n\nتحقق من البارتشن ومسار قاعدة البيانات، ثم افتح Ledger مرة أخرى.\nCheck the drive and database path, then reopen Ledger.`,
      buttons: ["إغلاق / Close"],
      noLink: true,
    });
    app.quit();
    return;
  }

  if (!isRestoreTest && consumeUpdateInstallMarker() === "external") {
    try {
      const settings = readLicensePreferences();
      if (settings.externalPolicy === "reactivate" && !settings.reactivationRequired) {
        writeLicensePreferences({ ...settings, reactivationRequired: true });
      }
    } catch (error) {
      dialog.showErrorBox("Ledger", error.message);
      app.quit();
      return;
    }
  }

  createWindow(configuredDatabasePath);
  setupApplicationMenu();
});

app.on("before-quit", (event) => {
  if (Array.from(printPreviewWindows).some((win) =>
    !win.isDestroyed() && (printPreviewJobs.get(win)?.pending ?? 0) > 0)) {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    return;
  }
  stopAutomaticInternalBackup();
  ledgerBackendSupervisor?.stop();
  app.isQuittingForPrint = true;
  closeAllPrintPreviewWindows();
});

app.on("window-all-closed", () => {
  ledgerBackendSupervisor?.stop();
  if (backendProcess && !backendProcess.killed) {
    backendProcess.kill();
  }

  if (pendingRestoreTest) {
    app.relaunch({ args: [`--ledger-restore-test=${pendingRestoreTest}`] });
    pendingRestoreTest = undefined;
  }
  app.quit();
});
