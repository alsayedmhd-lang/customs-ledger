export type CustomFetchOptions = RequestInit & {
  responseType?: "json" | "text" | "blob" | "auto";
};

export type ErrorType<T = unknown> = ApiError<T>;

export type BodyType<T> = T;

const NO_BODY_STATUS = new Set([204, 205, 304]);
const DEFAULT_JSON_ACCEPT = "application/json, application/problem+json";

function isRequest(input: RequestInfo | URL): input is Request {
  return typeof Request !== "undefined" && input instanceof Request;
}

function resolveMethod(input: RequestInfo | URL, explicitMethod?: string): string {
  if (explicitMethod) return explicitMethod.toUpperCase();
  if (isRequest(input)) return input.method.toUpperCase();
  return "GET";
}

function isUrl(input: RequestInfo | URL): input is URL {
  return typeof URL !== "undefined" && input instanceof URL;
}

function resolveUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (isUrl(input)) return input.toString();
  return input.url;
}

function resolveApiUrl(input: RequestInfo | URL): RequestInfo | URL {
  if (typeof input !== "string") return input;

  const isHostedLedger = typeof window !== "undefined" &&
    window.location.protocol === "http:" &&
    window.location.pathname.startsWith("/ledger/");
  const baseUrl = isHostedLedger ? window.location.origin : "http://localhost:3000";

  if (!baseUrl) return input;
  if (/^https?:\/\//i.test(input)) return input;
  if (!input.startsWith("/")) return input;

  return `${baseUrl}${input}`;
}

function mergeHeaders(...sources: Array<HeadersInit | undefined>): Headers {
  const headers = new Headers();

  for (const source of sources) {
    if (!source) continue;
    new Headers(source).forEach((value, key) => {
      headers.set(key, value);
    });
  }

  return headers;
}

function getMediaType(headers: Headers): string | null {
  const value = headers.get("content-type");
  return value ? value.split(";", 1)[0].trim().toLowerCase() : null;
}

function isJsonMediaType(mediaType: string | null): boolean {
  return mediaType === "application/json" || Boolean(mediaType?.endsWith("+json"));
}

function isTextMediaType(mediaType: string | null): boolean {
  return Boolean(
    mediaType &&
      (mediaType.startsWith("text/") ||
        mediaType === "application/xml" ||
        mediaType === "text/xml" ||
        mediaType.endsWith("+xml") ||
        mediaType === "application/x-www-form-urlencoded"),
  );
}

function hasNoBody(response: Response, method: string): boolean {
  if (method === "HEAD") return true;
  if (NO_BODY_STATUS.has(response.status)) return true;
  if (response.headers.get("content-length") === "0") return true;
  if (response.body === null) return true;
  return false;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

function getStringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;

  const candidate = (value as Record<string, unknown>)[key];
  if (typeof candidate !== "string") return undefined;

  const trimmed = candidate.trim();
  return trimmed === "" ? undefined : trimmed;
}

function truncate(text: string, maxLength = 300): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function buildErrorMessage(response: Response, data: unknown): string {
  const prefix = `HTTP ${response.status} ${response.statusText}`;

  if (typeof data === "string") {
    const text = data.trim();
    return text ? `${prefix}: ${truncate(text)}` : prefix;
  }

  const title = getStringField(data, "title");
  const detail = getStringField(data, "detail");
  const message =
    getStringField(data, "message") ??
    getStringField(data, "error_description") ??
    getStringField(data, "error");

  if (title && detail) return `${prefix}: ${title} — ${detail}`;
  if (detail) return `${prefix}: ${detail}`;
  if (message) return `${prefix}: ${message}`;
  if (title) return `${prefix}: ${title}`;

  return prefix;
}

export class ApiError<T = unknown> extends Error {
  readonly name = "ApiError";
  readonly status: number;
  readonly statusText: string;
  readonly data: T | null;
  readonly headers: Headers;
  readonly response: Response;
  readonly method: string;
  readonly url: string;

  constructor(
    response: Response,
    data: T | null,
    requestInfo: { method: string; url: string },
  ) {
    super(buildErrorMessage(response, data));
    Object.setPrototypeOf(this, new.target.prototype);

    this.status = response.status;
    this.statusText = response.statusText;
    this.data = data;
    this.headers = response.headers;
    this.response = response;
    this.method = requestInfo.method;
    this.url = response.url || requestInfo.url;
  }
}

export class ResponseParseError extends Error {
  readonly name = "ResponseParseError";
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly response: Response;
  readonly method: string;
  readonly url: string;
  readonly rawBody: string;
  readonly cause: unknown;

  constructor(
    response: Response,
    rawBody: string,
    cause: unknown,
    requestInfo: { method: string; url: string },
  ) {
    super(
      `Failed to parse response from ${requestInfo.method} ${response.url || requestInfo.url} ` +
        `(${response.status} ${response.statusText}) as JSON`,
    );
    Object.setPrototypeOf(this, new.target.prototype);

    this.status = response.status;
    this.statusText = response.statusText;
    this.headers = response.headers;
    this.response = response;
    this.method = requestInfo.method;
    this.url = response.url || requestInfo.url;
    this.rawBody = rawBody;
    this.cause = cause;
  }
}

async function parseJsonBody(
  response: Response,
  requestInfo: { method: string; url: string },
): Promise<unknown> {
  const raw = await response.text();
  const normalized = stripBom(raw);

  if (normalized.trim() === "") {
    return null;
  }

  try {
    return JSON.parse(normalized);
  } catch (cause) {
    throw new ResponseParseError(response, raw, cause, requestInfo);
  }
}

async function parseErrorBody(response: Response, method: string): Promise<unknown> {
  if (hasNoBody(response, method)) {
    return null;
  }

  const mediaType = getMediaType(response.headers);

  if (mediaType && !isJsonMediaType(mediaType) && !isTextMediaType(mediaType)) {
    return typeof response.blob === "function" ? response.blob() : response.text();
  }

  const raw = await response.text();
  const normalized = stripBom(raw);
  const trimmed = normalized.trim();

  if (trimmed === "") {
    return null;
  }

  if (isJsonMediaType(mediaType) || looksLikeJson(normalized)) {
    try {
      return JSON.parse(normalized);
    } catch {
      return raw;
    }
  }

  return raw;
}

function inferResponseType(response: Response): "json" | "text" | "blob" {
  const mediaType = getMediaType(response.headers);

  if (isJsonMediaType(mediaType)) return "json";
  if (isTextMediaType(mediaType) || mediaType == null) return "text";
  return "blob";
}

async function parseSuccessBody(
  response: Response,
  responseType: "json" | "text" | "blob" | "auto",
  requestInfo: { method: string; url: string },
): Promise<unknown> {
  if (hasNoBody(response, requestInfo.method)) {
    return null;
  }

  const effectiveType =
    responseType === "auto" ? inferResponseType(response) : responseType;

  switch (effectiveType) {
    case "json":
      return parseJsonBody(response, requestInfo);

    case "text": {
      const text = await response.text();
      return text === "" ? null : text;
    }

    case "blob":
      if (typeof response.blob !== "function") {
        throw new TypeError(
          "Blob responses are not supported in this runtime. " +
            "Use responseType \"json\" or \"text\" instead.",
        );
      }
      return response.blob();
  }
}

const savesInFlight = new Set<string>();
const saveStorageKey = (path: string) => "ledger:save-request:" + path;

export function hasPendingDesktopSave(path: string) {
  return Boolean(sessionStorage.getItem(saveStorageKey(path)));
}

export async function checkDesktopSaveResult(path: string) {
  if (!/^\/api\/(?:invoices(?:\/\d+)?|receipts(?:\/\d+(?:\/issue)?)?)$/.test(path)) return { state: "unconfirmed" } as const;
  const key = sessionStorage.getItem(saveStorageKey(path));
  if (!key) return { state: "unconfirmed" } as const;
  return await customFetch<{ state: "unconfirmed" } | { state: "saved"; id: number }>(
    "/api/desktop-save-status?" + new URLSearchParams({ operation: path.slice(4) }), {
      headers: { "X-Ledger-Save-Key": key }, responseType: "json", cache: "no-store",
      signal: AbortSignal.timeout(6000),
    },
  );
}

function healthNotice(code: string, operation: string, documentId?: number, savePath?: string) {
  window.dispatchEvent(new CustomEvent("ledger-health", { detail: { code, operation, documentId, savePath } }));
}

export async function customFetch<T = unknown>(
  input: RequestInfo | URL,
  options: CustomFetchOptions = {},
): Promise<T> {
  const { responseType = "auto", headers: headersInit, ...init } = options;

  const method = resolveMethod(input, init.method);

  if (init.body != null && (method === "GET" || method === "HEAD")) {
    throw new TypeError(`customFetch: ${method} requests cannot have a body.`);
  }

  const authToken =
    typeof sessionStorage !== "undefined" ? sessionStorage.getItem("auth_token") : null;
  const authHeader: HeadersInit | undefined = authToken
    ? { Authorization: `Bearer ${authToken}` }
    : undefined;

  const headers = mergeHeaders(
    isRequest(input) ? input.headers : undefined,
    authHeader,
    headersInit,
  );

  if (
    typeof init.body === "string" &&
    !headers.has("content-type") &&
    looksLikeJson(init.body)
  ) {
    headers.set("content-type", "application/json");
  }

  if (responseType === "json" && !headers.has("accept")) {
    headers.set("accept", DEFAULT_JSON_ACCEPT);
  }

  const finalInput = resolveApiUrl(input);
  const requestInfo = { method, url: resolveUrl(finalInput) };

  const desktop = typeof window !== "undefined" &&
    Boolean((window as Window & { electronAPI?: { checkLedgerHealth?: unknown } }).electronAPI?.checkLedgerHealth);
  const path = desktop ? new URL(requestInfo.url, window.location.href).pathname : "";
  const operation = path.startsWith("/api/invoices") ? "invoice" :
    path.startsWith("/api/receipts") ? "receipt" : "application";
  const isCreateOrIssue = method === "POST" && /^\/api\/(invoices|receipts|receipts\/\d+\/issue)$/.test(path);
  const isUpdate = method === "PUT" && /^\/api\/(invoices|receipts)\/\d+$/.test(path);
  let isPreview = false;
  if (desktop && (isCreateOrIssue || isUpdate) && typeof init.body === "string" && looksLikeJson(init.body)) {
    try { isPreview = JSON.parse(init.body)?.advanceAllocation?.phase === "preview"; } catch {}
  }
  const save = desktop && (isCreateOrIssue || isUpdate) && !isPreview;
  const storageKey = saveStorageKey(path);

  if (save && savesInFlight.has(path)) {
    healthNotice("save-in-progress", operation);
    throw new Error("A save is already in progress.");
  }
  if (save) {
    const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
    sessionStorage.setItem(storageKey, key);
    headers.set("X-Ledger-Save-Key", key);
    savesInFlight.add(path);
  }

  try {
    const response = await fetch(finalInput, { ...init, method, headers });
    if (!response.ok) {
      const errorData = await parseErrorBody(response, method);
      const detail = errorData as { code?: string; errorEn?: string } | undefined;
      const uncertain = detail?.code === "SAVE_UNCONFIRMED" || detail?.code === "SAVE_INPUT_CHANGED";
      if (save && !uncertain && response.status >= 400 && response.status < 500 && response.status !== 401) {
        sessionStorage.removeItem(storageKey);
      }
      if (desktop) {
        const notice = response.status === 401 ? "session-expired"
          : response.status === 403 ? "permission"
          : detail?.code === "SAVE_INPUT_CHANGED" ? "save-input-changed"
          : uncertain || (save && response.status >= 500) ? "save-unconfirmed"
          : detail?.errorEn?.includes("exceeds the remaining invoice balance") ? "receipt-balance"
          : (detail?.code === "PLAN_CHANGED" || detail?.errorEn?.match(/balances?.*changed|changed.*balances?/i)) && response.status === 409 ? "allocation-changed"
          : response.status >= 500 ? "server-error"
          : method !== "GET" && response.status >= 400 ? "validation" : null;
        if (notice) healthNotice(notice, operation, undefined, save ? path : undefined);
      }
      throw new ApiError(response, errorData, requestInfo);
    }

    const data = (await parseSuccessBody(response, responseType, requestInfo)) as T;
    if (save) {
      const documentId = (data as { id?: number } | null)?.id;
      if (typeof documentId !== "number" || !Number.isSafeInteger(documentId) || documentId < 1) {
        throw new Error("The save response did not identify the document.");
      }
      sessionStorage.removeItem(storageKey);
      if (response.headers.get("X-Ledger-Save-Replayed") === "1") {
        healthNotice("save-recovered", operation, documentId);
      }
    }
    return data;
  } catch (error) {
    if (desktop && !(error instanceof ApiError) && !init.signal?.aborted) {
      healthNotice(save ? "save-unconfirmed" : "connection", operation, undefined, save ? path : undefined);
    }
    throw error;
  } finally {
    if (save) savesInFlight.delete(path);
  }
}
