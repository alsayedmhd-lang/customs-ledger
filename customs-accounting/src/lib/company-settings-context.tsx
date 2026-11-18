import { createContext, useContext, useEffect, useState, ReactNode, useCallback } from "react";
import { useAuth } from "@/lib/auth-context";

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "http://localhost:3000").replace(/\/$/, "") + "/api";
const LS_KEY = "company_settings";

export type PrintLogoOffsetField = "invoiceLogoOffset" | "receiptLogoOffset" | "statementLogoOffset" | "summaryLogoOffset";

export type PrintTemplate = "invoice" | "receipt" | "statement" | "summary";
export type PrintSizeOffsetField = `${PrintTemplate}${"Logo" | "Stamp"}SizeOffset`;

export async function savePrintLogoAdjustment<K extends "logoHeight" | "logoSize" | "invoiceStampSize" | PrintLogoOffsetField | PrintSizeOffsetField>(field: K, value: number, token: string) {
  const response = await fetch(`${API_BASE}/company-settings/logo-position`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ [field]: value }),
  });
  if (!response.ok) throw new Error("Failed to save logo adjustment");
  return (await response.json()) as Record<K, number>;
}

export interface CompanySettings {
  managerSettingsAccess?: unknown;
  id?: number;
  nameAr: string;
  nameEn: string;
  subtitleAr: string;
  subtitleEn: string;
  taglineAr: string;
  taglineEn: string;
  email: string;
  phone: string;
  address: string;
  poBox: string;
  website: string;
  crNumber: string;
  taxNumber: string;
  logoBase64: string | null;
  logoSize?: number;
  logoHeight?: number;
  invoiceLogoSizeOffset?: number | null;
  invoiceStampSizeOffset?: number | null;
  receiptLogoSizeOffset?: number | null;
  receiptStampSizeOffset?: number | null;
  statementLogoSizeOffset?: number | null;
  statementStampSizeOffset?: number | null;
  summaryLogoSizeOffset?: number | null;
  summaryStampSizeOffset?: number | null;
  invoiceLogoOffset?: number | null;
  receiptLogoOffset?: number | null;
  statementLogoOffset?: number | null;
  summaryLogoOffset?: number | null;
  invoiceStampSize?: number;
  stampBase64: string | null;
  watermarkBase64: string | null;
  showWatermark: boolean;
  showStampOnInvoices: boolean;
  showStampOnReceipts: boolean;
  showStampOnStatements: boolean;
  footerText: string;
  loginFooterText: string;
  loginMessageText: string;
  loginMessageType: "welcome" | "notice" | "warning" | "quote";
  receiptTitleAr: string;
  receiptTitleEn: string;
  receiptTitleFontSize: number;
  receiptTitleVisible: boolean;
  receiptTitleAlign: "left" | "center" | "right";
  receiptTitleBold: boolean;
  receiptSubtitleAr: string;
  receiptSubtitleEn: string;
  receiptSubtitleFontSize: number;
  invoiceTitleEnFontSize: number;
  receiptTitleEnFontSize: number;
  statementTitleEnFontSize: number;
  customerLedgerTitleEnFontSize: number;
  invoiceCashTitleAr: string;
  invoiceCashTitleEn: string;
  invoiceCreditTitleAr: string;
  invoiceCreditTitleEn: string;
  invoiceTitleFontSize: number;
  invoiceTitleVisible: boolean;
  invoiceTitleAlign: "left" | "center" | "right";
  invoiceTitleBold: boolean;
  invoiceSubtitleAr: string;
  invoiceSubtitleEn: string;
  invoiceSubtitleFontSize: number;
  statementTitleAr: string;
  statementTitleEn: string;
  statementTitleFontSize: number;
  statementTitleVisible: boolean;
  statementTitleAlign: "left" | "center" | "right";
  statementTitleBold: boolean;
  statementSubtitleAr: string;
  statementSubtitleEn: string;
  statementSubtitleFontSize: number;
  customerLedgerTitleAr: string;
  customerLedgerTitleEn: string;
  customerLedgerTitleFontSize: number;
  customerLedgerTitleVisible: boolean;
  customerLedgerTitleAlign: "left" | "center" | "right";
  customerLedgerTitleBold: boolean;
  customerLedgerSubtitleAr: string;
  customerLedgerSubtitleEn: string;
  customerLedgerSubtitleFontSize: number;
  accountantSignatureBase64: string | null;
  receiverSignatureBase64: string | null;
  showAccountantSignature: boolean;
  showReceiverSignature: boolean;
}

export const DEFAULT_SETTINGS: CompanySettings = {
  nameAr: "اسم الشركة",
  nameEn: "Company Name",
  subtitleAr: "نشاط الشركة",
  subtitleEn: "Company Activity",
  taglineAr: "تفاصيل نشاط الشركة",
  taglineEn: "Company Activity Details",
  email: "*********@gmail.com",
  phone: "*********",
  address: "****, ****",
  poBox: "P.O BOX *****",
  website: "",
  crNumber: "",
  taxNumber: "",
  logoBase64: null,
  logoSize: 80,
  logoHeight: 80,
  stampBase64: null,
  watermarkBase64: null,
  showWatermark: true,
  showStampOnInvoices: true,
  showStampOnReceipts: true,
  showStampOnStatements: true,
  footerText: "",
  loginFooterText: "",
  loginMessageText: "",
  loginMessageType: "welcome",
  receiptTitleAr: "سند قبض",
  receiptTitleEn: "RECEIPT VOUCHER",
  receiptTitleFontSize: 24,
  receiptTitleVisible: true,
  receiptTitleAlign: "center",
  receiptTitleBold: true,
  receiptSubtitleAr: "",
  receiptSubtitleEn: "",
  receiptSubtitleFontSize: 12,
  invoiceTitleEnFontSize: 14,
  receiptTitleEnFontSize: 12,
  statementTitleEnFontSize: 14,
  customerLedgerTitleEnFontSize: 14,
  invoiceCashTitleAr: "فاتورة نقداً",
  invoiceCashTitleEn: "Cash Invoice",
  invoiceCreditTitleAr: "فاتورة نقداً / على الحساب",
  invoiceCreditTitleEn: "Cash / Credit Invoice",
  invoiceTitleFontSize: 25,
  invoiceTitleVisible: true,
  invoiceTitleAlign: "center",
  invoiceTitleBold: true,
  invoiceSubtitleAr: "",
  invoiceSubtitleEn: "",
  invoiceSubtitleFontSize: 12,
  statementTitleAr: "كشف حساب",
  statementTitleEn: "Statement",
  statementTitleFontSize: 18,
  statementTitleVisible: true,
  statementTitleAlign: "center",
  statementTitleBold: true,
  statementSubtitleAr: "",
  statementSubtitleEn: "",
  statementSubtitleFontSize: 12,
  customerLedgerTitleAr: "ملخص العميل المالي",
  customerLedgerTitleEn: "Customer Financial Summary",
  customerLedgerTitleFontSize: 18,
  customerLedgerTitleVisible: true,
  customerLedgerTitleAlign: "center",
  customerLedgerTitleBold: true,
  customerLedgerSubtitleAr: "",
  customerLedgerSubtitleEn: "",
  customerLedgerSubtitleFontSize: 12,
  accountantSignatureBase64: null,
  receiverSignatureBase64: null,
  showAccountantSignature: true,
  showReceiverSignature: true,
};

interface CompanySettingsCtx {
  settings: CompanySettings;
  refresh: () => Promise<void>;
  setSettings: React.Dispatch<React.SetStateAction<CompanySettings>>;
  logoSrc: string;
  stampSrc: string;
  watermarkSrc: string;
}

export const defaultLogoSrc = `${import.meta.env.BASE_URL}Logo.png`;
const defaultStampSrc = `${import.meta.env.BASE_URL}Stamp.png`;

const Ctx = createContext<CompanySettingsCtx>({
  settings: DEFAULT_SETTINGS,
  refresh: async () => {},
  setSettings: () => {},
  logoSrc: defaultLogoSrc,
  stampSrc: defaultStampSrc,
  watermarkSrc: defaultLogoSrc,
});

export function CompanySettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<CompanySettings>(() => {
    try {
      const cached = localStorage.getItem(LS_KEY);
      return cached ? { ...DEFAULT_SETTINGS, ...JSON.parse(cached) } : DEFAULT_SETTINGS;
    } catch {
      return DEFAULT_SETTINGS;
    }
  });

  const { token } = useAuth();

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/company-settings?ts=${Date.now()}`, {
        headers: {
          Authorization: `Bearer ${token || sessionStorage.getItem("auth_token") || ""}`,
        },
      });

      if (!res.ok) return;

      const data = await res.json();
      const merged = {
        ...DEFAULT_SETTINGS,
        ...data,
      };

      setSettings(merged);
      localStorage.setItem(LS_KEY, JSON.stringify(merged));
    } catch (error) {
      console.error("Company settings refresh failed:", error);
    }
  }, [token]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    function handleDeveloperSettingsUpdated(event: Event) {
      const detail = (event as CustomEvent<Partial<CompanySettings>>).detail;
      if (!detail) return;

      setSettings((current) => {
        const merged = {
          ...DEFAULT_SETTINGS,
          ...current,
          ...detail,
        };

        localStorage.setItem(LS_KEY, JSON.stringify(merged));
        return merged;
      });
    }

    window.addEventListener("developer-settings-updated", handleDeveloperSettingsUpdated);

    return () => {
      window.removeEventListener("developer-settings-updated", handleDeveloperSettingsUpdated);
    };
  }, []);

  const logoSrc = settings.logoBase64 || defaultLogoSrc;
  const stampSrc = settings.stampBase64 || defaultStampSrc;
  const watermarkSrc = settings.watermarkBase64 || logoSrc;

  return (
    <Ctx.Provider value={{ settings, refresh, setSettings, logoSrc, stampSrc, watermarkSrc }}>
      {children}
    </Ctx.Provider>
  );
}

export function useCompanySettings() {
  return useContext(Ctx);
}

