
import { accountingAmounts } from "@/lib/accounting-profit";
import { useCheques, todayQatar } from "@/pages/receipts/cheques";
import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { Link } from "wouter";
import { accountingBalanceCents, invoiceBalancesQuery, walletBalancesQuery } from "@/lib/dashboard-balances";
import {
  useListReceipts, useListInvoices,
  useListClients,
} from "@workspace/api-client-react";
import { formatCurrency, formatDate, arabicNums, dateDirection } from "@/lib/utils";
import {
  FileText, Users, DollarSign, AlertCircle, ArrowLeft, ArrowRight, TrendingUp, Eye, EyeOff,
  BookOpen, Database, RefreshCw, Clock, Wallet,
} from "lucide-react";
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
} from "recharts";
import { useLanguage } from "@/lib/language-context";
import { useAuth } from "@/lib/auth-context";
import { useCompanySettings } from "@/lib/company-settings-context";

interface AccountingRow {
  driverName?: string | null;
  Notes?: string | null;
  invoiceNumber?: string;
  clientName?: string;
  id: number;
  status: string;
  subtotal: number;
  payments: number;
  transportation: number;
  labor: number;
  otherExpenses: number;
  transportationPaid: boolean;
  laborPaid: boolean;
  otherExpensesPaid: boolean;
}

type SystemStatus = {
  connections: { local: boolean; online: boolean; internal: boolean; onlineConfigured: boolean; internalConfigured: boolean; onlineEnabled: boolean; internalEnabled: boolean };
  sync: { autoSync: boolean; internalAutoSync: boolean; status: string; lastSync: string | null; pending: number; failed: number; serverTime: number; nextRunAt: number | null; manualAvailableAt: number | null; timing: string; intervalMinutes: number; scheduleEnabled: boolean };
};

type LiveSyncStatus = {
  online: SystemStatus["sync"];
  internal: Omit<SystemStatus["sync"], "failed" | "internalAutoSync"> & { lastError: string | null };
  connections: { onlineEnabled: boolean; internalEnabled: boolean };
  permissions: { online: boolean; internal: boolean };
};

const API_BASE = (
  import.meta.env.VITE_API_BASE_URL || "http://localhost:3000"
).replace(/\/$/, "");

function getToken() {
  return sessionStorage.getItem("auth_token");
}

async function fetchAccounting(): Promise<AccountingRow[]> {
  const res = await fetch(`${API_BASE}/api/accounting`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });

  if (!res.ok) throw new Error("Failed to fetch accounting");

  return res.json();
}

async function fetchSystemStatus(): Promise<SystemStatus> {
  const res = await fetch(`${API_BASE}/api/dashboard/system-status`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) throw new Error("Failed to load system status");
  return res.json();
}

async function fetchSyncStatus(): Promise<LiveSyncStatus> {
  const res = await fetch(`${API_BASE}/api/dashboard/sync-status`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) throw new Error("Failed to load sync status");
  return res.json();
}
async function requestOnlineSync(target: "online" | "internal"): Promise<void> {
  const res = await fetch(`${API_BASE}/api/dashboard/${target === "online" ? "sync" : "internal-sync"}/run-once`, {
    method: "POST", headers: { Authorization: `Bearer ${getToken()}` },
  });
  const result = await res.json();
  if (!res.ok || !result.ok) throw new Error(result.message || result.error || "Sync failed");
}

// Only the sync controls need a one-second update while a cooldown is active.
function SyncCountdown({ deadline, children }: {
  deadline: number;
  children: (seconds: number) => React.ReactElement;
}) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (deadline <= Date.now()) return;
    const timer = window.setInterval(() => {
      if (Date.now() >= deadline) window.clearInterval(timer);
      tick(n => n + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [deadline]);
  return children(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
}

function formatCountdown(seconds: number) {
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

export default function Dashboard() {
  const { t, lang, currencySymbol } = useLanguage();
  const isAR = lang === "ar";
  const { user, can } = useAuth();
  const { settings, logoSrc } = useCompanySettings();
  const { data: invoices, isLoading: loadingInvoices } = useListInvoices();
  const { data: clients } = useListClients();
  const { data: accountingRows = [], isSuccess: accountReady } = useQuery({
    queryKey: ["accounting"],
    queryFn: fetchAccounting,
    enabled:
      !!user &&
      user.role !== "client" &&
      (user.role === "admin" || can("canViewAccounting")),
  });
  const { data: systemStatus, isError: systemStatusError } = useQuery({
    queryKey: ["dashboard-system-status"],
    queryFn: fetchSystemStatus,
    enabled: !!user,
    refetchInterval: 60_000,
  });
  const queryClient = useQueryClient();
  const { data: liveSync, dataUpdatedAt: syncReceivedAt, isError: syncStatusError } = useQuery({
    queryKey: ["dashboard-sync-status"], queryFn: fetchSyncStatus,
    enabled: !!user, refetchInterval: 5000,
  });
  const [syncMessage, setSyncMessage] = useState("");
  const manualSync = useMutation({
    mutationFn: requestOnlineSync,
    onMutate: () => setSyncMessage(""),
    onSuccess: () => setSyncMessage(isAR ? "تمت المزامنة بنجاح" : "Sync completed"),
    onError: (error: Error) => setSyncMessage(error.message),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["dashboard-sync-status"] });
      void queryClient.invalidateQueries({ queryKey: ["dashboard-system-status"] });
      void queryClient.invalidateQueries({ queryKey: ["accounting"] });
      void queryClient.invalidateQueries({ predicate: query => {
        const key = JSON.stringify(query.queryKey).toLowerCase();
        return key.includes("invoice") || key.includes("receipt") || key.includes("client");
      } });
    },
  });
  const syncRunning = manualSync.isPending || liveSync?.online.status === "running" || liveSync?.internal.status === "running";
  const enabledConnections = liveSync?.connections ?? systemStatus?.connections;
  const syncTargets = (["online", "internal"] as const).filter(target =>
    target === "online" ? enabledConnections?.onlineEnabled : enabledConnections?.internalEnabled
  );
  const [showAmounts, setShowAmounts] = useState(false);
  const [selected,setSelected] = useState(-1);
  const [pin,setPin] = useState(false);
  const toggleDetails = (id:number) => {
    if (id===selected || id<0) { setSelected(-1); setPin(false); }
    else setSelected(id);
  };
  const invoiceBalances = useQuery({
    ...invoiceBalancesQuery(user?.id),
    enabled: !!user && (showAmounts || [0,1,2,3].includes(selected)),
    refetchInterval: 60_000,
  });
  const walletBalance = useQuery({
    ...walletBalancesQuery(user?.id),
    enabled: !!user && (showAmounts || selected===4),
    refetchInterval: 60_000,
  });
  const balanceValue = (amount: number | undefined, failed: boolean) =>
    failed ? (isAR ? "تعذّر التحميل" : "Unavailable")
      : amount === undefined ? "—"
      : formatCurrency(amount, currencySymbol, lang);

  const [isDarkMode, setIsDarkMode] = useState(() =>
    document.documentElement.classList.contains("dark")
  );

  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      setIsDarkMode(root.classList.contains("dark"));
    });

    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  const hidden = <span className="tracking-widest opacity-35 font-mono">••••••</span>;

  const balances = invoiceBalances.data;
  const paidByInvoice = new Map(balances?.map(({ id, paidCents }) => [id, paidCents]));
  const outstanding = balances?.filter(invoice => invoice.outstanding);
  const overdue = balances?.filter(invoice => invoice.overdue);
  const partiallyPaid = balances?.filter(invoice => invoice.partiallyPaid);
  const remainingTotal = (rows: typeof balances) =>
    rows?.reduce((sum, invoice) => sum + Math.round(invoice.remaining * 100), 0);
  const partialRemaining = remainingTotal(partiallyPaid);
  const partialPaid = partiallyPaid?.reduce((sum, invoice) => sum + invoice.paidCents, 0);
  const accountingTotal = (field: Parameters<typeof accountingBalanceCents>[1]) =>
    accountingRows.reduce((sum, row) => sum + accountingBalanceCents(row, field, paidByInvoice.get(row.id)), 0) / 100;
  const canViewAccounting = user?.role !== "client" && (user?.role === "admin" || can("canViewAccounting"));

  // The invoice list uses descending local IDs; createdAt can be empty after imports.
  const recentInvoices = [...(invoices ?? [])]
    .sort((a, b) => Number(b.id) - Number(a.id))
    .slice(0, 5);

  const chartData = Array.from(
    (invoices ?? []).reduce((months, inv) => {
      if (inv.status === "cancelled") return months;
      const match = /^(\d{4})-(0[1-9]|1[0-2])(?:-\d{2})?/.exec(inv.issueDate ?? "");
      if (!match) return months;
      const key = `${match[1]}-${match[2]}`;
      months.set(key, (months.get(key) ?? 0) + 1);
      return months;
    }, new Map<string, number>()),
    ([key, total]) => {
      const [year, month] = key.split("-").map(Number);
      return {
        key,
        name: new Date(year, month - 1, 1).toLocaleString(lang === "ar" ? "ar-EG" : "en-US", { month: "short" }),
        total,
      };
    },
  ).sort((a, b) => a.key.localeCompare(b.key)).slice(-6);

  const greeting = () => {
    const h = new Date().getHours();
    if (lang === "ar") {
      if (h < 12) return "صباح الخير";
      if (h < 17) return "مساء الخير";
      return "مساء النور";
    } else {
      if (h < 12) return "Good morning";
      if (h < 17) return "Good afternoon";
      return "Good evening";
    }
  };

  const stats = [
    {
      title: t("outstanding"),
      value: balanceValue(outstanding && (remainingTotal(outstanding) ?? 0) / 100, invoiceBalances.isError),
      href: "/invoices/dashboard/outstanding",
      icon: AlertCircle,
      color: "bg-primary/70",
      bg: "bg-primary/10 dark:bg-primary/20",
      iconColor: "text-primary",
      border: "border-border",
    },
    {
      title: t("payments"),
      value: balanceValue(balances && accountingTotal("payments"), invoiceBalances.isError),
      href: canViewAccounting ? "/accounting/dashboard/payments" : undefined,
      icon: DollarSign,
      color: "bg-primary/70",
      bg: "bg-blue-50 dark:bg-blue-950/30",
      iconColor: "text-blue-600 dark:text-blue-400",
      border: "border-border",
    },
    {
      title: isAR ? "متأخرات العملاء" : "Overdue Receivables",
      value: balanceValue(overdue && (remainingTotal(overdue) ?? 0) / 100, invoiceBalances.isError),
      href: "/invoices/dashboard/overdue",
      icon: Clock,
      color: "bg-primary/70",
      bg: "bg-violet-50 dark:bg-violet-950/30",
      iconColor: "text-violet-600 dark:text-violet-400",
      border: "border-border",
    },
    {
      title: isAR ? "مسدّدة جزئيًا" : "Partially Paid",
      value: balanceValue(partialRemaining === undefined ? undefined : partialRemaining / 100, invoiceBalances.isError),
      detail: !invoiceBalances.isError && partiallyPaid && partialPaid !== undefined
        ? `${isAR ? "المسدّد" : "Paid"} ${formatCurrency(partialPaid / 100, currencySymbol, lang)} · ${arabicNums(partiallyPaid.length, lang)} ${isAR ? "فاتورة" : "invoices"}`
        : undefined,
      href: "/invoices/dashboard/partial",
      icon: FileText,
      color: "bg-primary/70",
      bg: "bg-indigo-50 dark:bg-indigo-950/30",
      iconColor: "text-indigo-600 dark:text-indigo-400",
      border: "border-border",
    },
    {
      title: isAR ? "رصيد العملاء غير الموزّع" : "Unallocated Client Credit",
      value: balanceValue(walletBalance.data && walletBalance.data.totalCents / 100, walletBalance.isError),
      href: "/receipts/dashboard/unallocated",
      icon: Wallet,
      color: "bg-primary/70",
      bg: "bg-emerald-50 dark:bg-emerald-950/30",
      iconColor: "text-emerald-600 dark:text-emerald-400",
      border: "border-border",
    },
    {
      title: t("unpaidTransportation"),
      value: formatCurrency(accountingTotal("transportation"), currencySymbol, lang),
      href: canViewAccounting ? "/accounting/dashboard/transportation" : undefined,
      icon: TrendingUp,
      color: "bg-primary/70",
      bg: "bg-amber-50 dark:bg-amber-950/30",
      iconColor: "text-amber-600 dark:text-amber-400",
      border: "border-border",
    },
    {
      title: t("unpaidLabor"),
      value: formatCurrency(accountingTotal("labor"), currencySymbol, lang),
      href: canViewAccounting ? "/accounting/dashboard/labor" : undefined,
      icon: Users,
      color: "bg-primary/70",
      bg: "bg-cyan-50 dark:bg-cyan-950/30",
      iconColor: "text-cyan-600 dark:text-cyan-400",
      border: "border-border",
    },
    {
      title: t("unpaidOtherExpenses"),
      value: formatCurrency(accountingTotal("otherExpenses"), currencySymbol, lang),
      href: canViewAccounting ? "/accounting/dashboard/otherExpenses" : undefined,
      icon: FileText,
      color: "bg-primary/70",
      bg: "bg-rose-50 dark:bg-rose-950/30",
      iconColor: "text-rose-600 dark:text-rose-400",
      border: "border-border",
    },
    {
      title: t("invoiceCount"),
      href: "/invoices/dashboard/all",
      value: arabicNums(invoices?.length ?? 0, lang),
      icon: FileText,
      color: "bg-primary/70",
      bg: "bg-indigo-50 dark:bg-indigo-950/30",
      iconColor: "text-violet-600 dark:text-violet-400",
      border: "border-border",
    },
    {
      title: t("totalClients"),
      href: "/clients",
      value: arabicNums(clients?.length ?? 0, lang),
      icon: Users,
      color: "bg-primary/70",
      bg: "bg-teal-50 dark:bg-teal-950/30",
      iconColor: "text-teal-600 dark:text-teal-400",
      border: "border-border",
    },
  ];

  const cheques = useCheques();
  const receipts = useListReceipts();
  const today = todayQatar();

  const tr = (ar:string,en:string) => isAR ? ar : en;
  const prefKey = "ledger.dashboard.cards.v1." + user?.id;
  type Prefs = { order:number[]; off:number[] };
  const defaults:Prefs = { order:Array.from({length:18},(_,i)=>i), off:[] };
  const [prefs,setPrefs] = useState<Prefs>(() => {
    try {
      const p = JSON.parse(localStorage.getItem(prefKey) || "null");
      if (Array.isArray(p?.off) && Array.isArray(p.order) && p.order.length===18 && defaults.order.every(i=>p.order.includes(i))) return p;
    } catch {}
    return defaults;
  });
  function saveCards(p:Prefs) {
    setPrefs(p);
    try {localStorage.setItem(prefKey,JSON.stringify(p))} catch {}
  }
  const [editing,setEditing] = useState(false);

  const [from,setFrom] = useState("");
  const [to,setTo] = useState("");
  const inRange = (day:string) => day >= (from||today) && day <= (to||today);
  type Entry = {label:string; cents:number; href:string; costRow?:AccountingRow};
  const entries:Record<number,Entry[]|undefined> = {};
  const ledgerOpenCheques = (() => {
    if(cheques.isError || !cheques.data)return undefined;
    const unique=new Map<string,{due:string;entry:Entry;allocated:number}>();
    for(const row of cheques.data){
      if(!["held","pending"].includes(row.state)||row.removed!=null)continue;
      const key=JSON.stringify([row.clientId,row.bank.toLowerCase(),row.serial.toLowerCase()]);
      const total=row.totalCents??row.cents;
      if(!Number.isSafeInteger(total)||total<=0||!Number.isSafeInteger(row.cents)||row.cents<=0)return undefined;
      const current=unique.get(key);
      if(current){
        if(current.due!==row.due||current.entry.cents!==total)return undefined;
        current.allocated+=row.cents;
      }else{
        unique.set(key,{due:row.due,allocated:row.cents,entry:{
          label:[row.client,row.bank,row.serial,row.due].join(" · "),cents:total,href:"/cheque-register"
        }});
      }
    }
    const all=Array.from(unique.values());
    if(all.some(g=>g.allocated>g.entry.cents))return undefined;
    return all.sort((a,b)=>a.due.localeCompare(b.due));
  })();
  entries[6]=ledgerOpenCheques?.filter(g=>g.due===today).map(g=>g.entry);
  entries[7]=ledgerOpenCheques?.filter(g=>!!g.due&&g.due<today).map(g=>g.entry);
  entries[8]=ledgerOpenCheques?.map(g=>g.entry);
  entries[5]=canViewAccounting && accountReady ? accountingRows.filter(r=>r.status==="draft").map(r=>({
    label:invoices?.find(i=>i.id===r.id)?.invoiceNumber || "#"+r.id, cents:accountingAmounts(r,r).expected,href:"/invoices/"+r.id+"/edit"
  })) : undefined;
  entries[12]=receipts.isError ? undefined : receipts.data?.filter(r=>{
    const row=r as typeof r & {status?:string;receiptDate?:string;receivedAt?:string};
    return row.status==="issued" && inRange(String(row.receiptDate||row.receivedAt||"").slice(0,10));
  }).map(r=>({label:String(r.receiptNumber), cents:Math.round(Number(r.amount)*100),href:"/receipts/"+r.id+"/edit"}));
  entries[13]=invoices?.filter(i=>(i.status==="issued"||i.status==="paid") && inRange(String(i.issueDate).slice(0,10)))
    .map(i=>({label:i.invoiceNumber+" · "+i.clientName,cents:Math.round(Number(i.total)*100),href:"/invoices/"+i.id+"/edit"}));
  const amountText = (n:number)=>formatCurrency(n/100,currencySymbol,lang);
  function extra(id:number,title:string,icon:typeof FileText,bg:string,iconColor:string,color:string) {
    const rows=entries[id];
    return {title,icon,bg,iconColor,color,border:"border-border",href:id===8?"/cheque-register":undefined,
      value:rows ? amountText(rows.reduce((n,r)=>n+r.cents,0)) : "—",
      detail:rows ? tr("العدد ","Count ")+arabicNums(rows.length,lang):undefined};
  }
  const period=!!(from||to);
  const cards=[
    ...stats.slice(0,5),
    extra(5,tr("المستحقات المتوقعة","Expected receivables"),TrendingUp,"bg-indigo-500/10","text-indigo-500","bg-indigo-500"),
    extra(6,tr("شيكات مستحقة اليوم","Cheques due today"),Wallet,"bg-amber-500/10","text-amber-600","bg-amber-500"),
    extra(7,tr("شيكات متأخرة","Overdue cheques"),AlertCircle,entries[7]?.length?"bg-red-500/15":"bg-muted","text-red-500",entries[7]?.length?"bg-red-500":"bg-muted"),
    extra(8,tr("شيكات مستلمة غير محصّلة","Uncollected cheques"),Clock,"bg-yellow-500/10","text-yellow-600","bg-yellow-500"),
    ...stats.slice(5,8),
    extra(12,period?tr("تحصيلات الفترة","Period collections"):tr("تحصيلات اليوم","Today's collections"),DollarSign,"bg-emerald-500/10","text-emerald-600","bg-emerald-500"),
    extra(13,period?tr("فواتير الفترة","Period invoices"):tr("فواتير اليوم","Today's invoices"),FileText,"bg-blue-500/10","text-blue-500","bg-blue-500"),
    ...stats.slice(8)
  ];
  const names=[...cards.map(c=>c.title),tr("حالة الاتصال","Connections"),tr("المزامنة","Sync")];
  const available=(i:number)=>!(i===5 && !canViewAccounting) && !(i>=6 && i<=8 && !(user && user.role!=="client" && (user.role==="admin" || (can("canEditInvoices") && can("canEditReceipts")))));
  const visible=(i:number)=>available(i)&&!prefs.off.includes(i);
  const selectedCard = cards[selected];
  const canExpand = (id:number) => visible(id) && (canViewAccounting || ![1,5,9,10,11].includes(id));
  const rowsForCard = ():Entry[] | undefined => {
    if (selected<0 || !canExpand(selected)) return;
    const bill = (id:number,cents:number):Entry => {
      const inv=invoiceIndex.get(id);
      return {label:inv ? [inv.invoiceNumber,inv.clientName].filter(Boolean).join(" · ") : "#"+id,
        href:"/invoices/"+id+"/edit",cents};
    };
    if (selected===15) return clients?.map(c=>({label:c.name,href:"/clients/"+c.id,cents:0}));
    if (selected===4) {
      const numbers=new Map(receipts.data?.map(r=>[r.id,r.receiptNumber] as const));
      return walletBalance.data?.receipts.filter(r=>r.availableCents>0).map(r=>({
        label:String(numbers.get(r.id) || "#"+r.id),href:"/receipts/"+r.id+"/edit",cents:r.availableCents}));
    }
    if (![0,1,2,3,9,10,11,14].includes(selected)) return entries[selected];
    const invoiceIndex=new Map(invoices?.map(i=>[i.id,i] as const));
    if (selected===14) return invoices?.map(i=>bill(i.id,0));
    if ([0,2,3].includes(selected)) {
      const list=selected===0?outstanding:selected===2?overdue:partiallyPaid;
      return list?.map(r=>bill(r.id,Math.round(r.remaining*100)));
    }
    if (!accountReady || (selected===1 && !balances)) return;
    const field=selected===1?"payments":selected===9?"transportation":selected===10?"labor":"otherExpenses";
    return accountingRows.map(r=>({...bill(r.id,accountingBalanceCents(r,field,paidByInvoice.get(r.id))),costRow:r})).filter(r=>r.cents!==0);
  };
  const detailRows=rowsForCard();
  const costColumns = [
    {id:9, field:"transportation", paid:"transportationPaid", title:tr("النقليات","Transport"), tone:"bg-amber-500/10"},
    {id:10, field:"labor", paid:"laborPaid", title:tr("العمال","Labor"), tone:"bg-cyan-500/10"},
    {id:11, field:"otherExpenses", paid:"otherExpensesPaid", title:tr("مصروفات أخرى","Other expenses"), tone:"bg-rose-500/10"},
  ] as const;
  const costDetails = (list:Entry[]) => (
    <div className="ledger-cost-grid">
      <style>{`
        .ledger-cost-grid table { width:100%; min-width:960px; border-collapse:separate; border-spacing:0; font-size:13px; line-height:1.45; }
        .ledger-cost-grid :is(th,td) { padding:10px 12px; text-align:center; vertical-align:middle; border-bottom:1px solid hsl(var(--border)); }
        .ledger-cost-grid th { position:sticky; top:0; z-index:1; background:hsl(var(--card)); box-shadow:inset 0 -2px #94a3b833; font-weight:600; white-space:nowrap; }
        .ledger-cost-grid :is(th,td)+:is(th,td) { border-inline-start:1px solid #94a3b824; }
        .ledger-cost-grid tr:nth-child(even) { background:#94a3b80b; }
        .ledger-cost-grid tbody tr:hover { background:#0d948510; }
        .ledger-cost-grid .party { text-align:start; min-width:165px; width:22%; overflow-wrap:anywhere; }
        .ledger-cost-grid .driver { min-width:100px; width:12%; overflow-wrap:anywhere; }
        .ledger-cost-grid .note { min-width:135px; width:21%; white-space:pre-wrap; overflow-wrap:anywhere; }
        .ledger-cost-grid .money { min-width:130px; white-space:nowrap; font-variant-numeric:tabular-nums; }
        .ledger-cost-grid th.current { box-shadow:inset 0 -3px var(--cost-accent); }
        .ledger-cost-grid td.current { background:color-mix(in srgb,var(--cost-accent) 7%,transparent); font-weight:700; }
        .ledger-cost-grid .value { display:inline-flex; align-items:center; justify-content:center; gap:7px; vertical-align:middle; }
        .ledger-cost-grid .mark { display:inline-grid; place-items:center; flex:none; width:19px; height:19px; border-radius:50%; }
        .ledger-cost-grid a { display:block; text-align:inherit; }
      `}</style>
      <table style={{"--cost-accent":selected===9?"#d97706":selected===10?"#0891b2":"#e11d48"} as import("react").CSSProperties}>
        <thead><tr>
          <th scope="col">{tr("رقم الفاتورة","Invoice no.")}</th>
          <th scope="col" className="party">{tr("اسم العميل","Client")}</th>
          <th scope="col" className="driver">{tr("اسم السائق","Driver")}</th>
          <th scope="col" className="note">{tr("الملاحظات","Notes")}</th>
          {costColumns.map(c=><th scope="col" key={c.id} className={selected===c.id?"money current":"money"}>{c.title}</th>)}
        </tr></thead>
        <tbody>{list.map(entry=>{
          const row=entry.costRow;
          if(!row) return null;
          const [number,...client]=entry.label.split(" · ");
          const costNumber=String(row.invoiceNumber || number).trim();
          const costClient=String(row.clientName || client.join(" · ")).trim();
          const data=row as unknown as Record<string,unknown>;
          const costPlace=String(data.Notes || data.unloadLocation || "").trim();
          function openCost(kind:"invoice"|"client"|"driver"|"place", value:string){
            const target={kind,value,at:Date.now()};
            Object.assign(window,{ledgerCostTarget:target});
            window.setTimeout(()=>{
              const w=window as Window & {ledgerCostTarget?:typeof target};
              if(w.ledgerCostTarget===target) delete w.ledgerCostTarget;
            },15000);
          }
          return <tr key={row.id}>
            <td className="whitespace-nowrap">
              {costNumber && costNumber!=="—" ? <Link href="/accounting" onClick={(e) => { if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) openCost("invoice", costNumber); }} className="font-semibold text-primary hover:underline"><bdi dir="ltr">{row.invoiceNumber || number}</bdi></Link> : "—"}
            </td>
            <td className="party font-medium">
              {costClient && costClient!=="—" ? <Link href="/accounting" onClick={(e) => { if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) openCost("client", costClient); }} className="hover:text-primary hover:underline"><bdi>{row.clientName || client.join(" · ") || "—"}</bdi></Link> : "—"}
            </td>
            <td className="driver">{row.driverName?.trim() ? <Link href="/accounting" onClick={()=>openCost("driver",String(row.driverName).trim())} className="hover:text-primary hover:underline"><bdi>{row.driverName.trim()}</bdi></Link> : "—"}</td>
            <td className="note">
              {costPlace && <Link href="/accounting" className="block hover:text-primary hover:underline" onClick={()=>openCost("place",costPlace)}><bdi>{costPlace}</bdi></Link>}
              {!costPlace && "—"}
            </td>
            {costColumns.map(c=>{
              const cents=selected===c.id?entry.cents:Math.round(Number(row[c.field] || 0)*100);
              const paid=row[c.paid];
              const status=paid?tr("مسدد","Paid"):tr("غير مسدد","Unpaid");
              return <td key={c.id} className={selected===c.id?"money current":"money"}>
                {!showAmounts?hidden:!cents?<span className="text-muted-foreground">—</span>:
                  <span className="value">
                    <bdi>{amountText(cents)}</bdi>
                    <span role="img" title={status} aria-label={status} className={"mark "+(paid?"bg-emerald-500/15 text-emerald-700 dark:text-emerald-400":"bg-red-500/10 text-red-600 dark:text-red-400")}>
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d={paid?"M2.5 8.5 6 12 13.5 4":"M4 4 12 12 M12 4 4 12"}/>
                      </svg>
                    </span>
                  </span>}
              </td>;
            })}
          </tr>;
        })}</tbody>
      </table>
    </div>
  );
  const monetary=selected<14;
  const detailError=([0,1,2,3].includes(selected)&&invoiceBalances.isError) ||
    (selected===4&&walletBalance.isError) || ([6,7,8].includes(selected)&&cheques.isError) ||
    (selected===12&&receipts.isError);
  const overviewHref=selectedCard?.href || ([6,7,8].includes(selected)?"/receipts/dashboard/cheques":undefined);
  const detailsButton=(id:number)=><button type="button" aria-expanded={selected===id}
    className="text-xs rounded-md px-2 py-1 text-primary hover:bg-primary/10 focus-visible:ring-2"
    onClick={()=>toggleDetails(id)}>{selected===id?tr("إغلاق","Close"):tr("التفاصيل","Details")}</button>;
  function moveCard(i:number,j:number){
    if(!prefs.order.includes(i)||!prefs.order.includes(j))return;
    const order=prefs.order.filter(n=>n!==i);
    order.splice(prefs.order.indexOf(j),0,i);
    saveCards({...prefs,order});
  }

  const container = {
    hidden: {},
    show: { transition: { staggerChildren: 0.07 } },
  };
  const item = {
    hidden: { opacity: 0, y: 16 },
    show: { opacity: 1, y: 0, transition: { duration: 0.35 } },
  };
  const handleOpenProjectGuide = async () => {
    const api = (window as any).electronAPI;
    if (!api?.openExternalFile) return;

    const result = await api.openExternalFile("docs/project-guide.pdf");
    if (!result?.success) {
      console.error("Failed to open project guide:", result?.error || result);
    }
  };

  return (
    <motion.div
      variants={container} initial="hidden" animate="show"
      className="space-y-3 [container-type:inline-size]"
    >
      <style>{`
        .dashboard-detail-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.5rem; }
        @container (min-width: 850px) {
          .dashboard-detail-grid { grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); }
        }
      `}</style>
      {/* Welcome Banner */}
      <motion.div
        variants={item}
        className="relative overflow-hidden rounded-3xl border border-white/10 bg-card shadow-sm dark:border-border" style={{ background: isDarkMode ? "hsl(var(--card))" : "linear-gradient(135deg, var(--sb-from) 0%, var(--sb-to) 100%)" }}
      >
        {/* Decorative circles */}
        <div className="absolute top-[-60px] right-[-60px] w-[220px] h-[220px] rounded-full opacity-15"
          style={{ background: "radial-gradient(circle, rgba(255,255,255,0.7), transparent)" }} />
        <div className="absolute bottom-[-40px] left-[20%] w-[160px] h-[160px] rounded-full opacity-10"
          style={{ background: "radial-gradient(circle, rgba(255,255,255,0.55), transparent)" }} />

        <div className="relative z-10 flex items-center gap-4 p-4 sm:p-5">
          {/* Logo */}
          <img
            src={logoSrc}
            alt="شعار الشركة"
            className="w-16 h-16 sm:w-24 sm:h-24 flex-shrink-0 object-contain drop-shadow-2xl"
            style={{ filter: "drop-shadow(0 0 20px rgba(255,255,255,0.24))" }}
            onError={(e) => {
              const el = e.currentTarget;
              el.style.display = "none";
              const fallback = document.createElement("div");
              fallback.className = "w-20 h-20 rounded-2xl bg-white/15 dark:bg-muted/30 flex items-center justify-center";
              fallback.innerHTML = '<span class="text-4xl font-black text-white dark:text-foreground">ح</span>';
              el.parentElement!.prepend(fallback);
            }}
          />
          <div>
            <p className="text-white/80 dark:text-muted-foreground text-sm font-semibold mb-0.5">{greeting()}{lang === "ar" ? "،" : ","}</p>
            <h1 className="text-2xl sm:text-3xl font-black text-white dark:text-foreground leading-tight">
              {(lang === "ar" ? user?.displayNameAr : user?.displayNameEn) || user?.displayName || (lang === "ar" ? "المستخدم" : "User")}
            </h1>
            <p className="text-white/80 dark:text-muted-foreground text-sm mt-1 font-medium">
              {t("dashboardDesc")} · {lang === "ar" ? settings.nameAr : settings.nameEn}
            </p>
          </div>
        </div>
      </motion.div>

      {/* KPI Stats */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <p className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">
            {isAR ? "الإحصائيات" : "Statistics"}
          </p>
          <button
            className="ms-auto mx-3 text-xs border rounded-xl px-3 py-1.5" onClick={()=>setEditing(!editing)}>{editing?tr("تم","Done"):tr("ضبط الكروت","Cards")}</button>
          <button
            onClick={() => setShowAmounts(v => !v)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium transition-all ${
              showAmounts
                ? "bg-white/90 dark:bg-white/10 border-border text-slate-700 dark:text-white hover:bg-white dark:hover:bg-white/20"
                : "bg-amber-100 dark:bg-white/10 border-amber-200 dark:border-border text-amber-800 dark:text-white hover:bg-amber-200 dark:hover:bg-white/20"
            }`}
          >
            {showAmounts ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            {showAmounts
              ? (isAR ? "إخفاء الأرقام" : "Hide Numbers")
              : (isAR ? "إظهار الأرقام" : "Show Numbers")}
          </button>
        </div>
        {editing && <div className="mb-3 rounded-xl border p-3 text-sm space-y-3">
          <div className="flex gap-2 flex-wrap items-center">
            {tr("فترة الفواتير والتحصيلات","Invoice and collection dates")}
            <input type="date" className="border bg-background rounded p-1" value={from||today} max={to||today} onChange={e=>setFrom(e.target.value)}/>
            <input type="date" className="border bg-background rounded p-1" value={to||today} min={from||today} onChange={e=>setTo(e.target.value)}/>
            <button onClick={()=>{setFrom("");setTo("")}}>{tr("اليوم","Today")}</button>
            <button className="ms-auto text-primary" onClick={()=>saveCards(defaults)}>{tr("استعادة الترتيب والظهور","Reset layout")}</button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {prefs.order.filter(available).map((i,pos,list)=><div key={i} draggable onDragStart={e=>e.dataTransfer.setData("text/plain","card-"+i)}
              onDragOver={e=>e.preventDefault()} onDrop={e=>{const v=e.dataTransfer.getData("text/plain");if(v.startsWith("card-"))moveCard(Number(v.slice(5)),i)}}
              className="flex gap-2 items-center border rounded-lg p-2 cursor-grab">
              <label className="flex-1"><input type="checkbox" checked={visible(i)} onChange={()=>saveCards({...prefs,off:visible(i)?[...prefs.off,i]:prefs.off.filter(x=>x!==i)})}/> {names[i]}</label>
              <button disabled={!pos} onClick={()=>moveCard(i,list[pos-1])}>↑</button>
              <button disabled={pos===list.length-1} onClick={()=>moveCard(i,list[pos+1])}>↓</button>
            </div>)}
          </div>
        </div>}
        {period && <p className="text-xs mb-2">{tr("الفواتير والتحصيلات","Invoices and collections")} <bdi>{from||today} — {to||today}</bdi></p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
          {cards.map((s,i) => visible(i) && (
            <motion.div
              key={i} style={{order:prefs.order.indexOf(i)}}
              variants={item}
              className={`relative stat-card bg-card border ${selected===i?"ring-2 ring-primary/60":"border-border"} rounded-2xl p-2 shadow-sm`}
            >
              <div className={`flex items-start justify-between ${s.bg} rounded-xl p-1.5`}>
                <div className="flex-1">
                  <p className="text-xs font-medium text-muted-foreground mb-1.5 uppercase tracking-wider">
                    {canExpand(i) ? <button type="button" aria-expanded={selected===i}
                      className="text-start hover:underline after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-primary"
                      onClick={()=>toggleDetails(i)}>{s.title}</button> : s.title}
                  </p>
                  <h3 className="text-xl font-semibold text-foreground tracking-tight">
                    {showAmounts ? s.value : hidden}
                  </h3>
                  {showAmounts && s.detail && <p className="mt-1 text-xs text-muted-foreground">{s.detail}</p>}
                </div>
                <div className={`p-2 rounded-xl ${s.bg} flex-shrink-0`}>
                  <s.icon className={`w-5 h-5 ${s.iconColor}`} />
                </div>
              </div>
              <div className={`mt-2 h-1 rounded-full ${s.color}`} />
            </motion.div>
          ))}
          <motion.div style={{order:prefs.order.indexOf(16),display:visible(16)?undefined:"none"}} variants={item} className="stat-card bg-card border border-border rounded-2xl p-2 shadow-sm">
            <div className="flex items-start justify-between bg-emerald-50 dark:bg-emerald-950/30 rounded-xl p-1.5 min-h-[58px]">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-muted-foreground mb-1.5">{isAR ? "حالة الاتصال" : "Connections"} {detailsButton(16)}</p>
                <div className="flex flex-wrap gap-x-2 gap-y-1 text-[11px] font-semibold">
                  {(["local", "online", "internal"] as const).filter((key) => key === "local" || (key === "online" ? enabledConnections?.onlineEnabled : enabledConnections?.internalEnabled)).map((key) => {
                    const label = key === "local" ? (isAR ? "محلي" : "Local") : key === "online" ? "Online" : (isAR ? "داخلي" : "Internal");
                    const connected = systemStatus?.connections[key];
                    const enabled = key === "local" || (key === "online" ? enabledConnections?.onlineEnabled : enabledConnections?.internalEnabled);
                    return <span key={key} className={connected === undefined || systemStatusError ? "text-muted-foreground" : connected ? "text-emerald-700 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}>
                      {label}: {connected === undefined || systemStatusError ? "—" : !enabled ? (isAR ? "مفصول" : "Disconnected") : connected ? (isAR ? "متصل" : "Connected") : (isAR ? "منقطع" : "Off")}
                    </span>;
                  })}
                </div>
              </div>
              <Database className="w-5 h-5 text-emerald-600 flex-shrink-0 m-2" />
            </div>
            <div className="mt-2 h-1 rounded-full bg-emerald-500/70" />
          </motion.div>
          <motion.div data-ledger-sync-card={syncTargets.length>1||Boolean(syncMessage?.trim())?"wide":"single"} style={{order:prefs.order.indexOf(17),display:visible(17)?undefined:"none"}} variants={item} className="stat-card bg-card border border-border rounded-2xl p-2 shadow-sm">
            <div data-ledger-sync-panel>
            <style>{`
[data-ledger-sync-card]{min-width:0}
@media (min-width:40rem){
  [data-ledger-sync-card="wide"]{grid-column:span 2 / span 2}
}
[data-ledger-sync-panel]{container-type:inline-size;min-height:58px;display:flex;flex-direction:column;justify-content:center;min-width:0}
[data-ledger-sync-list]{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);align-items:center}
[data-ledger-sync-row]{min-height:38px;padding-inline:3px}
[data-ledger-sync-row]+[data-ledger-sync-row]{border-inline-start:1px solid rgb(14 165 233 / .26)}
[data-ledger-sync-row] button{width:30px;height:30px;display:grid;place-items:center;padding:3px}
[data-ledger-sync-panel] [role="status"]{line-height:14px;max-width:100%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;margin:0}
@container (max-width:296px){
 [data-ledger-sync-list]{grid-auto-flow:row;grid-template-columns:minmax(0,1fr)}
 [data-ledger-sync-row]+[data-ledger-sync-row]{border-inline-start:none;border-top:1px solid rgb(14 165 233 / .26)}
}
`}</style>
            <div className="bg-sky-50 dark:bg-sky-950/30 rounded-xl px-1.5 py-0.5">
              <div className="text-center">{detailsButton(17)}</div>
              <div data-ledger-sync-list>
                {syncTargets.map(target => {
                  const status = liveSync?.[target];
                  const running = status?.status === "running" || (manualSync.isPending && manualSync.variables === target);
                  const deadline = status?.manualAvailableAt == null ? 0
                    : syncReceivedAt + Math.max(0, status.manualAvailableAt - status.serverTime);
                  return <SyncCountdown key={target} deadline={deadline}>{seconds => {
                  const waiting = seconds > 0;
                  const permitted = liveSync?.permissions[target] === true;
                  const label = target === "online" ? "Online" : (isAR ? "السيرفر الداخلي" : "Internal server");
                  const nextLabel = syncStatusError || !status ? "—" : running ? (isAR ? "جارٍ التنفيذ" : "Running")
                    : waiting ? (isAR ? "الزر متاح خلال" : "Button available in")
                    : (isAR ? "مزامنة يدوية" : "Manual sync");
                  return <div key={target} data-ledger-sync-row dir={isAR?"rtl":"ltr"}
                    style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) 30px minmax(0,1fr)",alignItems:"center",columnGap:3,lineHeight:"13px",fontSize:10,textAlign:"center",minWidth:0}}>
                    <div style={{minWidth:0}}>
                      <div className="truncate font-semibold" title={label}>{target==="online"?"Online":isAR?"داخلي":"Internal"}</div>
                      <div className="truncate text-muted-foreground" title={nextLabel}>
                        {!syncStatusError && waiting && status && !running ? <bdi dir="ltr" className="font-semibold tabular-nums text-sky-700 dark:text-sky-400">{formatCountdown(seconds)}</bdi> : nextLabel}
                      </div>
                    </div>
                    <button type="button" onClick={() => manualSync.mutate(target)} disabled={!permitted || syncRunning || waiting || syncStatusError}
                      aria-label={`${isAR ? "مزامنة الآن: " : "Sync now: "}${label}`}
                      title={!permitted ? (isAR ? "تحتاج صلاحية المزامنة من المدير" : "Sync permission from an administrator is required") : waiting ? (isAR ? "انتظر انتهاء العدّ التنازلي" : "Wait for the countdown to finish") : (isAR ? "مزامنة الآن" : "Sync now")}
                      className="rounded-lg p-1 text-sky-600 hover:bg-sky-100 dark:hover:bg-sky-900 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-600">
                      <RefreshCw className={`w-5 h-5 mx-auto ${running ? "animate-spin" : ""}`} />
                    </button>
                    <div style={{minWidth:0}} className="text-muted-foreground">
                      {syncStatusError||!status?<div className="truncate text-rose-600">{isAR?"غير متاح":"Unavailable"}</div>:<>
                        <div className="truncate" title={isAR?"العمليات المعلقة":"Pending operations"}>{isAR?"معلّق":"Pending"} {arabicNums(status.pending,lang)}</div>
                        {target==="online"&&<div className={liveSync!.online.failed?"truncate text-rose-600":"truncate"}>{isAR?"فشل":"Failed"} {arabicNums(liveSync!.online.failed,lang)}</div>}
                        {status.status==="failed"?<div className="truncate text-rose-600" title={status.lastSync?new Date(status.lastSync).toLocaleString():undefined}>{isAR?"توجد أخطاء":"Errors"}</div>:
                          status.lastSync&&<div className="truncate tabular-nums" title={(isAR?"آخر مزامنة ":"Last sync ")+new Date(status.lastSync).toLocaleString(isAR?"ar-QA":"en-US")}>
                            {new Date(status.lastSync).toLocaleTimeString(isAR?"ar-QA":"en-US",{hour:"2-digit",minute:"2-digit"})}
                          </div>}
                      </>}
                    </div>
                  </div>;
                  }}</SyncCountdown>;
                })}
              </div>
              {syncTargets.length === 0 && <p className="text-xs text-muted-foreground text-center py-1">{isAR ? "المزامنة غير مفعّلة" : "Sync is disabled"}</p>}
            </div>
            {syncMessage && <p role="status" title={syncMessage} className={`m-0 text-[10px] truncate text-center ${manualSync.isError ? "text-rose-600" : "text-emerald-700 dark:text-emerald-400"}`}>{syncMessage}</p>}
            </div>
            <div className="mt-2 h-1 rounded-full bg-sky-500/70" />
          </motion.div>
        </div>
        {selected>=0 && canExpand(selected) && <section dir={isAR?"rtl":"ltr"}
          className={"rounded-2xl border border-border bg-card text-sm shadow-sm "+(pin?"fixed bottom-4 inset-x-4 mx-auto max-w-3xl z-40 shadow-xl":"mt-3")}
          onKeyDown={e=>{if(e.key==="Escape")toggleDetails(-1)}}>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b bg-muted/30 rounded-t-2xl">
            <strong>{names[selected]}</strong>
            {!detailError && detailRows && <span className="rounded-lg px-2 py-1 text-xs bg-muted tabular-nums">{tr("العدد ","Count ")}{arabicNums(detailRows.length,lang)}</span>}
            {monetary && !detailError && detailRows && <bdi className="font-bold text-primary tabular-nums">{showAmounts?amountText(detailRows.reduce((n,r)=>n+r.cents,0)):hidden}</bdi>}
            <div className="ms-auto flex items-center gap-3 text-xs font-medium">
              {overviewHref && <Link href={overviewHref} className="text-primary hover:underline">{tr("عرض الكل","View all")}</Link>}
              <button type="button" aria-pressed={pin} onClick={()=>setPin(!pin)} className="text-primary">{pin?tr("إلغاء التثبيت","Unpin"):tr("تثبيت","Pin")}</button>
              <button type="button" className="rounded-lg border px-2 py-1 hover:bg-muted" onClick={()=>toggleDetails(-1)}>{tr("إغلاق","Close")}</button>
            </div>
          </div>
          <div key={selected} className="overflow-y-auto divide-y px-3" style={{maxHeight:"min(34vh, 280px)"}}>
            {selected===5 && <p className="text-xs text-muted-foreground py-2">{tr("صافي المسودات بعد التكاليف","Drafts net of costs")}</p>}
            {selected===8 && <p className="text-xs text-muted-foreground py-2">{tr("يشمل اليوم والستة أيام التالية","Today plus six days")}</p>}
            {selected===16 ? (["local","online","internal"] as const).map(k=>{
              const v=systemStatus?.connections[k];
              const enabled=k==="local" || (k==="online"?enabledConnections?.onlineEnabled:enabledConnections?.internalEnabled);
              return <div key={k} className="flex justify-between py-2"><span>{k==="local"?tr("محلي","Local"):k==="internal"?tr("داخلي","Internal"):"Online"}</span>
                <span>{systemStatusError || v===undefined?"—":!enabled?tr("غير مفعّل","Disabled"):v?tr("متصل","Connected"):tr("منقطع","Disconnected")}</span></div>;
            }) : selected===17 ? syncTargets.length ? syncTargets.map(k=>{
              const v=liveSync?.[k];
              return <div key={k} className="flex flex-wrap gap-3 py-2"><strong>{k==="online"?"Online":tr("داخلي","Internal")}</strong>
                {!v || syncStatusError ? "—" : <><span>{tr("معلّق ","Pending ")}{v.pending}</span>
                {k==="online" && <span>{tr("فشل ","Failed ")}{liveSync?.online.failed}</span>}
                <span>{tr("آخر مزامنة ","Last sync ")}{v.lastSync?new Date(v.lastSync).toLocaleString(isAR?"ar-QA":"en-US"):"—"}</span></>}</div>;
            }) : <p className="py-3">{tr("المزامنة غير مفعّلة","Sync disabled")}</p> :
            detailError || !detailRows ? <p className="py-3">{detailError?tr("تعذّر التحميل","Unavailable"):tr("البيانات غير متاحة حالياً","Data currently unavailable")}</p> :
            !detailRows.length ? <p className="py-3 text-muted-foreground">{tr("لا توجد نتائج","No results")}</p> :
            selected>=9 && selected<=11 ? costDetails(detailRows) :
            detailRows.map((r,k)=><Link key={r.href+"-"+k} href={r.href} className="flex items-center justify-between gap-3 px-2 py-2 hover:bg-muted/50 hover:text-primary">
              <bdi className="min-w-0 break-words">{r.label}</bdi>{monetary && <bdi className="shrink-0 font-semibold tabular-nums">{showAmounts?amountText(r.cents):hidden}</bdi>}</Link>)}
          </div>
        </section>}
      </div>

      <motion.button
        type="button"
        variants={item}
        onClick={handleOpenProjectGuide}
        className="w-full bg-card border border-border rounded-2xl p-3 shadow-sm text-start transition-colors hover:bg-muted/50"
      >
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-primary/10 flex-shrink-0">
            <BookOpen className="w-5 h-5 text-primary" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-foreground">
              {isAR ? "دليل المشروع" : "Project Guide"}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {isAR
                ? "افتح دليل استخدام النظام وميزات البرنامج"
                : "Open the system user guide and application features"}
            </p>
          </div>
        </div>
      </motion.button>

      <div className="dashboard-detail-grid">
        {/* Revenue Chart */}
        <motion.div
          variants={item}
          className="min-w-0 bg-card border border-border rounded-2xl p-3 sm:p-4 shadow-sm"
        >
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-base font-bold text-foreground">{isAR ? "عدد الفواتير شهريًا" : "Monthly Invoice Count"}</h2>
              <p className="text-xs text-muted-foreground mt-0.5">{lang === "ar" ? "آخر 6 أشهر" : "Last 6 months"}</p>
            </div>
            <div className="p-2 rounded-xl bg-primary/10">
              <TrendingUp className="w-4 h-4 text-primary" />
            </div>
          </div>
          <div className="h-48">
            {chartData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                  <XAxis
                    dataKey="name"
                    axisLine={false} tickLine={false}
                    tick={{ fill: "hsl(var(--muted-foreground))", fontSize: 11, fontFamily: "Cairo" }}
                    dy={8}
                  />
                  <YAxis
                    allowDecimals={false} tickFormatter={(val) => showAmounts ? String(val) : "••••"}
                    axisLine={false} tickLine={false}
                    tick={{ fill: "hsl(var(--muted-foreground))", fontSize: 11 }}
                    width={40}
                  />
                  <Tooltip
                    cursor={{ fill: "hsl(var(--muted)/0.4)", rx: 8 }}
                    contentStyle={{
                      borderRadius: "14px", border: "1px solid hsl(var(--border))",
                      boxShadow: "0 10px 25px -5px hsl(var(--foreground) / 0.12)",
                      background: "hsl(var(--card))", color: "hsl(var(--foreground))",
                      fontSize: "13px", fontFamily: "Cairo", direction: lang === "ar" ? "rtl" : "ltr",
                    }}
                    formatter={(value: number) => [showAmounts ? String(value) : "••••••", isAR ? "عدد الفواتير" : "Invoice Count"]}
                  />
                  <Bar dataKey="total" radius={[8, 8, 0, 0]} maxBarSize={48}>
                    {chartData.map((_, index) => (
                      <Cell key={`cell-${index}`} fill="hsl(var(--primary))" fillOpacity={0.85} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex flex-col items-center justify-center text-muted-foreground gap-2">
                <TrendingUp className="w-10 h-10 opacity-20" />
                <p className="text-sm">{isAR ? "لا توجد فواتير بعد" : "No invoices yet"}</p>
              </div>
            )}
          </div>
        </motion.div>

        {/* Recent Invoices */}
        <motion.div
          variants={item}
          className="min-w-0 bg-card border border-border rounded-2xl p-4 shadow-sm flex flex-col"
        >
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-base font-bold text-foreground">{t("recentInvoices")}</h2>
            <Link href="/invoices">
              <span className="text-xs text-primary hover:underline flex items-center gap-1 cursor-pointer font-semibold">
                {t("viewAll")}
                {isAR ? <ArrowLeft className="w-3.5 h-3.5" /> : <ArrowRight className="w-3.5 h-3.5" />}
              </span>
            </Link>
          </div>

          <div className="space-y-1 flex-1">
            {loadingInvoices ? (
              Array(5).fill(0).map((_, i) => (
                <div key={i} className="animate-pulse flex items-center justify-between p-2.5">
                  <div className="flex flex-col gap-1.5">
                    <div className="h-3.5 w-24 bg-muted rounded-md" />
                    <div className="h-2.5 w-16 bg-muted rounded-md" />
                  </div>
                  <div className="h-5 w-16 bg-muted rounded-full" />
                </div>
              ))
            ) : recentInvoices.length > 0 ? (
              recentInvoices.map((invoice) => (
                <Link key={invoice.id} href={`/invoices/${invoice.id}/edit`}>
                  <div className="flex items-center justify-between py-1.5 px-2 -mx-2 rounded-xl hover:bg-muted/50 cursor-pointer transition-colors group">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center flex-shrink-0">
                        <FileText className="w-4 h-4 text-primary" />
                      </div>
                      <div className="min-w-0">
                        <p className="font-semibold text-sm text-foreground truncate">{invoice.clientName}</p>
                        <p className="text-xs text-muted-foreground">{invoice.invoiceNumber} · <bdi dir={dateDirection(lang)}>{formatDate(invoice.issueDate, lang)}</bdi></p>
                      </div>
                    </div>
                    <div className="text-end flex-shrink-0 ms-2">
                      <p className="font-bold text-sm font-mono text-foreground">
                        {showAmounts ? formatCurrency(invoice.total, currencySymbol, lang) : hidden}
                      </p>
                      <StatusBadge status={invoice.status} />
                    </div>
                  </div>
                </Link>
              ))
            ) : (
              <div className="flex flex-col items-center justify-center h-40 text-muted-foreground gap-2">
                <FileText className="w-10 h-10 opacity-20" />
                <p className="text-sm">{lang === "ar" ? "لا توجد فواتير حديثة" : "No recent invoices"}</p>
              </div>
            )}
          </div>
        </motion.div>
      </div>
    </motion.div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const { t } = useLanguage();
  const styles: Record<string, string> = {
    draft: "bg-muted/30 text-muted-foreground border-border",
    issued: "bg-muted/30 text-muted-foreground border-border",
    paid: "bg-muted/30 text-muted-foreground border-border",
    cancelled: "bg-muted/30 text-muted-foreground border-border",
  };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ${styles[status] || styles.draft}`}>
      {t(status as "draft" | "issued" | "paid" | "cancelled")}
    </span>
  );
}
