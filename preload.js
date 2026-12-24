const { contextBridge, ipcRenderer } = require("electron");

const PRINT_AUTH_TOKEN_ARG = "--customs-print-auth-token-base64=";
const EXTERNAL_PRINT_WINDOW_ARG = "--customs-external-print-window";
const isExternalPrintWindow = process.argv.includes(EXTERNAL_PRINT_WINDOW_ARG);
const printAuthTokenArg = process.argv.find((arg) =>
  arg.startsWith(PRINT_AUTH_TOKEN_ARG)
);

if (isExternalPrintWindow) {
  window.name = "external-print-window";
}

if (printAuthTokenArg) {
  try {
    const encodedToken = printAuthTokenArg.slice(PRINT_AUTH_TOKEN_ARG.length);
    const token = Buffer.from(encodedToken, "base64").toString("utf8");

    if (token) {
      sessionStorage.setItem("auth_token", token);
    }
  } catch {
    // Ignore invalid print-preview auth bootstrap data.
  }
}

window.addEventListener(
  "wheel",
  (event) => {
    if (!event.ctrlKey || event.deltaY === 0) return;
    if (event.target instanceof Element && event.target.closest("[data-resizable-print-logo], [data-resizable-print-stamp]")) return;

    event.preventDefault();
    ipcRenderer.send(
      isExternalPrintWindow ? "print-preview:zoom-wheel" : "app:zoom-wheel",
      event.deltaY < 0 ? "in" : "out"
    );
  },
  { passive: false }
);

contextBridge.exposeInMainWorld("electronAPI", {
  getLedgerHealthBackupStatus: () => ipcRenderer.invoke("ledger-health:backup-status"),
  checkLedgerHealth: () => ipcRenderer.invoke("ledger-health:check"),
  copyLedgerHealthReport: (report) => ipcRenderer.invoke("ledger-health:copy-report", report),
  saveLedgerHealthReport: (report) => ipcRenderer.invoke("ledger-health:save-report", report),
  onLedgerWindowMinimized: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("ledger-health:window-minimized", listener);
    return () => ipcRenderer.removeListener("ledger-health:window-minimized", listener);
  },
  onLedgerPrintFailure: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("ledger-health:print-failed", listener);
    return () => ipcRenderer.removeListener("ledger-health:print-failed", listener);
  },
  getAppVersion: () => ipcRenderer.invoke("app:get-version"),
  getAppZoom: () => ipcRenderer.invoke("app:get-zoom"),
  adjustAppZoom: (direction) => ipcRenderer.send("app:zoom-wheel", direction),
  onAppZoomChanged: (callback) => {
    const listener = (_event, factor) => callback(factor);
    ipcRenderer.on("app:zoom-changed", listener);
    return () => ipcRenderer.removeListener("app:zoom-changed", listener);
  },
  openLedgerInBrowser: () => ipcRenderer.invoke("app:open-browser"),

  getDeviceIdentity: () =>
    ipcRenderer.invoke("device:get-identity"),

  mutualDevicePairing: (action, payload, fingerprint, name) => ipcRenderer.invoke("device:mutual-pairing", action, payload, fingerprint, name),
  exportDevicePairingFile: (transfer) => ipcRenderer.invoke("device:pairing-export-file", transfer),
  importDevicePairingFile: () => ipcRenderer.invoke("device:pairing-import-file"),
  createDevicePairingRequest: () =>
    ipcRenderer.invoke("device:pairing-create-request"),

  receiveDevicePairingRequest: (request) =>
    ipcRenderer.invoke("device:pairing-receive-request", request),

  signDevicePairingResponse: (response) =>
    ipcRenderer.invoke("device:pairing-sign-response", response),

  completeDevicePairing: (response, proof, fingerprint, name) =>
    ipcRenderer.invoke(
      "device:pairing-complete",
      response,
      proof,
      fingerprint,
      name
    ),

  listTrustedLedgerDevices: () =>
    ipcRenderer.invoke("device:trusted-list"),
  listPeerEndpoints: (channel = "lan") => ipcRenderer.invoke("device:peer-endpoints", channel),
  setPeerEndpoint: (deviceId, address, channel = "lan") => ipcRenderer.invoke("device:peer-set-endpoint", deviceId, address, channel),
  testPeerEndpoint: (deviceId, address, channel = "lan") => ipcRenderer.invoke("device:peer-test-endpoint", deviceId, address, channel),
  developerLock: () => ipcRenderer.invoke("developer:lock"),
  developerUnlock: (password) =>
    ipcRenderer.invoke("developer:unlock", password),

  getLicenseDeviceId: () =>
    ipcRenderer.invoke("license:get-device-id"),

  getLicenseStorage: () => ipcRenderer.invoke("license-storage:get"),
  chooseLicenseFolder: () => ipcRenderer.invoke("license-storage:choose-folder"),
  saveLicenseStorage: (settings) => ipcRenderer.invoke("license-storage:save", settings),

  getLicenseStatus: () =>
    ipcRenderer.invoke("license:get-status"),

  saveCurrentLicense: (license) =>
    ipcRenderer.invoke("license:save-current", license),

  createSignedLicense: (license) =>
    ipcRenderer.invoke("license:create-signed", license),
  analyzeDataRootMigration: () => ipcRenderer.invoke("data-root:analyze-migration"),
  analyzeBackupReadiness: () => ipcRenderer.invoke("backup:analyze-readiness"),
  createBackupManifest: () => ipcRenderer.invoke("backup:create-manifest"),
  openInternalBackupRestoreTest: (password) => ipcRenderer.invoke("backup:open-restore-test", password),
  verifyInternalBackup: () => ipcRenderer.invoke("backup:verify-internal"),
  setInternalBackupPaused: (paused, token) => ipcRenderer.invoke("backup:set-internal-paused", paused, token),
  showActiveDatabaseFile: () => ipcRenderer.invoke("storage:show-active-database"),
  openInternalBackupFolder: () => ipcRenderer.invoke("backup:open-internal-folder"),
  getInternalBackupStatus: () => ipcRenderer.invoke("backup:internal-status"),
  createInternalBackup: (password) => ipcRenderer.invoke("backup:create-internal", password),
  createBackupDirectory: () => ipcRenderer.invoke("backup:create-directory"),
  verifyBackupDirectory: (backupDir) =>
    ipcRenderer.invoke("backup:verify-directory", backupDir),
  openExternalFile: (relativePath) =>
  ipcRenderer.invoke("open-external-file", relativePath),

  openDataFolder: () => {
    return ipcRenderer.invoke("storage:open-data-folder");
  },

  testDataRootWrite: (targetPath) => {
    return ipcRenderer.invoke("storage:test-write", targetPath);
  },
  chooseDataRootFolder: () => {
    return ipcRenderer.invoke("storage:choose-data-root");
  },
  saveDataRootConfig: (targetPath) => {
    return ipcRenderer.invoke("storage:save-data-root", targetPath);
  },
  saveCurrentDataRootConfig: (expectedDataRoot) => {
    return ipcRenderer.invoke("storage:save-current-data-root", expectedDataRoot);
  },

  selectAttachmentFile: () => ipcRenderer.invoke("attachments:select-file"),
  openSelectedAttachmentFile: (filePath) => ipcRenderer.invoke("attachments:open-selected-file", filePath),
  saveAttachmentFile: ({ sourcePath, declarationBaseNumber, storedName }) =>
    ipcRenderer.invoke("attachment:save-file", {
      sourcePath,
      declarationBaseNumber,
      storedName,
    }),
  showAttachmentFolder: (base) => ipcRenderer.invoke("attachment:show-folder", base),
  recoverAttachmentFile: (payload) => ipcRenderer.invoke("attachment:recover-file", payload),
  openAttachmentFile: (payload) =>
    ipcRenderer.invoke("attachment:open-file", payload),
  saveSummaryExcel: (fileName, bytes) => ipcRenderer.invoke("save-summary-excel", fileName, bytes),
  saveCurrentPagePDF: (fileName, options) =>
    ipcRenderer.invoke("save-current-page-pdf", fileName, options),
  openExternalPrintWindow: (url) =>
    ipcRenderer.invoke("print-preview:open-external-window", url),
  printDiagnosticsReport: () => ipcRenderer.invoke("diagnostics-report:print"),
  runPrintPreviewCommand: (command) => {
    if (isExternalPrintWindow) ipcRenderer.send("print-preview:command", command);
  },
  printExternalPreview: () =>
    isExternalPrintWindow ? ipcRenderer.invoke("print-preview:print") : Promise.resolve(false),
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  downloadUpdate: () => ipcRenderer.invoke("download-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  selectUpdateInstaller: () => ipcRenderer.invoke("update:select-installer"),
  runUpdateInstaller: (installerPath) =>
    ipcRenderer.invoke("update:run-installer", installerPath),
  quitForUpdateInstaller: () =>
    ipcRenderer.invoke("update:quit-for-installer"),
  onUpdateStatus: (callback) => {
    const channels = [
      "update-checking",
      "update-available",
      "update-not-available",
      "update-download-progress",
      "update-downloaded",
      "update-error",
    ];

    const listeners = channels.map((channel) => {
      const listener = (_event, payload) => callback({ channel, payload });
      ipcRenderer.on(channel, listener);
      return { channel, listener };
    });

    return () => {
      listeners.forEach(({ channel, listener }) => {
        ipcRenderer.removeListener(channel, listener);
      });
    };
  },
});
