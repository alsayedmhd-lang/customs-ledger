export {};

declare global {
  interface Window {
    electronAPI?: {
      saveSummaryExcel?: (fileName: string, bytes: Uint8Array) => Promise<{ success: boolean; canceled?: boolean; error?: string; filePath?: string }>;
      saveCurrentPagePDF?: (fileName: string, options?: { preferCSSPageSize?: boolean }) => Promise<{ success: boolean; canceled?: boolean; error?: string; filePath?: string }>;
      getAppVersion?: () => Promise<string>;
      getAppZoom?: () => Promise<number>;
      adjustAppZoom?: (direction: "in" | "out") => void;
      onAppZoomChanged?: (callback: (factor: number) => void) => () => void;
      openLedgerInBrowser?: () => Promise<boolean>;
      copyLedgerHealthReport?: (report: string) => Promise<boolean>;
      saveLedgerHealthReport?: (report: string) => Promise<"opened" | "saved" | "canceled" | "failed">;
      onLedgerWindowMinimized?: (callback: () => void) => () => void;
      onLedgerPrintFailure?: (callback: () => void) => () => void;
      getLedgerHealthBackupStatus?: () => Promise<{
        lastSuccessfulAt: string | null; folderUnavailable: boolean; lowSpace: boolean; lastAttemptFailed: boolean;
      } | null>;
      checkLedgerHealth?: () => Promise<"checking" | "recovering" | "healthy" | "unreachable" | "unavailable">;
      getDeviceIdentity?: () => Promise<{
        deviceId: string;
        publicKey: string;
        fingerprint: string;
        createdAt: string;
      }>;

      mutualDevicePairing?: (action: "create" | "receive" | "prove" | "approve" | "finish" | "create-simple" | "approve-request" | "approve-response", payload?: unknown, fingerprint?: string, name?: string) => Promise<unknown>;
      exportDevicePairingFile?: (transfer: { format: "ledger-device-pairing"; version: 1 | 2 | 3; kind: "request" | "response" | "proof" | "confirmation"; payload: unknown }) => Promise<{ canceled: boolean }>;
      importDevicePairingFile?: () => Promise<{ format: "ledger-device-pairing"; version: 1 | 2 | 3; kind: "request" | "response" | "proof" | "confirmation"; payload: unknown } | null>;
      createDevicePairingRequest?: () => Promise<unknown>;
      receiveDevicePairingRequest?: (request: unknown) => Promise<unknown>;
      signDevicePairingResponse?: (response: unknown) => Promise<unknown>;
      completeDevicePairing?: (
        response: unknown,
        proof: unknown,
        fingerprint: string,
        name?: string
      ) => Promise<unknown>;
      listTrustedLedgerDevices?: () => Promise<Array<{
        deviceId: string;
        publicKey: string;
        name: string | null;
        trustedAt: string;
        revokedAt: string | null;
      }>>;
      listPeerEndpoints?: () => Promise<Array<{ deviceId: string; name: string | null; address: string }>>;
      setPeerEndpoint?: (deviceId: string, address: string) => Promise<{ ok: boolean }>;
      openInternalBackupRestoreTest?: (password: string) => Promise<{ ok: boolean; error?: string }>;
      verifyInternalBackup?: () => Promise<LedgerInternalBackupResult>;
      developerLock?: () => Promise<void>;
      setInternalBackupPaused?: (paused: boolean, token: string) => Promise<LedgerInternalBackupResult>;
      showActiveDatabaseFile?: () => Promise<{ ok: boolean; error?: string }>;
      openInternalBackupFolder?: () => Promise<{ ok: boolean; error?: string }>;
      getInternalBackupStatus?: () => Promise<LedgerInternalBackupResult>;
      createInternalBackup?: (password: string) => Promise<LedgerInternalBackupResult>;
      getLicenseDeviceId?: () => Promise<string>;

      getLicenseStorage?: () => Promise<LedgerLicenseStorageResult>;
      chooseLicenseFolder?: () => Promise<string | null>;
      saveLicenseStorage?: (settings: {
        folder: string | null;
        externalPolicy: "keep" | "reactivate";
        password: string;
      }) => Promise<LedgerLicenseStorageResult>;

      getLicenseStatus?: () => Promise<{
        valid?: boolean;
        status?: string;
        reason?: string;
        licensePath?: string;
        customerName?: string;
        licenseId?: string;
        hardwareId?: string;
        deviceId?: string;
        currentDeviceId?: string;
        issuedAt?: string;
        expiresAt?: string;
        expiryDate?: string;
      } | null>;

      saveCurrentLicense?: (license: unknown) => Promise<{
        ok?: boolean;
        success?: boolean;
        message?: string;
      } | null>;

      chooseDataRootFolder?: () => Promise<
        | { ok: true; canceled: false; path: string }
        | { ok: false; canceled: boolean; error?: string }
      >;

      testDataRootWrite?: (targetPath: string) => Promise<{
        ok: boolean;
        writable: boolean;
        path: string;
        error?: string;
      }>;

      saveDataRootConfig?: (targetPath: string) => Promise<{
        ok: boolean;
        configPath?: string;
        dataRoot?: string;
        error?: string;
      }>;

      runPrintPreviewCommand?: (command: "ready" | "save" | "zoom-in" | "zoom-out" | "reset-zoom" | "fullscreen" | "close" | "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll") => void;
      openExternalPrintWindow?: (url: string) => Promise<unknown>;
      openExternalFile?: (relativePath: string) => Promise<unknown>;
    };
  }
}


type LedgerLicenseStorageResult =
  | { ok: true; folder: string | null; externalPolicy: "keep" | "reactivate"; path: string }
  | { ok: false; error?: string };


type LedgerInternalBackupResult =
  | { ok: true; path: string; lastSuccessfulAt: string | null; size?: number; automaticEnabled: boolean; automaticError: string | null }
  | { ok: false; error?: string };
