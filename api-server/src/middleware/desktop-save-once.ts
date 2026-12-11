import { createHash } from "node:crypto";
import type { RequestHandler } from "express";
import { sqlite } from "@workspace/db";

export const desktopSaveOnce: RequestHandler = (req, res, next) => {
  const key = req.get("X-Ledger-Save-Key");
  const path = req.path.replace(/\/$/, "");
  const isCreate = req.method === "POST" && /^\/(invoices|receipts)$/.test(path);
  const isIssue = req.method === "POST" && /^\/receipts\/\d+\/issue$/.test(path);
  const isUpdate = req.method === "PUT" && /^\/(invoices|receipts)\/\d+$/.test(path);
  const preview = req.body?.advanceAllocation?.phase === "preview";
  const db = sqlite;
  if (!db || !process.env.LEDGER_ELECTRON_USER_DATA || !key || (preview || (!isCreate && !isIssue && !isUpdate))) return next();

  const userId = req.user?.userId;
  if (!userId || !/^[a-f0-9-]{36}$/i.test(key)) {
    res.status(400).json({ code: "INVALID_SAVE_KEY" });
    return;
  }

  const fingerprint = createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");
  const scope = [userId, path, key] as const;
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_save_requests (
    user_id INTEGER NOT NULL, operation TEXT NOT NULL, request_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, response TEXT, http_status INTEGER,
    PRIMARY KEY (user_id, operation, request_key)
  )`);
  const inserted = db.prepare(`INSERT OR IGNORE INTO desktop_save_requests
    (user_id, operation, request_key, fingerprint) VALUES (?, ?, ?, ?)`).run(...scope, fingerprint);
  if (!inserted.changes) {
    const previous = db.prepare(`SELECT fingerprint, response, http_status FROM desktop_save_requests
      WHERE user_id = ? AND operation = ? AND request_key = ?`).get(...scope) as
      { fingerprint: string; response: string | null; http_status: number | null };
    if (previous.fingerprint !== fingerprint || previous.response === null) {
      res.status(409).json({
        code: previous.fingerprint !== fingerprint ? "SAVE_INPUT_CHANGED" : "SAVE_UNCONFIRMED",
        error: "تحقق من نتيجة الحفظ السابق في قائمة المستندات.",
        errorEn: "Check the document list for the previous save.",
      });
      return;
    }
    res.append("Access-Control-Expose-Headers", "X-Ledger-Save-Replayed");
    res.set("X-Ledger-Save-Replayed", "1").status(previous.http_status ?? 200).json(JSON.parse(previous.response));
    return;
  }

  const sendJson = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      db.prepare(`UPDATE desktop_save_requests SET response = ?, http_status = ?
        WHERE user_id = ? AND operation = ? AND request_key = ?`)
        .run(JSON.stringify(body), res.statusCode, ...scope);
    }
    return sendJson(body);
  };
  res.once("finish", () => {
    if (res.statusCode >= 400 && res.statusCode < 500) {
      try {
        db.prepare(`DELETE FROM desktop_save_requests
          WHERE user_id = ? AND operation = ? AND request_key = ?`).run(...scope);
      } catch {
        // Retain the reservation if SQLite cannot confirm removal.
      }
    }
  });
  next();
};
