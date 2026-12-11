import { Router, type IRouter } from "express";
import { sqlite } from "@workspace/db";
import { desktopSaveOnce } from "../middleware/desktop-save-once";
import healthRouter from "./health";
import authRouter from "./auth";
import clientsRouter from "./clients";
import invoicesRouter from "./invoices";
import invoiceItemTemplatesRouter from "./invoice-item-templates";
import receiptsRouter from "./receipts";
import trashRouter from "./trash";
import usersManagementRouter from "./users-management";
import accountingRouter from "./accounting";
import companySettingsRouter from "./company-settings";
import developerRouter from "./developer";
import invoiceAttachmentsRouter from "./invoice-attachments";
import peerAttachmentsRouter from "./peer-attachments";
import { requireAuth } from "../middleware/auth";

const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use(peerAttachmentsRouter); // signed trusted-device access; before user JWT gate
router.use(developerRouter);
router.use(usersManagementRouter);

// All routes below require authentication
router.use(requireAuth);
router.get("/desktop-save-status", (req, res) => {
  res.set("Cache-Control", "no-store");
  const db = sqlite;
  const userId = req.user?.userId;
  const key = req.get("X-Ledger-Save-Key");
  const operation = req.query.operation;
  if (!db || !process.env.LEDGER_ELECTRON_USER_DATA || !userId) return res.sendStatus(404);
  if (!key || !/^[a-f0-9-]{36}$/i.test(key) || typeof operation !== "string" ||
      !/^\/(?:invoices(?:\/\d+)?|receipts(?:\/\d+(?:\/issue)?)?)$/.test(operation)) return res.sendStatus(400);

  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'desktop_save_requests'").get();
  const lookup = exists ? db.prepare(`SELECT response FROM desktop_save_requests
    WHERE user_id = ? AND operation = ? AND request_key = ?`).get(userId, operation, key) as
    { response: string | null } | undefined : undefined;
  if (lookup?.response) {
    const { id } = JSON.parse(lookup.response) as { id?: number };
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
      return res.json({ state: "saved", id });
    }
  }
  return res.json({ state: "unconfirmed" });
});

router.use(desktopSaveOnce);

router.use(clientsRouter);
router.use(invoicesRouter);
router.use(invoiceItemTemplatesRouter);
router.use(receiptsRouter);
router.use(trashRouter);
router.use(accountingRouter);
router.use(companySettingsRouter);
router.use(invoiceAttachmentsRouter);

export default router;
