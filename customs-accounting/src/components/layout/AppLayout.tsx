import { Landmark as ChequeRegisterIcon } from "lucide-react";
import { useCallback, useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import {
  LayoutDashboard,
  Globe,
  Users,
  FileText,
  Settings,
  PackageSearch,
  LogOut,
  BookOpen,
  ReceiptText,
  UserCog,
  Trash2,
  Calculator,
  Menu,
  X,
} from "lucide-react";
import { cn, formatDate, dateDirection } from "@/lib/utils";
import { useAuth } from "@/lib/auth-context";
import { useLanguage } from "@/lib/language-context";
import { useCompanySettings } from "@/lib/company-settings-context";
import { useDisplaySettings } from "@/lib/display-settings-context";
import { getRoleLabel } from "@/lib/role-labels";
import { toast } from "@/hooks/use-toast";
import SettingsPanel from "./SettingsPanel";
import { motion, AnimatePresence } from "framer-motion";

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");

interface AppLayoutProps {
  children: React.ReactNode;
}

function authFetch(url: string, options: RequestInit = {}) {
  const token = sessionStorage.getItem("auth_token");
  return fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers ?? {}),
    },
  });
}

export default function AppLayout({ children }: AppLayoutProps) {
  const [location] = useLocation();
  const { user, logout, isDeveloperSupportMode } = useAuth();
  const { t, isRTL, lang, setLang } = useLanguage();
  const { settings, logoSrc } = useCompanySettings();
  const { display } = useDisplaySettings();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [pageZoom, setPageZoom] = useState(1);
  const desktopZoom = window.electronAPI?.adjustAppZoom;
  const [isDarkMode, setIsDarkMode] = useState(() => {
    if (typeof document === "undefined") return false;
    return document.documentElement.classList.contains("dark");
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("sidebar_collapsed") === "true";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem("sidebar_collapsed", String(sidebarCollapsed));
    } catch {}
  }, [sidebarCollapsed]);

  const changePageZoom = useCallback((direction: "in" | "out") => {
    if (desktopZoom) {
      desktopZoom(direction);
      return;
    }
    setPageZoom((zoom) => {
      const next = zoom + (direction === "in" ? 0.1 : -0.1);
      return Math.min(1.3, Math.max(0.8, Number(next.toFixed(1))));
    });
  }, [desktopZoom]);

  useEffect(() => {
    const api = window.electronAPI;
    if (api?.getAppZoom && api.onAppZoomChanged) {
      let receivedUpdate = false;
      const unsubscribe = api.onAppZoomChanged((factor) => {
        receivedUpdate = true;
        setPageZoom(factor);
      });
      void api.getAppZoom().then((factor) => {
        if (!receivedUpdate) setPageZoom(factor);
      }).catch(() => {});
      return () => {
        receivedUpdate = true;
        unsubscribe();
      };
    }

    if (api) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      changePageZoom(event.deltaY < 0 ? "in" : "out");
    };
    window.addEventListener("wheel", handleWheel, { passive: false });
    return () => window.removeEventListener("wheel", handleWheel);
  }, [changePageZoom]);

  const bgLayerStyle: React.CSSProperties = (() => {
    const op = (display.bgOpacity ?? 15) / 100;
    if (display.bgType === "color") {
      return { position: "absolute", inset: 0, backgroundColor: display.bgColor, opacity: op, pointerEvents: "none", zIndex: 0 };
    }
    if (display.bgType === "image" && display.bgImage) {
      return { position: "absolute", inset: 0, backgroundImage: `url(${display.bgImage})`, backgroundSize: "cover", backgroundPosition: "center", opacity: op, pointerEvents: "none", zIndex: 0 };
    }
    return { display: "none" };
  })();

  const isAR = lang === "ar";

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const applySystemTheme = (e: MediaQueryListEvent | MediaQueryList) => {
      if (!localStorage.getItem("theme")) {
        document.documentElement.classList.toggle("dark", e.matches);
      }
      setIsDarkMode(document.documentElement.classList.contains("dark"));
    };
    applySystemTheme(mq);
    mq.addEventListener("change", applySystemTheme);
    const observer = new MutationObserver(() => {
      setIsDarkMode(document.documentElement.classList.contains("dark"));
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      mq.removeEventListener("change", applySystemTheme);
      observer.disconnect();
    };
  }, []);

  const customSidebar = Boolean(display.sidebarCustomHex) || (display.sidebarTone || "original") !== "original";
  const sidebarStyle: React.CSSProperties = isDarkMode && !customSidebar
    ? {
        background: "linear-gradient(180deg, hsl(var(--card)) 0%, hsl(var(--background)) 100%)",
        borderColor: "hsl(var(--border))",
        ["--sb-border" as string]: "hsl(var(--border))",
        ["--sb-foreground" as string]: "hsl(var(--foreground))",
        ["--sb-muted-foreground" as string]: "hsl(var(--muted-foreground))",
        ["--sb-hover-bg" as string]: "hsl(var(--muted) / 0.35)",
        ["--sb-active-bg" as string]: "hsl(var(--muted) / 0.55)",
        ["--sb-active-fg" as string]: "hsl(var(--foreground))",
      }
    : {
        background: "linear-gradient(180deg, var(--sb-from) 0%, var(--sb-to) 100%)",
        borderColor: "var(--sb-border)",
      };

  const isClient = user?.role === "client";
  const clientCanViewStatement = isClient && user?.clientViewPermissions?.canViewStatement !== false;
  const clientCanViewSummary = isClient && user?.clientViewPermissions?.canViewSummary !== false;
  const { data: trashedInvoiceCount = 0 } = useQuery<unknown[], Error, number>({
    queryKey: ["trash-invoices"],
    queryFn: async () => {
      const res = await authFetch(`${API_BASE}/api/trash/invoices`);
      if (!res.ok) throw new Error("Failed to load trash invoice count");
      return res.json();
    },
    select: (items) => items.length,
    enabled: Boolean(user && !isClient && !isDeveloperSupportMode),
    staleTime: 30_000,
  });
  const { data: trashedReceiptCount = 0 } = useQuery<unknown[], Error, number>({
    queryKey: ["trash-receipts"],
    queryFn: async () => {
      const res = await authFetch(`${API_BASE}/api/trash/receipts`);
      if (!res.ok) throw new Error("Failed to load trash receipt count");
      return res.json();
    },
    select: (items) => items.length,
    enabled: Boolean(user && !isClient && !isDeveloperSupportMode),
    staleTime: 30_000,
  });
  const hasTrashCounts = trashedInvoiceCount > 0 || trashedReceiptCount > 0;
  const clientAllowedHrefs = new Set(["/", "/invoices", "/receipts", "/statements", "/customer-ledger"]);
  const navItems = (isDeveloperSupportMode
    ? [
        { name: isAR ? "إدارة المستخدمين" : "User Management", href: "/users-management", icon: UserCog, color: "text-emerald-200" },
        { name: isAR ? "إعدادات البرنامج" : "App Settings", href: "/settings", icon: Settings, color: "text-cyan-200" },
        { name: isAR ? "المطور" : "Developer", href: "/settings/developer", icon: Settings, color: "text-violet-200" },
      ]
    : [
    { name: t("dashboard"), href: "/", icon: LayoutDashboard, color: "text-blue-200" },
    { name: t("invoices"), href: "/invoices", icon: FileText, color: "text-emerald-200" },
    { name: t("receipts"), href: "/receipts", icon: ReceiptText, color: "text-cyan-200" },
    ...(!isClient&&(user?.role==="admin"||(user?.permissions?.canEditInvoices&&user?.permissions?.canEditReceipts))
      ? [{name:isAR?"سجل الشيكات":"Cheque register",href:"/cheque-register",icon:ChequeRegisterIcon,color:"text-amber-200"}] : []),
    ...(!isClient || clientCanViewSummary
      ? [{ name: isClient ? (isAR ? "ملخص العميل المالي" : "Customer Financial Summary") : "customerLedger", href: "/customer-ledger", icon: FileText, color: "text-violet-200" }]
      : []),
    ...(!isClient || clientCanViewStatement
      ? [{ name: isClient ? (isAR ? "كشف الحساب" : "Account Statement") : t("statements"), href: "/statements", icon: BookOpen, color: "text-amber-200" }]
      : []),
    { name: t("templates"), href: "/templates", icon: PackageSearch, color: "text-teal-200" },
    { name: t("clients"), href: "/clients", icon: Users, color: "text-blue-200" },
    ...(user?.role === "admin" || user?.permissions?.canViewAccounting
      ? [{ name: t("accounting"), href: "/accounting", icon: Calculator, color: "text-emerald-200" }]
      : []),
    ...(user?.role === "admin"
      ? [
          { name: t("users"), href: "/users", icon: UserCog, color: "text-cyan-200" },
          { name: isAR ? "إعدادات البرنامج" : "App Settings", href: "/settings", icon: Settings, color: "text-violet-200" },
        ]
      : []),
    { name: t("trash"), href: "/trash", icon: Trash2, color: "text-rose-200" },
  ]).filter((item) => !isClient || clientAllowedHrefs.has(item.href));
  const ledgerNavGroups: string[][] = [["/"],["/invoices","/receipts","/cheque-register","/accounting"],["/customer-ledger","/statements","/clients"],["/templates","/users","/settings"],["/trash"]];
  const ledgerNavOrder = ledgerNavGroups.flat();
  const navRank = (href:string) => {
    const rank = ledgerNavOrder.indexOf(href);
    return rank < 0 ? ledgerNavOrder.length - 1.5 : rank;
  };
  const sidebarLinks = isDeveloperSupportMode ? navItems :
    [...navItems].sort((a,b)=>navRank(a.href)-navRank(b.href));
  const navSection = (href:string) => ledgerNavGroups.findIndex(group=>group.includes(href));
  const needsDivider = (index:number) => !isDeveloperSupportMode && index>0 &&
    navSection(sidebarLinks[index-1].href)!==navSection(sidebarLinks[index].href);


  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const resolvedName = (isAR ? user?.displayNameAr : user?.displayNameEn) || user?.displayName || "";
  const roleLabel = getRoleLabel(user?.role, isAR);
  const initial = resolvedName?.charAt(0) ?? "م";
  const todayStr = formatDate(new Date(), lang, {
    weekday: "long", year: "numeric", month: "long", day: "numeric",
  });
  const isPrintRoute = location.includes("/print");
  const openLedgerInBrowser = window.electronAPI?.openLedgerInBrowser;

  async function handleOpenLedgerInBrowser() {
    try {
      if (await openLedgerInBrowser?.()) return;
    } catch (error) {
      console.error("Failed to open Ledger in the browser", error);
    }
    toast({
      title: isAR ? "تعذّر فتح Ledger في المتصفح" : "Could not open Ledger in the browser",
      variant: "destructive",
    });
  }

  const SidebarContent = ({
    collapsed = false,
    showCollapseButton = false,
  }: {
    collapsed?: boolean;
    showCollapseButton?: boolean;
  }) => (
    <div className="flex flex-col h-full">
      {/* Logo */}
      <div
        className={cn(
          "border-b transition-all duration-200",
          collapsed ? "p-3 flex flex-col items-center gap-3" : "p-5 flex items-center gap-3"
        )}
        style={{ borderColor: "var(--sb-border)" }}
      >
        {showCollapseButton && (
          <button
            type="button"
            onClick={() => setSidebarCollapsed((value) => !value)}
            className={cn(
              "flex h-9 w-9 items-center justify-center rounded-xl font-bold transition-colors",
              !collapsed && (isRTL ? "me-auto" : "ms-auto")
            )}
            style={{ color: "var(--sb-foreground)", background: "var(--sb-hover-bg)" }}
            title={collapsed ? (isAR ? "توسيع القائمة" : "Expand sidebar") : (isAR ? "طي القائمة" : "Collapse sidebar")}
            aria-label={collapsed ? (isAR ? "توسيع القائمة" : "Expand sidebar") : (isAR ? "طي القائمة" : "Collapse sidebar")}
          >
            ☰
          </button>
        )}
        <img
          src={logoSrc}
          alt="شعار الشركة"
          className={cn("flex-shrink-0 object-contain transition-all duration-200", collapsed ? "w-10 h-10" : "w-12 h-12")}
          style={{ filter: "drop-shadow(0 2px 8px hsl(var(--primary) / 0.35))" }}
          onError={(e) => {
            const el = e.currentTarget;
            el.style.display = "none";
          }}
        />
        {!collapsed && <div className="min-w-0">
          <h1 className="font-black text-sm leading-tight truncate" style={{ color: "var(--sb-foreground)" }}>
            {isAR
              ? (settings.nameAr || "").split(" ").slice(0, 2).join(" ")
              : (settings.nameEn || "").split(" ").slice(0, 3).join(" ")}
          </h1>
          <p className="text-[11px] font-medium mt-0.5 truncate" style={{ color: "var(--sb-muted-foreground)" }}>
            {isAR ? settings.subtitleAr : settings.subtitleEn}
          </p>
        </div>}
      </div>

      {/* Nav */}
      <nav className={cn("flex-1 space-y-0.5 overflow-y-auto transition-all duration-200", collapsed ? "p-2" : "p-3")}>
        {sidebarLinks.map((item,index) => {
          const isActive =
            location === item.href ||
            (item.href !== "/" && location.startsWith(item.href));
          const label = t(item.name as any) || item.name;
          return (
            <div key={item.href}>
              {needsDivider(index)&&<div aria-hidden="true" style={{height:1,margin:collapsed?"5px 7px":"5px 12px",backgroundColor:"var(--sb-border)",pointerEvents:"none"}}/>}
              <Link href={item.href} onClick={() => setMobileOpen(false)}>
              <div
                className={cn(
                  "rounded-xl font-medium transition-all duration-200 cursor-pointer group",
                  collapsed ? "flex items-center justify-center px-2 py-2.5" : "px-3 py-2.5",
                  isActive && "nav-active-glow"
                )}
                title={collapsed ? label : undefined}
                style={{
                  background: isActive
                    ? collapsed
                      ? isDarkMode ? "hsl(var(--muted) / 0.45)" : "rgba(255,255,255,0.18)"
                      : "var(--sb-active-bg)"
                    : undefined,
                  color: isActive
                    ? collapsed
                      ? customSidebar ? "var(--sb-foreground)" : isDarkMode ? "hsl(var(--foreground))" : "#ffffff"
                      : "var(--sb-active-fg)"
                    : "var(--sb-muted-foreground)",
                }}
                onMouseEnter={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.background = "var(--sb-hover-bg)";
                    e.currentTarget.style.color = "var(--sb-foreground)";
                  }
                }}
                onMouseLeave={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.background = "";
                    e.currentTarget.style.color = "var(--sb-muted-foreground)";
                  }
                }}
              >
                <div className={cn("flex items-center", collapsed ? "justify-center" : "gap-3")}>
                  <div className={cn(
                    "w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors",
                    isActive && (isDarkMode ? "bg-muted/40" : collapsed ? "bg-white/25" : "bg-primary/15")
                  )}
                    style={{ background: isActive ? undefined : "var(--sb-hover-bg)" }}
                  >
                    <item.icon style={customSidebar ? { color: isActive && !collapsed ? "var(--sb-active-fg)" : "var(--sb-foreground)" } : undefined} className={cn(
                      "w-4 h-4",
                      isActive
                        ? isDarkMode ? "text-foreground" : collapsed ? "text-white" : "text-primary"
                        : isDarkMode ? "text-muted-foreground" : item.color
                    )} />
                  </div>
                  {!collapsed && <span className="text-sm font-semibold">{label}</span>}
                  {!collapsed && item.href === "/trash" && hasTrashCounts && (
                    <div className="ms-auto flex items-center gap-1">
                      {trashedInvoiceCount > 0 && (
                        <span
                          className="flex h-4 min-w-4 items-center justify-center rounded-full bg-muted/30 px-1 text-[10px] font-black leading-none text-foreground"
                          title={isAR ? "فواتير محذوفة" : "Deleted invoices"}
                        >
                          {trashedInvoiceCount}
                        </span>
                      )}
                      {trashedReceiptCount > 0 && (
                        <span
                          className="flex h-4 min-w-4 items-center justify-center rounded-full bg-muted/30 px-1 text-[10px] font-black leading-none text-foreground"
                          title={isAR ? "سندات قبض محذوفة" : "Deleted receipts"}
                        >
                          {trashedReceiptCount}
                        </span>
                      )}
                    </div>
                  )}
                  {isActive && !collapsed && (
                    <motion.div
                      layoutId="activeIndicator"
                      className={`w-1.5 h-1.5 rounded-full bg-primary`}
                    />
                  )}
                </div>
              </div>
            </Link>
            </div>
          );
        })}
      </nav>

      {/* User + Logout */}
      <div className={cn("border-t transition-all duration-200", collapsed ? "p-2" : "p-3")} style={{ borderColor: "var(--sb-border)" }}>
        <div
          className={cn("flex items-center rounded-xl mb-1", collapsed ? "justify-center px-2 py-2.5" : "gap-3 px-3 py-2.5")}
          style={{ background: "var(--sb-hover-bg)" }}
          title={collapsed ? (isAR ? resolvedName : user?.displayNameEn || resolvedName) : undefined}
        >
          <div className="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-primary-foreground font-black text-sm flex-shrink-0 shadow-sm">
            {initial}
          </div>
          {!collapsed && <div className="min-w-0 flex-1">
            <p className="text-sm font-bold truncate" style={{ color: "var(--sb-foreground)" }}>{isAR ? resolvedName : user?.displayNameEn || resolvedName}</p>
            <p className="text-xs font-medium" style={{ color: "var(--sb-muted-foreground)" }}>{roleLabel}</p>
          </div>}
        </div>
        <button
          onClick={logout}
          className={cn(
            "flex w-full items-center rounded-xl font-medium hover:bg-muted/50 hover:text-foreground transition-all duration-200 group",
            collapsed ? "justify-center px-2 py-2.5" : "gap-3 px-3 py-2.5"
          )}
          style={{ color: "var(--sb-muted-foreground)" }}
          title={collapsed ? t("logout") : undefined}
        >
          <div className="w-8 h-8 rounded-lg group-hover:bg-muted/30 flex items-center justify-center flex-shrink-0 transition-colors" style={{ background: "var(--sb-hover-bg)" }}>
            <LogOut className="w-4 h-4" />
          </div>
          {!collapsed && <span className="text-sm font-semibold">{t("logout")}</span>}
        </button>
      </div>
    </div>
  );

  return (
    <div
      className={cn("h-screen overflow-hidden bg-background flex flex-col md:flex-row", !isPrintRoute && "ledger-desktop-ui")}
      dir={isRTL ? "rtl" : "ltr"}
    >
      {/* Desktop Sidebar */}
      <aside
        className={cn(
          "app-sidebar hidden md:flex flex-shrink-0 flex-col print-hidden relative transition-all duration-200",
          sidebarCollapsed ? "w-20" : "w-64",
          isRTL ? "border-l" : "border-r"
        )}
        style={sidebarStyle}
      >
        <SidebarContent collapsed={sidebarCollapsed} showCollapseButton />
      </aside>

      {/* Mobile Sidebar */}
      <AnimatePresence>
        {mobileOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMobileOpen(false)}
              className="fixed inset-0 bg-background/70 z-40 md:hidden"
            />
            <motion.aside
              initial={{ x: isRTL ? "100%" : "-100%" }}
              animate={{ x: 0 }}
              exit={{ x: isRTL ? "100%" : "-100%" }}
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              className={cn(
                "fixed top-0 z-50 w-72 h-full flex flex-col md:hidden print-hidden",
                isRTL ? "right-0" : "left-0"
              )}
              style={sidebarStyle}
            >
              <button
                onClick={() => setMobileOpen(false)}
                className={cn(
                  "absolute top-4 p-2 transition-colors z-50",
                  isRTL ? "left-4" : "right-4"
                )}
                style={{ color: "var(--sb-muted-foreground)" }}
              >
                <X className="w-5 h-5" />
              </button>
              <SidebarContent />
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* Main Content */}
      <main className="flex-1 flex flex-col overflow-hidden relative">
        {/* App background layer */}
        <div className="pointer-events-none absolute inset-0" style={bgLayerStyle} />

        {/* Top Header */}
        <header className="h-14 flex items-center justify-between px-4 sm:px-6 bg-card border-b border-border/60 print-hidden sticky top-0 z-30 shadow-sm relative">
          <div className="flex items-center gap-3">
            {/* Mobile menu button */}
            <button
              onClick={() => setMobileOpen(true)}
              className="md:hidden p-2 rounded-lg text-muted-foreground hover:bg-muted transition-colors"
            >
              <Menu className="w-5 h-5" />
            </button>
            {/* Date */}
            <span className="text-xs text-muted-foreground font-medium hidden sm:block"><bdi dir={dateDirection(lang)}>{todayStr}</bdi></span>
          </div>
          <div className="flex items-center gap-2">
            {openLedgerInBrowser && !isPrintRoute && (
              <button
                type="button"
                onClick={handleOpenLedgerInBrowser}
                className="flex items-center gap-1.5 rounded-xl border border-border bg-background/80 px-2 py-1 text-xs shadow-sm hover:bg-muted"
              >
                <Globe className="h-4 w-4" aria-hidden="true" />
                {isAR ? "فتح الموقع" : "Open in browser"}
              </button>
            )}
            {/* Language toggle */}
            <button
              onClick={() => setLang(lang === "ar" ? "en" : "ar")}
              className="flex items-center gap-1 px-2 py-1 rounded-xl border border-border bg-background/80 shadow-sm text-xs"
              title={lang === "ar" ? "Switch to English" : "التبديل إلى العربية"}
            >
              <span className={cn("transition-all", lang === "en" && "text-primary font-extrabold")}>EN</span>
              <span className="text-muted-foreground/50 mx-0.5">|</span>
              <span className={cn("transition-all", lang === "ar" && "text-primary font-extrabold")}>عربي</span>
            </button>

              {/* Page Zoom Control */}
                <div className="flex items-center gap-1 rounded-xl border border-border bg-background/80 px-1 py-0.5 text-xs font-bold shadow-sm">
                <button
                  type="button"
                  onClick={() => changePageZoom("out")}
                  className="w-5 h-5 rounded-lg hover:bg-muted"
                >
                  -
                </button>

                <span className="min-w-[42px] text-center text-muted-foreground">
                  {Math.round(pageZoom * 100)}%
                </span>

                <button
                  type="button"
                  onClick={() => changePageZoom("in")}
                  className="w-5 h-5 rounded-lg hover:bg-muted"
                >
                  +
                </button>
              </div>

           {/* Settings */}
            <div className="relative">
              <button
                onClick={() => setSettingsOpen((o) => !o)}
                className={cn(
                  "p-2 rounded-xl transition-all",
                  settingsOpen
                    ? "bg-primary/10 text-primary shadow-sm"
                    : "text-muted-foreground hover:bg-muted"
                )}
                title={t("settings")}
              >
                <Settings className={cn("w-5 h-5 transition-transform duration-300", settingsOpen && "rotate-90")} />
              </button>

              {settingsOpen && <SettingsPanel onClose={() => setSettingsOpen(false)} />}
            </div>

            {/* Avatar */}
            <div className="relative">
              <button
                onClick={() => setUserMenuOpen(!userMenuOpen)}
                className="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-primary-foreground font-semibold"
              >
                {initial}
              </button>

              {userMenuOpen && (
                <div
                    className={cn(
                      "absolute top-10 bg-card rounded-xl shadow-xl border border-border p-4 min-w-[220px] z-[9999]",
                      isRTL ? "left-2" : "right-0"
                    )}
                  >
                  <p className="text-sm font-semibold text-foreground">
                    {isAR ? resolvedName : user?.displayNameEn || resolvedName}
                  </p>
                  <p className="text-xs text-muted-foreground mb-2">
                    {roleLabel}
                  </p>

                  <button
                    onClick={logout}
                    className="w-full flex items-center gap-2 mt-2 text-sm text-muted-foreground hover:text-foreground"
                  >
                    <LogOut className="w-4 h-4" />
                    {t("logout")}
                  </button>
                </div>
              )}
            </div>
          </div>
          </header>

        {/* Page content */}
        <div
            className="flex-1 overflow-y-auto main-bg-pattern"
            style={desktopZoom ? undefined : { zoom: pageZoom }}
          >
          <div className="min-h-full">
            <div
              className={cn(
                "min-h-full",
                isPrintRoute
                  ? "mx-auto max-w-7xl p-4 sm:p-6 lg:p-8"
                  : "ledger-page-content w-full max-w-none px-3 py-3 sm:px-4 sm:py-4 lg:px-4"
              )}
            >
              {children}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
