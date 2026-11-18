import { ensureSettingsAccessColumn } from "../utils/ensure-settings-access-column";
import { parseSettingsAccess, canChangeSettingsField } from "../utils/settings-access-policy";
import { getLocalDb } from "../utils/local-db";
import { Router } from "express";
import { sqlite, companySettingsTable, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireAuth } from "../middleware/auth";
import { hashPassword } from "../utils/password";
import { ensureMasterPasswordHashColumn } from "../utils/ensure-company-settings-columns";

const router = Router();

function normalizePrintFontSize(value: unknown, fallback: number) {
  const size = Number(value ?? fallback);
  return Number.isFinite(size) ? Math.max(8, Math.min(48, size)) : fallback;
}

function normalizePrintAlign(value: unknown): "left" | "center" | "right" {
  return value === "left" || value === "right" ? value : "center";
}

function ensureCompanySettingsPrintTitleColumns() {
  if (!sqlite) return;
  const table = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'company_settings'").get();
  if (!table) return;

  const columns = sqlite.prepare("PRAGMA table_info(company_settings)").all() as Array<{ name: string }>;
  const existing = new Set(columns.map((column) => column.name));
  const statements = [
    ["receipt_title_ar", "ALTER TABLE company_settings ADD COLUMN receipt_title_ar TEXT DEFAULT 'سند قبض'"],
    ["receipt_title_en", "ALTER TABLE company_settings ADD COLUMN receipt_title_en TEXT DEFAULT 'RECEIPT VOUCHER'"],
    ["receipt_title_font_size", "ALTER TABLE company_settings ADD COLUMN receipt_title_font_size INTEGER DEFAULT 24"],
    ["receipt_title_visible", "ALTER TABLE company_settings ADD COLUMN receipt_title_visible INTEGER DEFAULT 1"],
    ["receipt_title_align", "ALTER TABLE company_settings ADD COLUMN receipt_title_align TEXT DEFAULT 'center'"],
    ["receipt_title_bold", "ALTER TABLE company_settings ADD COLUMN receipt_title_bold INTEGER DEFAULT 1"],
    ["receipt_subtitle_ar", "ALTER TABLE company_settings ADD COLUMN receipt_subtitle_ar TEXT DEFAULT ''"],
    ["receipt_subtitle_en", "ALTER TABLE company_settings ADD COLUMN receipt_subtitle_en TEXT DEFAULT ''"],
    ["receipt_subtitle_font_size", "ALTER TABLE company_settings ADD COLUMN receipt_subtitle_font_size INTEGER DEFAULT 12"],
    ["invoice_title_en_font_size", "ALTER TABLE company_settings ADD COLUMN invoice_title_en_font_size INTEGER DEFAULT 14"],
    ["receipt_title_en_font_size", "ALTER TABLE company_settings ADD COLUMN receipt_title_en_font_size INTEGER DEFAULT 12"],
    ["statement_title_en_font_size", "ALTER TABLE company_settings ADD COLUMN statement_title_en_font_size INTEGER DEFAULT 14"],
    ["customer_ledger_title_en_font_size", "ALTER TABLE company_settings ADD COLUMN customer_ledger_title_en_font_size INTEGER DEFAULT 14"],

    ["invoice_stamp_size", "ALTER TABLE company_settings ADD COLUMN invoice_stamp_size INTEGER DEFAULT 150"],
    ["invoice_logo_offset", "ALTER TABLE company_settings ADD COLUMN invoice_logo_offset INTEGER DEFAULT 0"],
    ["receipt_logo_offset", "ALTER TABLE company_settings ADD COLUMN receipt_logo_offset INTEGER DEFAULT 0"],
    ["statement_logo_offset", "ALTER TABLE company_settings ADD COLUMN statement_logo_offset INTEGER DEFAULT 0"],
    ["summary_logo_offset", "ALTER TABLE company_settings ADD COLUMN summary_logo_offset INTEGER DEFAULT 0"],
    ["invoice_logo_size_offset", "ALTER TABLE company_settings ADD COLUMN invoice_logo_size_offset INTEGER DEFAULT 0"],
    ["invoice_stamp_size_offset", "ALTER TABLE company_settings ADD COLUMN invoice_stamp_size_offset INTEGER DEFAULT 0"],
    ["receipt_logo_size_offset", "ALTER TABLE company_settings ADD COLUMN receipt_logo_size_offset INTEGER DEFAULT 0"],
    ["receipt_stamp_size_offset", "ALTER TABLE company_settings ADD COLUMN receipt_stamp_size_offset INTEGER DEFAULT 0"],
    ["statement_logo_size_offset", "ALTER TABLE company_settings ADD COLUMN statement_logo_size_offset INTEGER DEFAULT 0"],
    ["statement_stamp_size_offset", "ALTER TABLE company_settings ADD COLUMN statement_stamp_size_offset INTEGER DEFAULT 0"],
    ["summary_logo_size_offset", "ALTER TABLE company_settings ADD COLUMN summary_logo_size_offset INTEGER DEFAULT 0"],
    ["summary_stamp_size_offset", "ALTER TABLE company_settings ADD COLUMN summary_stamp_size_offset INTEGER DEFAULT 0"],
    ["logo_height", "ALTER TABLE company_settings ADD COLUMN logo_height INTEGER DEFAULT 80"],
    ["invoice_title_visible", "ALTER TABLE company_settings ADD COLUMN invoice_title_visible INTEGER DEFAULT 1"],
    ["invoice_title_align", "ALTER TABLE company_settings ADD COLUMN invoice_title_align TEXT DEFAULT 'center'"],
    ["invoice_title_bold", "ALTER TABLE company_settings ADD COLUMN invoice_title_bold INTEGER DEFAULT 1"],
    ["invoice_subtitle_ar", "ALTER TABLE company_settings ADD COLUMN invoice_subtitle_ar TEXT DEFAULT ''"],
    ["invoice_subtitle_en", "ALTER TABLE company_settings ADD COLUMN invoice_subtitle_en TEXT DEFAULT ''"],
    ["invoice_subtitle_font_size", "ALTER TABLE company_settings ADD COLUMN invoice_subtitle_font_size INTEGER DEFAULT 12"],
    ["statement_title_ar", "ALTER TABLE company_settings ADD COLUMN statement_title_ar TEXT DEFAULT 'كشف حساب'"],
    ["statement_title_en", "ALTER TABLE company_settings ADD COLUMN statement_title_en TEXT DEFAULT 'Statement'"],
    ["statement_title_font_size", "ALTER TABLE company_settings ADD COLUMN statement_title_font_size INTEGER DEFAULT 18"],
    ["statement_title_visible", "ALTER TABLE company_settings ADD COLUMN statement_title_visible INTEGER DEFAULT 1"],
    ["statement_title_align", "ALTER TABLE company_settings ADD COLUMN statement_title_align TEXT DEFAULT 'center'"],
    ["statement_title_bold", "ALTER TABLE company_settings ADD COLUMN statement_title_bold INTEGER DEFAULT 1"],
    ["statement_subtitle_ar", "ALTER TABLE company_settings ADD COLUMN statement_subtitle_ar TEXT DEFAULT ''"],
    ["statement_subtitle_en", "ALTER TABLE company_settings ADD COLUMN statement_subtitle_en TEXT DEFAULT ''"],
    ["statement_subtitle_font_size", "ALTER TABLE company_settings ADD COLUMN statement_subtitle_font_size INTEGER DEFAULT 12"],
    ["customer_ledger_title_ar", "ALTER TABLE company_settings ADD COLUMN customer_ledger_title_ar TEXT DEFAULT 'ملخص العميل المالي'"],
    ["customer_ledger_title_en", "ALTER TABLE company_settings ADD COLUMN customer_ledger_title_en TEXT DEFAULT 'Customer Financial Summary'"],
    ["customer_ledger_title_font_size", "ALTER TABLE company_settings ADD COLUMN customer_ledger_title_font_size INTEGER DEFAULT 18"],
    ["customer_ledger_title_visible", "ALTER TABLE company_settings ADD COLUMN customer_ledger_title_visible INTEGER DEFAULT 1"],
    ["customer_ledger_title_align", "ALTER TABLE company_settings ADD COLUMN customer_ledger_title_align TEXT DEFAULT 'center'"],
    ["customer_ledger_title_bold", "ALTER TABLE company_settings ADD COLUMN customer_ledger_title_bold INTEGER DEFAULT 1"],
    ["customer_ledger_subtitle_ar", "ALTER TABLE company_settings ADD COLUMN customer_ledger_subtitle_ar TEXT DEFAULT ''"],
    ["customer_ledger_subtitle_en", "ALTER TABLE company_settings ADD COLUMN customer_ledger_subtitle_en TEXT DEFAULT ''"],
    ["customer_ledger_subtitle_font_size", "ALTER TABLE company_settings ADD COLUMN customer_ledger_subtitle_font_size INTEGER DEFAULT 12"],
    ["login_message_text", "ALTER TABLE company_settings ADD COLUMN login_message_text TEXT DEFAULT ''"],
    ["login_message_type", "ALTER TABLE company_settings ADD COLUMN login_message_type TEXT DEFAULT 'welcome'"],
  ];

  for (const [column, sql] of statements) {
    if (!existing.has(column)) sqlite.exec(sql);
  }
}

ensureSettingsAccessColumn();
ensureCompanySettingsPrintTitleColumns();
ensureMasterPasswordHashColumn();

router.get("/company-settings", async (_req, res) => {
  try {
    ensureMasterPasswordHashColumn();

    let [settings] = await getLocalDb().select().from(companySettingsTable).limit(1);

    if (!settings) {
      [settings] = await getLocalDb().insert(companySettingsTable).values({ id: 1 }).returning();
    }

    const { masterPasswordHash, ...safeSettings } = settings as any;

    return res.json({
      ...safeSettings,
      receiptTitleAr: (settings as any).receiptTitleAr ?? "سند قبض",
      receiptTitleEn: (settings as any).receiptTitleEn ?? "RECEIPT VOUCHER",
      receiptTitleFontSize: (settings as any).receiptTitleFontSize ?? 24,
      receiptTitleVisible: (settings as any).receiptTitleVisible ?? true,
      receiptTitleAlign: (settings as any).receiptTitleAlign ?? "center",
      receiptTitleBold: (settings as any).receiptTitleBold ?? true,
      receiptSubtitleAr: (settings as any).receiptSubtitleAr ?? "",
      receiptSubtitleEn: (settings as any).receiptSubtitleEn ?? "",
      receiptSubtitleFontSize: (settings as any).receiptSubtitleFontSize ?? 12,
      invoiceTitleEnFontSize: (settings as any).invoiceTitleEnFontSize ?? 14,
      receiptTitleEnFontSize: (settings as any).receiptTitleEnFontSize ?? 12,
      statementTitleEnFontSize: (settings as any).statementTitleEnFontSize ?? 14,
      customerLedgerTitleEnFontSize: (settings as any).customerLedgerTitleEnFontSize ?? 14,
      invoiceCashTitleAr: settings.invoiceCashTitleAr,
      invoiceCashTitleEn: settings.invoiceCashTitleEn,
      invoiceCreditTitleAr: settings.invoiceCreditTitleAr,
      invoiceCreditTitleEn: settings.invoiceCreditTitleEn,
      invoiceTitleFontSize: settings.invoiceTitleFontSize,
      invoiceTitleVisible: settings.invoiceTitleVisible ?? true,
      invoiceTitleAlign: settings.invoiceTitleAlign || "center",
      invoiceTitleBold: settings.invoiceTitleBold ?? true,
      invoiceSubtitleAr: settings.invoiceSubtitleAr || "",
      invoiceSubtitleEn: settings.invoiceSubtitleEn || "",
      invoiceSubtitleFontSize: settings.invoiceSubtitleFontSize || 12,
      statementTitleAr: settings.statementTitleAr || "كشف حساب",
      statementTitleEn: settings.statementTitleEn || "Statement",
      statementTitleFontSize: settings.statementTitleFontSize || 18,
      statementTitleVisible: settings.statementTitleVisible ?? true,
      statementTitleAlign: settings.statementTitleAlign || "center",
      statementTitleBold: settings.statementTitleBold ?? true,
      statementSubtitleAr: settings.statementSubtitleAr || "",
      statementSubtitleEn: settings.statementSubtitleEn || "",
      statementSubtitleFontSize: settings.statementSubtitleFontSize || 12,
      customerLedgerTitleAr: settings.customerLedgerTitleAr || "ملخص العميل المالي",
      customerLedgerTitleEn: settings.customerLedgerTitleEn || "Customer Financial Summary",
      customerLedgerTitleFontSize: settings.customerLedgerTitleFontSize || 18,
      customerLedgerTitleVisible: settings.customerLedgerTitleVisible ?? true,
      customerLedgerTitleAlign: settings.customerLedgerTitleAlign || "center",
      customerLedgerTitleBold: settings.customerLedgerTitleBold ?? true,
      customerLedgerSubtitleAr: settings.customerLedgerSubtitleAr || "",
      customerLedgerSubtitleEn: settings.customerLedgerSubtitleEn || "",
      customerLedgerSubtitleFontSize: settings.customerLedgerSubtitleFontSize || 12,

      accountantSignatureBase64: settings.accountantSignatureBase64,
      receiverSignatureBase64: settings.receiverSignatureBase64,
      showAccountantSignature: settings.showAccountantSignature,
      showReceiverSignature: settings.showReceiverSignature,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to fetch company settings" });
  }
});

router.patch("/company-settings/logo-position", requireAuth, async (req, res) => {
  const fields = Object.keys(req.body ?? {});
  const field = fields[0];
  const value = req.body?.[field];
  const isStamp = field === "invoiceStampSize";
  const isOffset = [
    "invoiceLogoSizeOffset",
    "invoiceStampSizeOffset",
    "receiptLogoSizeOffset",
    "receiptStampSizeOffset",
    "statementLogoSizeOffset",
    "statementStampSizeOffset",
    "summaryLogoSizeOffset",
    "summaryStampSizeOffset",
    "invoiceLogoOffset", "receiptLogoOffset", "statementLogoOffset", "summaryLogoOffset"].includes(field);
  if (fields.length !== 1 || !Number.isInteger(value) ||
      (field === "logoHeight" || isOffset ? Math.abs(value) > 200
        : (field !== "logoSize" && !isStamp) || value < 40 || value > 200)) {
    return res.status(400).json({ error: "Invalid print image adjustment" });
  }
  const changes = { [field]: value };

  try {
    const db = getLocalDb();
    const [actor] = await db.select({ role: usersTable.role, permissions: usersTable.permissions })
      .from(usersTable).where(eq(usersTable.id, req.user!.userId)).limit(1);
    const [settings] = await db.select().from(companySettingsTable).limit(1);
    if (!actor || actor.role === "client") return res.sendStatus(403);
    if (!settings) return res.sendStatus(404);

    let allowed = actor.permissions?.canTogglePrintBranding === true;
    if (actor.role === "admin") {
      try {
        allowed = canChangeSettingsField(parseSettingsAccess(settings.managerSettingsAccess), field);
      } catch {
        allowed = false;
      }
    }
    if (!allowed) return res.sendStatus(403);

    await db.update(companySettingsTable)
      .set({ ...changes, updatedAt: new Date() })
      .where(eq(companySettingsTable.id, settings.id));
    return res.json(changes);
  } catch (error) {
    console.error("Failed to save logo position:", error);
    return res.sendStatus(500);
  }
});

router.put("/company-settings", requireAuth, async (req, res) => {
  try {
    ensureMasterPasswordHashColumn();

    if (!["admin", "manager", "supervisor"].includes(req.user?.role || "")) {
      return res.status(403).json({ error: "Settings access denied" });
    }
    const body = req.body as any;
    if (body.masterPassword && req.user?.role !== "admin") {
      return res.status(403).json({ error: "Admin permission required for emergency password" });
    }

    let masterPasswordHash: string | undefined;

    if (body.masterPassword && String(body.masterPassword).trim()) {
      masterPasswordHash = await hashPassword(String(body.masterPassword).trim());
    }

    const data = {
      nameAr: body.nameAr,
      nameEn: body.nameEn,
      subtitleAr: body.subtitleAr,
      subtitleEn: body.subtitleEn,
      taglineAr: body.taglineAr,
      taglineEn: body.taglineEn,
      email: body.email,
      phone: body.phone,
      address: body.address,
      poBox: body.poBox,
      website: body.website,
      crNumber: body.crNumber,
      taxNumber: body.taxNumber,
      logoBase64: body.logoBase64 ?? null,
      logoSize: Number(body.logoSize ?? 80),
      ...(body.logoHeight !== undefined ? { logoHeight: Number(body.logoHeight) } : {}),
      ...(Number.isInteger(body.invoiceLogoOffset) && Math.abs(body.invoiceLogoOffset) <= 200
        ? { invoiceLogoOffset: body.invoiceLogoOffset } : {}),
      ...(Number.isInteger(body.receiptLogoOffset) && Math.abs(body.receiptLogoOffset) <= 200
        ? { receiptLogoOffset: body.receiptLogoOffset } : {}),
      ...(Number.isInteger(body.statementLogoOffset) && Math.abs(body.statementLogoOffset) <= 200
        ? { statementLogoOffset: body.statementLogoOffset } : {}),
      ...(Number.isInteger(body.summaryLogoOffset) && Math.abs(body.summaryLogoOffset) <= 200
        ? { summaryLogoOffset: body.summaryLogoOffset } : {}),
      stampBase64: body.stampBase64 ?? null,
      ...(Number.isInteger(body.invoiceStampSize) && body.invoiceStampSize >= 40 && body.invoiceStampSize <= 200
        ? { invoiceStampSize: body.invoiceStampSize } : {}),
      watermarkBase64: body.watermarkBase64 ?? null,
      showWatermark: body.showWatermark ?? false,
      showStampOnInvoices: body.showStampOnInvoices ?? false,
      showStampOnReceipts: body.showStampOnReceipts ?? false,
      showStampOnStatements: body.showStampOnStatements ?? false,
      footerText: body.footerText,
      receiptTitleAr: body.receiptTitleAr ?? "سند قبض",
      receiptTitleEn: body.receiptTitleEn ?? "RECEIPT VOUCHER",
      receiptTitleFontSize: normalizePrintFontSize(body.receiptTitleFontSize, 24),
      receiptTitleVisible: body.receiptTitleVisible ?? true,
      receiptTitleAlign: normalizePrintAlign(body.receiptTitleAlign),
      receiptTitleBold: body.receiptTitleBold ?? true,
      receiptSubtitleAr: body.receiptSubtitleAr ?? "",
      receiptSubtitleEn: body.receiptSubtitleEn ?? "",
      receiptSubtitleFontSize: normalizePrintFontSize(body.receiptSubtitleFontSize, 12),
      invoiceTitleEnFontSize: normalizePrintFontSize(body.invoiceTitleEnFontSize, 14),
      receiptTitleEnFontSize: normalizePrintFontSize(body.receiptTitleEnFontSize, 12),
      statementTitleEnFontSize: normalizePrintFontSize(body.statementTitleEnFontSize, 14),
      customerLedgerTitleEnFontSize: normalizePrintFontSize(body.customerLedgerTitleEnFontSize, 14),
      invoiceCashTitleAr: body.invoiceCashTitleAr,
      invoiceCashTitleEn: body.invoiceCashTitleEn,
      invoiceCreditTitleAr: body.invoiceCreditTitleAr,
      invoiceCreditTitleEn: body.invoiceCreditTitleEn,
      invoiceTitleFontSize: Number(body.invoiceTitleFontSize),
      invoiceTitleVisible: body.invoiceTitleVisible ?? true,
      invoiceTitleAlign: body.invoiceTitleAlign || "center",
      invoiceTitleBold: body.invoiceTitleBold ?? true,
      invoiceSubtitleAr: body.invoiceSubtitleAr || "",
      invoiceSubtitleEn: body.invoiceSubtitleEn || "",
      invoiceSubtitleFontSize: Number(body.invoiceSubtitleFontSize ?? 12),
      statementTitleAr: body.statementTitleAr || "كشف حساب",
      statementTitleEn: body.statementTitleEn || "Statement",
      statementTitleFontSize: Number(body.statementTitleFontSize ?? 18),
      statementTitleVisible: body.statementTitleVisible ?? true,
      statementTitleAlign: body.statementTitleAlign || "center",
      statementTitleBold: body.statementTitleBold ?? true,
      statementSubtitleAr: body.statementSubtitleAr || "",
      statementSubtitleEn: body.statementSubtitleEn || "",
      statementSubtitleFontSize: Number(body.statementSubtitleFontSize ?? 12),
      customerLedgerTitleAr: body.customerLedgerTitleAr || "ملخص العميل المالي",
      customerLedgerTitleEn: body.customerLedgerTitleEn || "Customer Financial Summary",
      customerLedgerTitleFontSize: Number(body.customerLedgerTitleFontSize ?? 18),
      customerLedgerTitleVisible: body.customerLedgerTitleVisible ?? true,
      customerLedgerTitleAlign: body.customerLedgerTitleAlign || "center",
      customerLedgerTitleBold: body.customerLedgerTitleBold ?? true,
      customerLedgerSubtitleAr: body.customerLedgerSubtitleAr || "",
      customerLedgerSubtitleEn: body.customerLedgerSubtitleEn || "",
      customerLedgerSubtitleFontSize: Number(body.customerLedgerSubtitleFontSize ?? 12),
      accountantSignatureBase64: body.accountantSignatureBase64 ?? null,
      receiverSignatureBase64: body.receiverSignatureBase64 ?? null,
      showAccountantSignature: body.showAccountantSignature ?? false,
      showReceiverSignature: body.showReceiverSignature ?? false,
      updatedAt: new Date(),
      ...(masterPasswordHash ? { masterPasswordHash } : {}),
    };

    let [existing] = await getLocalDb().select().from(companySettingsTable).limit(1);

    if (!existing) {
      [existing] = await getLocalDb().insert(companySettingsTable).values({ id: 1 }).returning();
    }

    let access;
    try { access = parseSettingsAccess((existing as any).managerSettingsAccess); }
    catch { return res.status(403).json({ error: "Invalid settings permissions; contact developer" }); }
    if (req.user?.role !== "admin" && !access) {
      return res.status(403).json({ error: "Settings permissions must be configured by developer" });
    }
    const forbidden: string[] = [];
    for (const key of Object.keys(data)) {
      if (canChangeSettingsField(access, key)) continue;
      if (body[key] !== undefined && String(body[key] ?? "") !== String((existing as any)[key] ?? "")) forbidden.push(key);
      // Retain exact persisted values; normalization must not alter denied fields.
      (data as any)[key] = (existing as any)[key];
    }
    if (forbidden.length) return res.status(403).json({ error: "Settings field permission denied", lockedFields: forbidden });
    const [result] = await getLocalDb()
      .update(companySettingsTable)
      .set(data as any)
      .where(eq(companySettingsTable.id, Number(existing.id)))
      .returning();

    const { masterPasswordHash: _hidden, ...safeResult } = result as any;

    return res.json(safeResult);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to update company settings" });
  }
});

export default router;



