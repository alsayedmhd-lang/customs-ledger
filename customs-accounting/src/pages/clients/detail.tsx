import { openPrintPreview } from "@/lib/open-print-preview";
import { statementReceiptTotals } from "@/lib/statement-receipt-totals";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InvoiceStatusFilter, matchesStatementStatus } from "@/components/InvoiceStatusFilter";
import { getClientInvoiceReference, getInvoiceReferenceValue, invoiceReferenceLabels, readInvoiceReference, saveClientInvoiceReference } from "@/lib/client-invoice-reference";
import { RowNumberHead, RowNumberCell } from "@/components/layout/TableRowNumber";
import { describeDatePeriod } from "@/lib/date-period-description";
import { useParams, Link } from "wouter";
import { motion } from "framer-motion";
import { useGetClient, useListInvoices, useListReceipts, useUpdateClient, getGetClientQueryKey } from "@workspace/api-client-react";
import { formatCurrency, formatDate, dateInputProps, dateDirection } from "@/lib/utils";
import { StatusBadge } from "../dashboard";
import { Building2, Mail, Phone, MapPin, FileText, Printer, ArrowRight, ArrowLeft, Edit2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useLanguage } from "@/lib/language-context";

function createClientSchema(t: (key: string) => string) {
  return z.object({
    name: z.string().min(1, t("nameRequired")),
    email: z.string().email(t("invalidEmail")).optional().or(z.literal("")),
    phone: z.string().optional(),
    address: z.string().optional(),
    taxId: z.string().optional(),
    notes: z.string().optional(),
  });
}

function formatDateInput(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getDefaultDateRange() {
  const today = new Date();
  const from = new Date(today.getFullYear(), today.getMonth() - 6, 1);
  const lastDay = new Date(from.getFullYear(), from.getMonth() + 1, 0).getDate();
  from.setDate(Math.min(today.getDate(), lastDay));
  return {
    from: formatDateInput(from),
    to: formatDateInput(today),
  };
}

export default function ClientDetail() {
  const { id } = useParams<{ id: string }>();
  const clientId = parseInt(id || "0");
  const { t, lang, currencySymbol } = useLanguage();
  const isAR = lang === "ar";
  
  const { data: client, isLoading: loadingClient } = useGetClient(clientId);
  const { data: invoices, isLoading: loadingInvoices } = useListInvoices({ clientId });
  const { data: receipts } = useListReceipts({ clientId });
  
  const [walletOpen, setWalletOpen] = useState(false);
  const wallet = useQuery({
    queryKey: ["client-wallet", clientId],
    enabled: Number.isSafeInteger(clientId) && clientId > 0,
    queryFn: async ({ signal }): Promise<{ totalCents: number; receipts: {
      id: number; number: string; date: string; amountCents: number; appliedCents: number;
    }[] }> => {
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/clients/${clientId}/wallet`, {
        signal, headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("Could not read customer wallet");
      return response.json();
    },
  });

  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [invoiceStatus, setInvoiceStatus] = useState("issued");
  const [invoiceReference, setInvoiceReference] = useState(getClientInvoiceReference);
  const [search, setSearch] = useState("");
  const [fromDate, setFromDate] = useState(() => { const params = new URLSearchParams(window.location.search); return params.get("from") || getDefaultDateRange().from; });
  const [toDate, setToDate] = useState(() => { const params = new URLSearchParams(window.location.search); return params.get("to") || getDefaultDateRange().to; });

  const filteredInvoices = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (invoices ?? []).filter((inv: any) => {
      const issueDate = String(inv.issueDate || "").slice(0, 10);
      const matchesDate = (!fromDate || issueDate >= fromDate) && (!toDate || issueDate <= toDate);
      const matchesSearch =
        !q ||
        String(inv.invoiceNumber || "").toLowerCase().includes(q) ||
        String(inv.importerExporterName ?? "").toLowerCase().includes(q) ||
        String(inv.shipmentRef || "").toLowerCase().includes(q) ||
        String(inv.billOfLading || "").toLowerCase().includes(q);

      return matchesDate && matchesSearch && matchesStatementStatus(invoiceStatus, inv.status);
    });
  }, [invoices, search, fromDate, toDate, invoiceStatus]);

  if (loadingClient) return <div className="p-8 text-center animate-pulse">{t("loadingClient")}</div>;
  if (!client) return <div className="p-8 text-center text-destructive">{t("clientNotFound")}</div>;

  const { totalInvoiced, totalPaid, balance } = statementReceiptTotals(filteredInvoices, receipts ?? [], fromDate, toDate, Boolean(invoiceStatus || search.trim()));

  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="space-y-6">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Dialog open={walletOpen} onOpenChange={setWalletOpen}>
        <DialogContent dir={isAR ? "rtl" : "ltr"} className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{isAR ? "تفاصيل رصيد المحفظة" : "Wallet credit details"}</DialogTitle>
            <DialogDescription>
              {isAR ? "السندات التي يتبقى منها رصيد متاح للاستخدام." : "Receipts with credit available to apply."}
            </DialogDescription>
          </DialogHeader>
          {wallet.isFetching && <p role="status">{isAR ? "جارٍ تحميل الرصيد…" : "Loading wallet credit…"}</p>}
          {wallet.isError && <p role="alert">{isAR ? "تعذّر تحميل رصيد المحفظة." : "Could not load wallet credit."}</p>}
          {wallet.isSuccess && wallet.data.receipts.length === 0 && (
            <p>{isAR ? "لا يوجد رصيد متاح في المحفظة." : "No wallet credit is available."}</p>
          )}
          {wallet.isSuccess && wallet.data.receipts.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b">
                  <th className="p-2 text-start">{isAR ? "السند" : "Receipt"}</th>
                  <th className="p-2 text-start">{isAR ? "قيمة السند" : "Receipt amount"}</th>
                  <th className="p-2 text-start">{isAR ? "المخصّص" : "Allocated"}</th>
                  <th className="p-2 text-start">{isAR ? "المتاح" : "Available"}</th>
                </tr></thead>
                <tbody>{wallet.data.receipts.map((receipt) => (
                  <tr key={receipt.id} className="border-b">
                    <td className="p-2"><bdi>{receipt.number}</bdi><div className="text-xs text-muted-foreground"><bdi dir={dateDirection(lang)}>{formatDate(receipt.date, lang)}</bdi></div></td>
                    <td className="p-2"><bdi>{formatCurrency(receipt.amountCents / 100, currencySymbol, lang)}</bdi></td>
                    <td className="p-2"><bdi>{formatCurrency(receipt.appliedCents / 100, currencySymbol, lang)}</bdi></td>
                    <td className="p-2"><bdi>{formatCurrency((receipt.amountCents - receipt.appliedCents) / 100, currencySymbol, lang)}</bdi></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </DialogContent>
      </Dialog>

        <Link href="/clients">
          <a className="hover:text-foreground transition-colors flex items-center gap-1">
            {isAR ? <ArrowRight className="w-4 h-4"/> : <ArrowLeft className="w-4 h-4"/>}
            {t("backToClients")}
          </a>
        </Link>
      </div>

      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 bg-card p-6 rounded-2xl border border-border/50 shadow-sm">
        <div className="flex items-center gap-4">
          <div className="w-16 h-16 bg-primary/10 rounded-2xl flex items-center justify-center text-primary border border-primary/20">
            <Building2 className="w-8 h-8" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-foreground">{client.name}</h1>
            <p className="text-muted-foreground text-sm mt-1">{lang === "ar" ? "فواتير ومدفوعات العميل" : "Customer invoices and payments"} {describeDatePeriod(fromDate, toDate, lang)}</p>
            <p className="text-muted-foreground flex items-center gap-2 text-sm mt-1">
              <span className="flex items-center gap-1"><Mail className="w-3.5 h-3.5"/> {client.email || t("noEmail")}</span>
              <span className="text-border">•</span>
              <span className="flex items-center gap-1"><Phone className="w-3.5 h-3.5"/> {client.phone || t("noPhone")}</span>
            </p>
          </div>
        </div>
        <div className="flex gap-3 w-full md:w-auto">
          <button 
            onClick={() => setIsEditModalOpen(true)}
            className="flex-1 md:flex-none px-4 py-2 bg-secondary text-secondary-foreground font-medium rounded-xl hover:bg-secondary/80 transition-colors flex items-center justify-center gap-2"
          >
            <Edit2 className="w-4 h-4" /> {t("edit")}
          </button>
          <button
            type="button"
            onClick={() => {
              const params = new URLSearchParams({ invoiceReference });
              params.set("from", fromDate);
              params.set("to", toDate);
              params.set("invoiceStatus", invoiceStatus || "all");
              if (search.trim()) params.set("search", search.trim());

              void openPrintPreview(`#/clients/${client.id}/statement?${params.toString()}`);
            }}

            className="flex-1 md:flex-none px-4 py-2 bg-primary text-primary-foreground font-medium rounded-xl shadow-lg shadow-primary/25 hover:shadow-xl transition-all flex items-center justify-center gap-2"
          >
            <Printer className="w-4 h-4" /> {lang === "ar" ? "طباعة الكشف" : "Print statement"}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="md:col-span-1 space-y-6">
          <div className="bg-card p-6 rounded-2xl border border-border/50 shadow-sm">
            <h3 className="font-semibold mb-4 pb-2 border-b border-border/50">
                {t("clientData")}
              </h3>
            <div className="space-y-4 text-sm">
              <div>
                <p className="text-muted-foreground mb-1">{t("taxNumber")}</p>
                <p className="font-medium">{client.taxId || "—"}</p>
              </div>
              <div>
                <p className="text-muted-foreground mb-1 flex items-center gap-1"><MapPin className="w-3.5 h-3.5"/> {t("address")}</p>
                <p className="font-medium whitespace-pre-wrap">{client.address || t("noAddress")}</p>
              </div>
              {client.notes && (
                <div>
                  <p className="text-muted-foreground mb-1">{t("notes")}</p>
                  <p className="font-medium whitespace-pre-wrap bg-muted/30 p-3 rounded-lg border border-border/50">{client.notes}</p>
                </div>
              )}
            </div>
          </div>

          <div className="bg-card p-6 rounded-2xl border border-border/50 shadow-sm">
            <h3 className="font-semibold mb-4 pb-2 border-b border-border/50">{t("financialSummary")}</h3>
            <div className="space-y-4">
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground text-sm">{t("totalInvoicedCol")}</span>
                <span className="font-mono font-medium">{formatCurrency(totalInvoiced, currencySymbol, lang)}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground text-sm">{t("collectedCol")}</span>
                <span className="font-mono font-medium text-success">{formatCurrency(totalPaid, currencySymbol, lang)}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground text-sm">{isAR ? "رصيد المحفظة المتاح" : "Available wallet credit"}</span>
                <button type="button" onClick={() => { setWalletOpen(true); void wallet.refetch(); }}
                  className="font-mono font-medium text-primary underline">
                  {wallet.data ? formatCurrency(wallet.data.totalCents / 100, currencySymbol, lang) : (isAR ? "عرض الرصيد" : "View credit")}
                </button>
              </div>
              <div className="pt-4 border-t border-border/50 flex justify-between items-center">
                <span className="font-semibold">{t("outstandingBalance")}</span>
                <span className={`font-mono font-bold ${balance > 0 ? 'text-destructive' : ''}`}>{formatCurrency(balance, currencySymbol, lang)}</span>
              </div>
            </div>
          </div>
        </div>

        <div className="md:col-span-2 bg-card rounded-2xl border border-border/50 shadow-sm overflow-hidden flex flex-col">
          <div className="p-6 border-b border-border/50 flex items-center justify-between">
            <h3 className="font-semibold flex items-center gap-2">
                <FileText className="w-5 h-5 text-primary"/> {t("invoices")}
              </h3>
            <Link href={`/invoices/new?clientId=${client.id}`}>
              <button className="text-sm font-medium text-primary hover:underline">
                {t("newInvoice")}
              </button>
            </Link>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 p-4 border-b border-border/50 bg-muted/10">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={isAR ? "البحث بالفاتورة أو البيان أو البوليصة أو المستورد/المصدر" : "Search invoice, declaration, B/L or importer/exporter"}
              placeholder={isAR ? "الفاتورة / البيان / البوليصة / المستورد أو المصدر" : "Invoice / declaration / B/L / importer or exporter"}
              className="w-full px-3 py-2 bg-card border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm"
            />
            <input
              type="date" {...dateInputProps(lang)}
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="w-full px-3 py-2 bg-card border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm"
            />
            <input
              type="date" {...dateInputProps(lang)}
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="w-full px-3 py-2 bg-card border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm"
            />
            <InvoiceStatusFilter
              value={invoiceStatus}
              onChange={setInvoiceStatus}
              className="w-full min-w-0 px-3 py-2 bg-card border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/20 text-sm"
            />
          </div>

          <div className="flex-1 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/30 text-muted-foreground font-medium border-b border-border/50">
                <tr>
                  <RowNumberHead />
                  <th className="px-6 py-4 text-start">
                    <select
                      aria-label={isAR ? "نوع الرقم المعروض" : "Invoice reference to display"}
                      value={invoiceReference}
                      onChange={(event) => {
                        const reference = readInvoiceReference(event.target.value);
                        setInvoiceReference(reference);
                        saveClientInvoiceReference(reference);
                      }}
                      className="max-w-full cursor-pointer rounded-md bg-transparent text-start font-medium focus-visible:outline-primary"
                    >
                      {Object.entries(invoiceReferenceLabels).map(([value, label]) => (
                        <option className="bg-background text-foreground" key={value} value={value}>
                          {isAR ? label.ar : label.en}
                        </option>
                      ))}
                    </select>
                  </th>
                  <th className="px-6 py-4 text-start">{isAR ? "المستورد/المصدر" : "Importer / Exporter"}</th>
                  <th className="px-6 py-4 text-start">{t("date")}</th>
                  <th className="px-6 py-4 text-start">{t("status")}</th>
                  <th className="px-6 py-4 text-end">{t("total")}</th>
                </tr>
              </thead>
              <tbody>
                {loadingInvoices ? (
                  <tr><td colSpan={6} className="text-center py-8 text-muted-foreground">{t("loading")}</td></tr>
                ) : filteredInvoices.length === 0 ? (
                  <tr><td colSpan={6} className="text-center py-8 text-muted-foreground">{t("noInvoices")}</td></tr>
                ) : (
                  filteredInvoices.map((inv, rowIndex) => (
                    <tr key={inv.id} className="border-b border-border/50 last:border-0 hover:bg-muted/20 transition-colors">
                      <RowNumberCell value={rowIndex + 1} />
                      <td className="px-6 py-4 font-medium text-primary hover:underline">
                        <Link
                          href={`/invoices/${inv.id}/edit`}
                          aria-label={`${t("edit")} ${inv.invoiceNumber}`}
                          title={inv.invoiceNumber}
                        >
                          {getInvoiceReferenceValue(inv, invoiceReference) || "—"}
                        </Link>
                      </td>
                      <td className="px-6 py-4 break-words">{(inv as typeof inv & { importerExporterName?: string | null }).importerExporterName || "—"}</td>
                      <td className="px-6 py-4"><bdi dir={dateDirection(lang)}>{formatDate(inv.issueDate, lang)}</bdi></td>
                      <td className="px-6 py-4"><StatusBadge status={inv.status} /></td>
                      <td className="px-6 py-4 text-end font-mono font-medium">{formatCurrency(inv.total, currencySymbol, lang)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <EditClientModal client={client} isOpen={isEditModalOpen} onClose={() => setIsEditModalOpen(false)} />
    </motion.div>
  );
}

function EditClientModal({ client, isOpen, onClose }: any) {
  const { t } = useLanguage();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const updateClient = useUpdateClient({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetClientQueryKey(client.id) });
        toast({ title: t("clientUpdated") });
        onClose();
      },
      onError: (err: any) => toast({ title: t("error"), description: err.message, variant: "destructive" })
    }
  });

  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<z.infer<ReturnType<typeof createClientSchema>>>({
    resolver: zodResolver(createClientSchema(t)),
    defaultValues: client
  });

  const onSubmit = (data: z.infer<ReturnType<typeof createClientSchema>>) => {
    updateClient.mutate({ id: client.id, data });
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t("editClient")}>
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div>
          <label className="block text-sm font-medium mb-1">{t("clientName")}</label>
          <input {...register("name")} className="w-full px-3 py-2 bg-background border border-border rounded-xl outline-none focus:ring-2 focus:ring-primary/20" />
          {errors.name && <p className="text-xs text-destructive">{errors.name.message as string}</p>}
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1">{t("email")}</label>
            <input {...register("email")} className="w-full px-3 py-2 bg-background border border-border rounded-xl outline-none focus:ring-2 focus:ring-primary/20" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">{t("phone")}</label>
            <input {...register("phone")} className="w-full px-3 py-2 bg-background border border-border rounded-xl outline-none focus:ring-2 focus:ring-primary/20" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">{t("taxNumber")}</label>
            <input {...register("taxId")} className="w-full px-3 py-2 bg-background border border-border rounded-xl outline-none focus:ring-2 focus:ring-primary/20" />
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">{t("address")}</label>
          <textarea {...register("address")} rows={2} className="w-full px-3 py-2 bg-background border border-border rounded-xl outline-none focus:ring-2 focus:ring-primary/20" />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">{t("notes")}</label>
          <textarea {...register("notes")} rows={2} className="w-full px-3 py-2 bg-background border border-border rounded-xl outline-none focus:ring-2 focus:ring-primary/20" />
        </div>
        <div className="pt-4 flex justify-end gap-3">
          <button type="button" onClick={onClose} className="px-4 py-2 text-muted-foreground hover:bg-muted rounded-xl">{t("cancel")}</button>
          <button type="submit" disabled={isSubmitting || updateClient.isPending} className="px-4 py-2 bg-primary text-primary-foreground font-medium rounded-xl shadow-lg">
            {isSubmitting || updateClient.isPending ? t("saving") : t("saveChanges")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
