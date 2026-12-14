import express, { type Express, type Request, type Response } from "express";
import cors from "cors";
import { existsSync } from "node:fs";
import path from "node:path";
import router from "./routes";
import { ensureInvoiceAttachmentsTable } from "./utils/ensure-invoice-attachments-table";
import { ensureInvoiceItemTemplateCodes } from "./utils/ensure-invoice-item-template-codes";

const app: Express = express();

ensureInvoiceAttachmentsTable();
ensureInvoiceItemTemplateCodes();

const allowedOrigins = [
  "https://customs-ledger-front.vercel.app",
  "http://localhost:5173",
  "http://localhost:4176",
  "http://localhost:4173",
  "http://localhost:4174",
  "http://localhost:3000",
];

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }

    const isExactAllowed = allowedOrigins.includes(origin);
    const isVercelPreview = origin.includes("vercel.app");

    if (isExactAllowed || isVercelPreview) {
      return callback(null, true);
    }

    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  credentials: true,
};

const browserFrontendDir = process.env.LEDGER_BROWSER_FRONTEND_DIR;
const browserFrontendReady = Boolean(
  browserFrontendDir && existsSync(path.join(browserFrontendDir, "index.html")),
);

function isLocalBrowserHost(req: Request) {
  const remote = req.socket.remoteAddress;
  return (
    (remote === "127.0.0.1" || remote === "::ffff:127.0.0.1" || remote === "::1") &&
    /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(req.get("host") ?? "")
  );
}

// Keep the signing key and the license file in Electron.
let browserLicenseCheck: Promise<boolean> | undefined;
let browserLicenseRequestId = 0;

function checkBrowserLicense(): Promise<boolean> {
  if (!process.connected || !process.send) return Promise.resolve(false);
  if (browserLicenseCheck) return browserLicenseCheck;

  const id = ++browserLicenseRequestId;
  browserLicenseCheck = new Promise<boolean>((resolve) => {
    function finish(valid: boolean) {
      clearTimeout(timeout);
      process.off("message", onMessage);
      resolve(valid);
    }

    function onMessage(message: unknown) {
      if (!message || typeof message !== "object") return;
      const reply = message as { type?: string; id?: number; valid?: boolean };
      if (reply.type === "ledger-browser-license-response" && reply.id === id) {
        finish(reply.valid === true);
      }
    }

    const timeout = setTimeout(() => finish(false), 2500);
    process.on("message", onMessage);
    try {
      process.send?.({ type: "ledger-browser-license-request", id }, (error: Error | null) => {
        if (error) finish(false);
      });
    } catch {
      finish(false);
    }
  }).finally(() => { browserLicenseCheck = undefined; });

  return browserLicenseCheck;
}

if (browserFrontendDir && browserFrontendReady) {
  app.get("/ledger/license-status", async (req, res) => {
    if (!isLocalBrowserHost(req)) {
      res.sendStatus(404);
      return;
    }
    res.set("Cache-Control", "no-store").json({ valid: await checkBrowserLicense() });
  });

  app.use("/ledger", (req, res, next) => {
    if (!isLocalBrowserHost(req)) {
      res.sendStatus(404);
      return;
    }
    next();
  }, express.static(browserFrontendDir, { dotfiles: "deny" }));
}

// The hosted UI sends same-origin POST requests with an Origin header.
app.use((req, res, next) => {
  if (browserFrontendReady && isLocalBrowserHost(req) &&
      req.get("origin") === `http://${req.get("host")}`) {
    next();
    return;
  }
  cors(corsOptions)(req, res, next);
});

app.locals.browserFrontendReady = browserFrontendReady;

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));

app.use((req, _res, next) => {
  if (req.originalUrl.includes("customer-ledger")) {
    console.log("[customer-ledger trace] app incoming", {
      method: req.method,
      originalUrl: req.originalUrl,
      path: req.path,
      hasAuthorization: Boolean(req.headers.authorization),
    });
  }
  next();
});

app.get("/", (_req: Request, res: Response) => {
  res.status(200).send("🚀 Around The World Custom Clearance!");
});

app.use("/api", router);

export default app;
