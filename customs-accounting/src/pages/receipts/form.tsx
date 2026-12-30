import { useReceiptDateChoice } from "@/components/receipt-date-choice";
import { ChequePanel,chequeUUID,chequeRequest,todayQatar } from "@/pages/receipts/cheques";
import { openPrintPreview } from "@/lib/open-print-preview";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { reportLedgerHealth } from "@/lib/ledger-health";
import { invoiceQueryId } from "@/lib/invoice-receipt-link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes";
import { useLocation, useParams, Link } from "wouter";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  customFetch,
  hasPendingDesktopSave,
  useListClients,
  useListInvoices,
  useCreateReceipt,
  useGetInvoice,
  useGetReceipt,
  useUpdateReceipt,
  getGetReceiptQueryKey,
  getListReceiptsQueryKey,
  type Receipt,
  getListInvoicesQueryKey,
  getGetInvoiceQueryKey,
} from "@workspace/api-client-react";
import { defaultDueAfterWeek, formatCurrency, dateInputProps } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { useLanguage } from "@/lib/language-context";
import { ArrowRight, ArrowLeft, Save, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const formSchema = z.object({
  clientId: z.number().nullable(),
  clientName: z.string().optional().nullable(),
  invoiceId: z.coerce.number().optional().nullable(),
  invoiceNumber: z.string().optional().nullable(),
  amount: z.coerce.number().min(0.01, "Amount is required"),
  paymentMethod: z.enum(["cash", "transfer", "check"]),
  status: z.enum(["draft", "issued", "cancelled"]).default("draft"),
  notes: z.string().optional(),
  receiptDate: z.string(),
});

type ReceiptFormValues = z.infer<typeof formSchema>;

const PAYMENT_METHOD_LABELS: Record<string, { ar: string; en: string }> = {
  cash: { ar: "نقداً", en: "Cash" },
  transfer: { ar: "تحويل بنكي", en: "Bank transfer" },
  check: { ar: "شيك", en: "Cheque" },
};

const RECEIPT_STATUS_LABELS: Record<"draft" | "issued" | "cancelled", { ar: string; en: string }> = {
  draft: { ar: "مسودة", en: "Draft" },
  issued: { ar: "مقبوض", en: "Received" },
  cancelled: { ar: "ملغى", en: "Cancelled" },
};

function receiptFormValues(receipt: Receipt): ReceiptFormValues {
  return {
    clientId: Number(receipt.clientId),
    clientName: receipt.clientName || "",
    invoiceId: receipt.invoiceId ? Number(receipt.invoiceId) : undefined,
    invoiceNumber: receipt.invoiceNumber || "",
    amount: Number(receipt.amount),
    paymentMethod: receipt.paymentMethod,
    status: receipt.status,
    notes: receipt.notes ?? "",
    receiptDate: (receipt as any).cheque?.received ?? receipt.receiptDate,
  };
}

type ReceiptBalance = {id:number;remaining:number;partiallyPaid:boolean;receiptDrafts:{id:number;number:string;cents:number}[]};
function receiptChoice(row?:ReceiptBalance){
  const drafts=row?.receiptDrafts??[];
  const cents=Math.round((row?.remaining??0)*100)-drafts.reduce((sum,d)=>sum+Math.max(0,d.cents),0);
  return {drafts,amount:Math.max(0,cents)/100,openId:cents<=0?drafts[0]?.id:undefined};
}

export default function ReceiptForm() {
  const { id } = useParams<{ id: string }>();
  const receiptId = Number(id) || 0;
  const { lang } = useLanguage();
  const { data: receipt, isPending } = useGetReceipt(receiptId, {
    query: { queryKey: getGetReceiptQueryKey(receiptId), enabled: Boolean(id) },
    request: { cache: "no-store" },
  });

  const [startDraft,setStartDraft]=useState(false);
  const [editing,setEditing]=useState<Receipt|null>(null);
  if (id && !receipt) {
    return isPending
      ? <p role="status">{lang === "ar" ? "جارٍ تحميل سند القبض…" : "Loading receipt…"}</p>
      : <p role="alert">{lang === "ar" ? "تعذّر تحميل سند القبض" : "Could not load receipt"}</p>;
  }

  if(editing&&editing.id===receiptId)return <ReceiptEditor key={receiptId} existing={editing} startDraft={startDraft}/>;
  if(id&&receipt&&(receipt as any).cheque)return <div className="space-y-4">
    <Link href="/receipts">{lang==="ar"?"العودة إلى سندات القبض":"Back to receipts"}</Link>
    <h1 className="text-xl font-bold">{lang==="ar"?"سند قبض":"Receipt"} · {receipt.receiptNumber}</h1>
    <Button onClick={()=>setEditing(receipt)}>{lang==="ar"?"تعديل بيانات الشيك والسند":"Edit cheque and receipt"}</Button>
    <ChequePanel onDraft={()=>{setStartDraft(true);setEditing(receipt)}} key={receiptId} show receiptId={receiptId}/>
  </div>;
  return <ReceiptEditor key={id ?? "new"} existing={id ? receipt : undefined} />;
}

type SavedChequePart={deposited?:string|null;clientId:number;receiptId:number;receiptNumber:string;bank:string;serial:string;received:string;due:string;state:string;cents:number;totalCents:number};
function findSavedCheque(rows:SavedChequePart[],client:number,serial:string,bank:string,current:number,amount:number){
  const key=(v:string)=>v.trim().toLowerCase();
  const matches=rows.filter(r=>client>0&&r.clientId===client&&r.receiptId!==current&&key(serial)!==""&&key(r.serial)===key(serial));
  const banks=[...new Set(matches.map(r=>key(r.bank)))];
  const parts=matches.filter(r=>key(bank)?key(r.bank)===key(bank):banks.length===1);
  const saved=parts[0];
  const allocated=parts.reduce((sum,r)=>sum+r.cents,0);
  const available=saved&&Number.isSafeInteger(saved.totalCents)?saved.totalCents-allocated:0;
  return {saved,parts,allocated,available,after:available-Math.round((amount||0)*100),ambiguous:!key(bank)&&banks.length>1};
}

function ReceiptEditor({ existing,startDraft=false }: { existing?: Receipt;startDraft?:boolean }) {
  const [, setLocation] = useLocation();
  const isEdit = Boolean(existing);
  const receiptId = existing?.id ?? 0;
  const invoiceIdFromUrlNumber = invoiceQueryId(window.location.search, window.location.hash);
  const initializedInvoiceId = useRef<number | null>(null);
  const { data: clients } = useListClients();
  const { data: invoices } = useListInvoices();
  const { data: linkedInvoice, isError: invoiceLoadFailed } = useGetInvoice(invoiceIdFromUrlNumber, {
    query: { queryKey: getGetInvoiceQueryKey(invoiceIdFromUrlNumber), enabled: !isEdit && invoiceIdFromUrlNumber > 0 },
  });
  const receiptQueryKey = getGetReceiptQueryKey(receiptId);
  const queryClient = useQueryClient();
  const { toast: showToast } = useToast();
  const toast = (message: Parameters<typeof showToast>[0]) =>
    showToast({ ...message, duration: 3000 });
  const { lang } = useLanguage();
  const isAR = lang === "ar";
  const paymentDates = useReceiptDateChoice(isAR);
  const tr = (ar: string, en: string) => (isAR ? ar : en);

  const [allocationDraft, setAllocationDraft] = useState<ReceiptFormValues | null>(null);
  const [allocationSelection, setAllocationSelection] = useState<number[]>([]);
  const allocationRequestId = useRef("");
  const savingAllocation = useRef(false);
  const [allocationBusy, setAllocationBusy] = useState(false);
  const allocationClientId = allocationDraft?.clientId;
  const available = useQuery({
    queryKey: ["receipt-allocation-invoices", allocationClientId],
    enabled: Boolean(allocationClientId),
    queryFn: async () => {
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/receipts/allocation-invoices/${allocationClientId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("Could not load outstanding invoices");
      return await response.json() as { id: number; number: string; date: string; remainingCents: number }[];
    },
    staleTime: 0,
  });
  let creditCents = Math.round((allocationDraft?.amount ?? 0) * 100);
  const allocationLines = (available.data ?? []).filter(row => allocationSelection.includes(row.id)).map(row => {
    const cents = Math.min(creditCents, row.remainingCents);
    creditCents -= cents;
    return { invoiceId: row.id, cents };
  }).filter(line => line.cents > 0);

  const createMutation = useCreateReceipt();
  const updateMutation = useUpdateReceipt();

  const {
    register,
    control,
    handleSubmit,
    watch,
    getValues,
    setValue,
    reset,
    formState: { errors, isSubmitting, isDirty },
  } = useForm<ReceiptFormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: existing ? receiptFormValues(existing) : {
      clientId: null,
      clientName: "",
      invoiceId: undefined,
      invoiceNumber: "",
      amount: 0,
      paymentMethod: "cash",
      status: "draft",
      notes: "",
      receiptDate: todayQatar(),
    },
  });

  const selectedMethod=watch("paymentMethod");
  const original=(existing as any)?.cheque;
  const tracking=selectedMethod==="check"&&(!existing||existing.status==="draft"||!!original);
  const [typedBank,setBank]=useState<string>(original?.bank??"");
  const [typedTotal,setChequeTotal]=useState<string>(original?.totalCents?String(original.totalCents/100):"");
  const [serial,setSerial]=useState<string>(original?.serial??"");
  const [manualChequeDue,setDue]=useState<string|null>(original?.due ?? null);

  const [manualDeposit,setDeposited]=useState<string>(original?.deposited??"");
  const [requestedState,setChequeState]=useState<string>(startDraft?"draft":original?.state??(existing?.paymentMethod==="check"?"draft":"held"));
  const blank=tracking&&requestedState==="draft";
  const lookupClient=Number(watch("clientId"));
  const lookupEnabled=!!(tracking&&!blank&&lookupClient&&serial.trim());
  const savedParts=useQuery({
    queryKey:["receipt-cheque-lookup",lookupClient],
    enabled:lookupEnabled,retry:1,staleTime:0,
    queryFn:async()=> (await chequeRequest<SavedChequePart[]>()).filter(r=>r.clientId===lookupClient)
  });
  const {saved,parts,allocated,ambiguous}=findSavedCheque(
    lookupEnabled?savedParts.data??[]:[],lookupClient,serial,typedBank,Number(existing?.id),Number(watch("amount")));
  const bank=saved?.bank??typedBank;
  const rawState=saved&&!original?saved.state:requestedState;
  const chequeState=rawState==="pending"?"held":rawState;
  const deposited=saved&&!original?(saved.deposited??""):manualDeposit;
  const missingTotal=!!saved&&(!Number.isSafeInteger(saved.totalCents)||saved.totalCents<allocated);
  const receiptCents=Math.round(Number(watch("amount")||0)*100);
  const canCorrect=!!(saved&&!missingTotal&&!original&&existing?.status==="draft"&&parts.length===1&&
    saved.totalCents===allocated&&["held","pending"].includes(saved.state)&&receiptCents>0);
  const [confirmation,setConfirmation]=useState("");
  const correctionKey=JSON.stringify([lookupClient,saved?.receiptId,saved?.state,allocated,receiptCents]);
  const correcting=canCorrect&&confirmation===correctionKey;
  const fullCents=correcting?allocated+receiptCents:saved?.totalCents;
  const chequeAvailable=fullCents-allocated;
  const chequeAfter=chequeAvailable-receiptCents;
  const chequeTotal=saved?(missingTotal?"":String(fullCents/100)):typedTotal;
  const inputDate=watch("receiptDate");
  const due=saved?.due??manualChequeDue??defaultDueAfterWeek(inputDate||"");
  const showMoney=(cents:number)=>formatCurrency(cents/100,undefined,lang);
  const lookupWarning=!lookupEnabled?"":savedParts.isFetching?tr("جارٍ مراجعة سجل الشيكات","Checking register"):
    savedParts.isError?tr("تعذر قراءة سجل الشيكات. أعد المحاولة","Cannot read register. Retry"):
    ambiguous?tr("الرقم مسجل في أكثر من بنك. حدد البنك","Select the bank for this number"):
    saved&&original?tr("راجع الشيك المشترك في سجل الشيكات","Manage shared cheques in the register"):
    missingTotal?tr("إجمالي الشيك غير متاح. تحقق من تحديث الخادم","Cheque total unavailable. Check server version"):
    saved&&!["held","pending"].includes(saved.state)?tr("الشيك محصل أو مرتجع","Cheque already cleared or returned"):
    canCorrect&&!correcting?tr("القيمة المسجلة تساوي السند السابق فقط. راجع أصل الشيك قبل تأكيد الإجمالي.","Verify the cheque face value before confirming the total") :
    saved&&chequeAfter<0?tr("مبلغ السند أكبر من المتاح في الشيك","Receipt exceeds available cheque balance"):"";

  const finalState=chequeState==="cleared"||chequeState==="returned";
  const [finalDate,setFinalDate]=useState<string>(original?.cleared||original?.returned||todayQatar());
  const [keepPlan,setKeepPlan]=useState(true);
  const chequeRef=useRef("");
  const { markChangesSaved } = useUnsavedChanges(isDirty, isAR);

  const [returnDialog,setReturnDialog]=useState(false);
  const [returnBusy,setReturnBusy]=useState(false);
  const mayReturn=!!existing&&!!original&&["held","pending","cleared"].includes(original.state);
  async function returnToDraft(decision:"draft"|"reverse"|"credit"){
    if(!existing||!mayReturn||returnBusy)return;
    setReturnBusy(true);
    try{
      const response=await chequeRequest<{last:boolean;creditNumber:string|null}>({
        action:"cancelVoucher",decision,receiptId:existing.id,number:existing.receiptNumber,
        clientId:existing.clientId,cents:Math.round(Number(existing.amount)*100),revision:original.revision
      });
      setReturnDialog(false);
      markChangesSaved();
      toast({title:tr("عاد السند إلى مسودة","Receipt restored to draft"),
        description:(response.last?tr("أزيل الشيك من السجل النشط.","Cheque removed from active register."):tr("بقيت السندات الأخرى كما هي.","Other receipts unchanged."))+
          (response.creditNumber?tr(" سند الرصيد: "," Credit receipt: ")+response.creditNumber:"")});
      setLocation("/receipts");
      void queryClient.invalidateQueries();
    }catch(error){toast({title:String(error),variant:"destructive"});}
    finally{setReturnBusy(false);}
  }

  async function issueReceipt(receiptId: number, updateReceiptDate: boolean) {
    return customFetch<{
      id: number; clientId: number; clientName: string; invoiceId: number | null;
      invoiceNumber: string | null; amount: number; paymentMethod: "cash" | "transfer" | "check";
      notes: string | null; receiptDate: string; status: "issued";
    }>(`/api/receipts/${receiptId}/issue?updateReceiptDate=${updateReceiptDate}`, { method: "POST", responseType: "json" });
  }

  const balances = useQuery({
    queryKey: [...getListInvoicesQueryKey(), "receipt-outstanding-balances-with-drafts"],
    queryFn: async ({signal}):Promise<ReceiptBalance[]> => {
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL || ""}/api/invoices?paymentSummaries=1&receiptDrafts=1`, {
        signal, cache:"no-store", headers:{Authorization:"Bearer "+sessionStorage.getItem("auth_token")}
      });
      if(!response.ok)throw new Error("Cannot load invoice balances");
      return response.json();
    },
    staleTime:0,refetchOnMount:"always",retry:1,
  });
  const byId = useMemo(()=>new Map((balances.data ?? []).map(row=>[Number(row.id),row] as const)),[balances.data]);
  const linkedChoice=receiptChoice(byId.get(invoiceIdFromUrlNumber));
  const linkedBalance=linkedChoice.amount;
  const selectedId=Number(watch("invoiceId")||0);
  const selectedChoice=receiptChoice(byId.get(selectedId));
  const [historyOpen,setHistoryOpen]=useState(false);
  useEffect(()=>setHistoryOpen(false),[selectedId,receiptId]);
  const events=useQuery({
    queryKey:["receipts","invoice-receipt-events",selectedId],enabled:historyOpen && selectedId>0,staleTime:0,retry:1,
    queryFn:async({signal})=>{
      const res=await fetch(`${import.meta.env.VITE_API_BASE_URL||""}/api/invoices/${selectedId}/payment-history?receiptEvents=1`,
        {signal,cache:"no-store",headers:{Authorization:"Bearer "+sessionStorage.getItem("auth_token")}});
      if(!res.ok)throw new Error("Receipt events unavailable");
      return res.json() as Promise<{receiptId:number;receiptNumber:string;date:string|number;kind:string;cents:number;beforeCents?:number}[]>;
    }
  });
  const eventNames:Record<string,string>={
    draft:tr("مسودة سند","Draft receipt"),paid:tr("قبض","Received payment"),amount:tr("تعديل المبلغ","Amount changed"),
    link:tr("ربط السند","Linked receipt"),cancel:tr("إلغاء","Cancelled"),trash:tr("نقل للسلة","Moved to trash"),
    cancelledRecord:tr("سند ملغى","Cancelled receipt"),apply:tr("تخصيص دفعة","Allocated"),release:tr("إعادة للرصيد","Released"),
    received:tr("استلام شيك","Cheque received"),deposited:tr("إيداع شيك","Deposited"),cleared:tr("تحصيل شيك","Cleared"),returned:tr("ارتجاع شيك","Returned")
  };
  const openOtherReceipt=(path:string)=>{
    const values=getValues();
    if(!isEdit&&!values.invoiceId&&!values.amount&&!values.notes&&values.paymentMethod==="cash"&&values.status==="draft"&&
       values.receiptDate===todayQatar()&&!bank&&!serial)markChangesSaved();
    setLocation(path);
  };
  useEffect(()=>{
    if(!isEdit && !isDirty && !initializedInvoiceId.current && linkedInvoice?.status==="issued" &&
      !balances.isFetching&&!balances.isError&&linkedChoice.openId&&invoiceIdFromUrlNumber)
      setLocation(`/receipts/${linkedChoice.openId}/edit`,{replace:true});
  },[isEdit,isDirty,linkedInvoice?.status,balances.isFetching,balances.isError,linkedChoice.openId,invoiceIdFromUrlNumber,setLocation]);
  const originalInvoiceId = Number(existing?.invoiceId || 0);
  const isOriginal = (id:number) => isEdit && id>0 && id===originalInvoiceId;
  const canCollect = (id:number) => !balances.isError && (byId.get(id)?.remaining ?? 0)>0;
  useEffect(() => {
    if (isEdit || !invoiceIdFromUrlNumber || !linkedInvoice || linkedInvoice.status!=="issued" || !linkedBalance || linkedBalance<=0 || balances.isFetching || balances.isError || initializedInvoiceId.current === invoiceIdFromUrlNumber || isDirty) return;
    initializedInvoiceId.current = invoiceIdFromUrlNumber;

    const linkedClient = (clients ?? []).find(
      (c) => Number(c.id) === Number(linkedInvoice.clientId)
    );

    setValue("invoiceId", Number(linkedInvoice.id), { shouldValidate: true });
    setValue(
      "invoiceNumber",
      linkedInvoice.invoiceNumber || ""
    );
    setValue("clientId", Number(linkedInvoice.clientId), { shouldValidate: true });
    setValue(
      "clientName",
      linkedInvoice.clientName ||
      linkedClient?.name ||
      "",
      { shouldValidate: true }
    );
    setValue("amount", linkedBalance, { shouldValidate:true });
  }, [invoiceIdFromUrlNumber,isEdit,linkedInvoice,clients?.length,setValue,isDirty,linkedBalance,balances.isFetching,balances.isError]);

  const selectedClientId = watch("clientId");
  const effectiveClientId = selectedClientId || existing?.clientId;
  const clientInvoices = (invoices ?? []).filter(inv =>
    Number(inv.clientId) === Number(effectiveClientId) &&
    ((inv.status === "issued" && canCollect(Number(inv.id))) ||
      (isOriginal(Number(inv.id)) && (inv.status === "issued" || inv.status === "paid")))
  );
  useEffect(() => {
    if (!existing || !isEdit || isDirty) return;

    const matchedInvoice = invoices?.find(inv => Number(inv.id) === Number(existing.invoiceId));
    reset({
      ...receiptFormValues(existing),
      clientName: existing.clientName || matchedInvoice?.clientName || "",
      invoiceNumber: existing.invoiceNumber || matchedInvoice?.invoiceNumber || "",
    });
  }, [existing, isEdit, isDirty, invoices, reset]);

    useEffect(() => {
      const currentInvoiceId = watch("invoiceId");

      if (!currentInvoiceId || !invoices || invoices.length === 0) return;

      const invoice = invoices.find(
        (i) => Number(i.id) === Number(currentInvoiceId)
      );

      if (!invoice) return;

      if (!watch("invoiceNumber") && invoice.invoiceNumber) {
        setValue("invoiceNumber", invoice.invoiceNumber ?? "", {
          shouldValidate: true,
        });
      }
    }, [watch("invoiceId"), invoices?.length, setValue]);

  async function confirmLinkedAmount(data: {
    clientId: number | null; invoiceId?: number | null; amount: number;
  }, savePath: string) {
    if (!data.invoiceId || !window.electronAPI?.checkLedgerHealth || hasPendingDesktopSave(savePath)) return true;
    const { remainingAmount } = await customFetch<{ remainingAmount: number }>(
      "/api/receipts/check-balance", {
        method: "POST",
        body: JSON.stringify({
          clientId: data.clientId, invoiceId: data.invoiceId, amount: data.amount,
          ...(isEdit ? { receiptId } : {}),
        }),
        responseType: "json",
      },
    );
    const currency = (amount: number) => formatCurrency(amount, undefined, lang);
    const after = Math.round((remainingAmount - data.amount) * 100) / 100;
    return window.confirm(tr(
      `المتبقي على الفاتورة: ${currency(remainingAmount)}\nمبلغ السند: ${currency(data.amount)}\nالمتبقي بعد القبض: ${currency(after)}\nهل تريد المتابعة؟`,
      `Outstanding: ${currency(remainingAmount)}\nReceipt amount: ${currency(data.amount)}\nBalance after receipt: ${currency(after)}\nContinue?`,
    ));
  }

  const onSubmit = async (data: ReceiptFormValues) => {
    if(data.invoiceId && !isOriginal(Number(data.invoiceId)) &&
      (balances.isFetching || !canCollect(Number(data.invoiceId)) || !clientInvoices.some(i=>Number(i.id)===Number(data.invoiceId)))) {
      toast({title:tr("راجع المتبقي على الفاتورة قبل الحفظ","Check the invoice balance before saving"),variant:"destructive"});
      return;
    }
    if(data.invoiceId && !isOriginal(Number(data.invoiceId)) && data.status!=="cancelled" &&
       Number(data.amount)>receiptChoice(byId.get(Number(data.invoiceId))).amount){
      toast({title:tr("المبلغ أكبر من المتاح بعد المسودات","Amount exceeds available balance after drafts"),variant:"destructive"});
      return;
    }
    if(mayReturn&&blank){setReturnDialog(true);return;}
    if(lookupWarning){toast({title:lookupWarning,variant:"destructive"});return;}
    if(saved)data={...data,receiptDate:saved.received};
    if(blank)data={...data,status:"draft"};
    if(tracking&&!blank&&(!bank.trim()||!serial.trim()||!due||!data.receiptDate||!data.clientId)){
      toast({title:tr("أكمل بيانات الشيك والعميل والتواريخ","Complete cheque, client and date fields"),variant:"destructive"});
      return;
    }
    if (data.clientId && !data.invoiceId && ((tracking&&!blank&&!(original&&keepPlan&&Number(data.clientId)===Number(existing?.clientId)))||(!isEdit&&data.status === "issued"))) {
      allocationRequestId.current ||= chequeUUID();
      setAllocationSelection([]);
      setAllocationDraft(data);
      return;
    }
    await saveReceipt(data);
  };

  const saveReceipt = async (data: ReceiptFormValues, lines?: typeof allocationLines) => {
    const submittedReceiptValues = getValues();
    const submittedReceiptSnapshot = JSON.stringify(submittedReceiptValues);
    try {
      const invoice = invoices?.find(item => Number(item.id) === Number(data.invoiceId)) ??
        (linkedInvoice?.id === Number(data.invoiceId) ? linkedInvoice : undefined);
      if (data.invoiceId && invoice && Number(invoice.clientId) !== Number(data.clientId)) {
        reportLedgerHealth("receipt-client-mismatch", "receipt", invoice.id);
        toast({ title: tr("عميل السند مختلف عن عميل الفاتورة", "Receipt and invoice customers differ"),
          description: tr("اختر عميل الفاتورة أو اربط سند القبض بفاتورة العميل المحدد.", "Select the invoice customer or link a different invoice."), variant: "destructive" });
        return;
      }
      if(tracking&&(!blank||original)&&data.paymentMethod==="check"){
        if(original&&chequeState!==original.state&&(blank||original.state==="cleared")&&!window.confirm(tr("سيتم عكس أي قبض سابق وإزالة التوزيع القديم. هل تريد المتابعة؟","Reverse any previous posting and remove the old allocation?")))return;
        try{
          if(finalState&&!window.confirm(chequeState==="cleared"?
            tr("هل تأكدت من تحصيل قيمة الشيك في البنك؟ سيتم احتساب المبلغ الآن.","Has the bank cleared this cheque? This will post the amount."):
            tr("هل تؤكد تسجيل الشيك كمرتجع؟","Confirm returned cheque?")))return;
          chequeRef.current ||= chequeUUID();
          const chequeResult=await chequeRequest<{id:number;receiptId:number}>({action:original?"revise":existing?"registerDraft":"create",revision:original?.revision,asDraft:blank,keepPlan,invoiceId:data.invoiceId?Number(data.invoiceId):null,ref:chequeRef.current,clientId:Number(data.clientId),
            ...(existing?{draft:{id:existing.id,number:existing.receiptNumber,clientId:Number(existing.clientId),
              invoiceId:existing.invoiceId??null,amount:Number(existing.amount),method:existing.paymentMethod,
              date:existing.receiptDate,notes:existing.notes??""}}:{}),
            amount:Number(data.amount),notes:data.notes,received:data.receiptDate,due,bank,serial,...(correcting?{confirmSharedReceipt:saved.receiptId,priorCents:allocated}:{}),chequeTotal:chequeTotal===""?Number(data.amount):Number(chequeTotal),deposited:deposited||null,finish:finalState?chequeState:null,date:finalDate,
            lines:data.invoiceId?[{invoiceId:Number(data.invoiceId),cents:Math.round(Number(data.amount)*100)}]:lines||[]});
          setAllocationDraft(null);
          markChangesSaved();
          reset(data);
          void queryClient.invalidateQueries();
          if(blank){toast({title:tr("تم حفظ المسودة","Draft saved")});setLocation("/receipts");return;}
          toast({title:tr("تم تسجيل الشيك","Cheque registered")+" CH-"+chequeResult.id});
          setLocation("/cheque-register");
          try {await openPrintPreview("#/receipts/"+chequeResult.receiptId+"/print");}
          catch {toast({title:tr("تم الحفظ. اطبع السند من سجل الشيكات","Saved. Print from the cheque register.")});}
        }catch(e){
          setAllocationDraft(null);
          toast({title:String(e),variant:"destructive"});
        }
        return;
      }
      if (data.status === "issued" && !(await confirmLinkedAmount(data, isEdit ? `/api/receipts/${receiptId}` : "/api/receipts"))) return;
      const updateReceiptDate = existing?.status === "draft" && data.status === "issued"
        ? await paymentDates.ask(data.receiptDate,data.paymentMethod) : false;
      if(updateReceiptDate === null)return;
      const payload = {
        updateReceiptDate,
        clientId: Number(data.clientId),
        clientName: data.clientName?.trim() || null,
        invoiceId: data.invoiceId ? Number(data.invoiceId) : null,
        amount: Number(data.amount),
        paymentMethod: data.paymentMethod,
        status: data.status,
        notes: data.notes?.trim() || null,
        receiptDate: data.receiptDate,
        ...(lines?.length ? { allocation: { requestId: allocationRequestId.current, lines } } : {}),
      };

      let postedReceipt;

      if (isEdit) {
        postedReceipt = await updateMutation.mutateAsync({ id: receiptId, data: payload });
      } else {
        postedReceipt = await createMutation.mutateAsync({ data: payload });
      }

      const savedReceiptKey = getGetReceiptQueryKey(postedReceipt.id);
      await queryClient.cancelQueries({ queryKey: savedReceiptKey, exact: true });
      queryClient.setQueryData<Receipt>(savedReceiptKey, previous => ({
        ...previous,
        ...postedReceipt,
        status: postedReceipt.status ?? data.status,
        clientName: postedReceipt.clientName || data.clientName || "",
        invoiceNumber: postedReceipt.invoiceNumber || data.invoiceNumber || null,
      }));

      allocationRequestId.current = "";
      setAllocationDraft(null);
      void queryClient.invalidateQueries({
        predicate: ({ queryKey }) => {
          const key = queryKey[0];
          return typeof key === "string" && /receipts|invoices|statement|ledger|wallet|payment/i.test(key);
        },
      });
      window.dispatchEvent(new Event("ledger-receipt-saved"));
      if (JSON.stringify(getValues()) === submittedReceiptSnapshot) {
        markChangesSaved();
        reset({ ...submittedReceiptValues, receiptDate: postedReceipt.receiptDate || data.receiptDate, status: postedReceipt.status ?? data.status });
      }

      toast({
        title: tr("تم الحفظ", "Saved"),
        description: isEdit ? tr("تم تحديث سند القبض بنجاح", "Receipt updated successfully") : tr("تم إنشاء سند القبض بنجاح", "Receipt created successfully"),
      });
      if(blank){setLocation("/receipts");return;}
      if (!isEdit && (lines?.length || window.electronAPI?.checkLedgerHealth)) {
        setLocation(`/receipts/${postedReceipt.id}/edit`);
      }
      if (window.electronAPI?.openExternalPrintWindow) {
        try {
          await openPrintPreview(`#/receipts/${postedReceipt.id}/print`);
        } catch (printError) {
          reportLedgerHealth("print-preview", "print");
          console.error("Receipt print preview error:", printError);
        }
      }

    } catch (err) {
  console.error("Receipt save error:", err);

    if((err as { status?: number })?.status===409)void balances.refetch();
    if (lines?.length && (err as { status?: number })?.status === 409) {
      void available.refetch();
    }

    const errorData = (err as any)?.data;
    const conflictReceiptId = Number(errorData?.receiptId);

    if ((err as any)?.status === 409 && conflictReceiptId > 0) {
      toast({
        title: tr("سند موجود", "Receipt already exists"),
        description: (
          <>
            {tr("يوجد سند قبض مرتبط مسبقاً بهذه الفاتورة", "A receipt is already linked to this invoice")}
            {Number(data.invoiceId) > 0 && (
              <>
                {" "}
                <Link href={`/invoices/${Number(data.invoiceId)}/edit`} className="font-medium underline underline-offset-2">
                  <bdi>{data.invoiceNumber ||
                    invoices?.find((invoice) => Number(invoice.id) === Number(data.invoiceId))?.invoiceNumber ||
                    tr("فتح الفاتورة", "Open invoice")}</bdi>
                </Link>
              </>
            )}
            <Link href={`/receipts/${conflictReceiptId}/edit`} className="mt-1 block underline underline-offset-2">
              {tr("فتح سند القبض الموجود", "Open existing receipt")}
            </Link>
          </>
        ),
      });
      return;
    }

    const backendError =
      errorData?.error ||
      errorData?.errorEn ||
      (err as any)?.message ||
      tr(
        "فشل حفظ سند القبض",
        "Failed to save receipt"
      );

    toast({
      title: tr("تعذر حفظ سند القبض", "Unable to save receipt"),
      description: typeof errorData?.remainingAmount === "number"
        ? tr(`المتبقي الآن ${formatCurrency(errorData.remainingAmount, undefined, lang)}. خفّض مبلغ السند وأعد المحاولة.`,
          `Current balance is ${formatCurrency(errorData.remainingAmount, undefined, lang)}. Lower the receipt amount and try again.`)
        : backendError,
      variant: "destructive",
    });
  }

  };

  const handleIssue = async () => {
    if (tracking || !isEdit || !receiptId) return;

    try {
      if (existing && !(await confirmLinkedAmount({
        clientId: Number(existing.clientId), invoiceId: Number(existing.invoiceId), amount: Number(existing.amount),
      }, `/api/receipts/${receiptId}/issue`))) return;
      if (!existing) return;
      const update = await paymentDates.ask(existing.receiptDate,existing.paymentMethod);
      if (update === null) return;
      const issued = await issueReceipt(receiptId,update);
      if(historyOpen&&selectedId)void events.refetch();
      void balances.refetch();
      await queryClient.cancelQueries({ queryKey: receiptQueryKey, exact: true });
      queryClient.setQueryData<Receipt>(receiptQueryKey, previous => previous && ({ ...previous, ...issued }));
      void queryClient.invalidateQueries({ queryKey: receiptQueryKey, exact: true });
      queryClient.invalidateQueries({ queryKey: getListReceiptsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      reset({
        clientId: Number(issued.clientId),
        clientName: issued.clientName || watch("clientName") || "",
        invoiceId: issued.invoiceId ? Number(issued.invoiceId) : undefined,
        invoiceNumber: issued.invoiceNumber || watch("invoiceNumber") || "",
        amount: Number(issued.amount),
        paymentMethod: issued.paymentMethod as "cash" | "transfer" | "check",
        status: "issued",
        notes: issued.notes ?? "",
        receiptDate: issued.receiptDate,
      });
      toast({
        title: tr("تم إصدار السند", "Receipt issued"),
        description: issued.invoiceId
          ? tr("تم تطبيق مبلغ السند على الفاتورة المرتبطة", "The receipt amount was applied to the linked invoice")
          : undefined,
      });
    } catch (err) {
      toast({
        title: tr("تعذر إصدار السند", "Failed to issue receipt"),
        description: (err as any)?.data?.error || (err as any)?.data?.errorEn || tr("راجع بيانات السند والمتبقي على الفاتورة", "Check the receipt details and remaining invoice balance"),
        variant: "destructive",
      });
    }
  };

  const selectedInvoiceNumber =
    watch("invoiceNumber") ||
    (Number(watch("invoiceId"))===invoiceIdFromUrlNumber ? linkedInvoice?.invoiceNumber : "") ||
    clientInvoices.find(
      (inv) => Number(inv.id) === Number(watch("invoiceId"))
    )?.invoiceNumber ||
    "";

  const selectedClientName =
    watch("clientName") ||
    linkedInvoice?.clientName ||
    (clients ?? []).find(
      (c) => Number(c.id) === Number(watch("clientId") || linkedInvoice?.clientId || 0)
    )?.name ||
    "";

  async function confirmAllocation(apply: boolean) {
    if (!allocationDraft || savingAllocation.current) return;
    savingAllocation.current = true;
    setAllocationBusy(true);
    try {
      await saveReceipt(allocationDraft, apply ? allocationLines : undefined);
    } finally {
      savingAllocation.current = false;
      setAllocationBusy(false);
    }
  }

  if (!isEdit && invoiceIdFromUrlNumber && !initializedInvoiceId.current &&
      (!linkedInvoice || linkedInvoice.status!=="issued" || balances.isFetching || !canCollect(invoiceIdFromUrlNumber))) {
    return <div className="space-y-3 p-4" role="status">
      <p>{invoiceLoadFailed||balances.isError ? tr("تعذر تحميل رصيد الفاتورة","Could not load invoice balance") :
        !linkedInvoice||balances.isFetching ? tr("جارٍ التحقق من الرصيد…","Checking balance…") :
        linkedInvoice.status==="draft" ? tr("يجب إصدار الفاتورة أولًا","Issue the invoice first") :
        tr("لا يوجد مبلغ مستحق للقبض على هذه الفاتورة","No outstanding amount on this invoice")}</p>
      <Link className="underline" href="/invoices">{tr("العودة إلى الفواتير","Back to invoices")}</Link>
    </div>;
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Link href="/receipts">
          <Button variant="ghost" size="icon">
            {isAR ? <ArrowRight className="w-5 h-5" /> : <ArrowLeft className="w-5 h-5" />}
          </Button>
        </Link>
        <div>
          <h1 className="text-2xl font-bold">{isEdit ? tr("تعديل سند القبض", "Edit Receipt") : tr("سند قبض جديد", "New Receipt")}</h1>
          {existing?.receiptNumber && (
            <p className="text-sm font-medium">
              {tr("رقم السند", "Receipt number")}{" "}
              <bdi dir="ltr" className="font-mono">{existing.receiptNumber}</bdi>
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {isEdit ? tr("تعديل بيانات السند", "Edit receipt details") : tr("إنشاء سند قبض جديد", "Create a new receipt")}
          </p>
        </div>
      </div>

      {paymentDates.dialog}
      {mayReturn&&<Dialog open={returnDialog} onOpenChange={v=>{if(!returnBusy)setReturnDialog(v)}}>
        <DialogContent dir={isAR?"rtl":"ltr"} className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{tr("إعادة السند إلى مسودة","Restore receipt to draft")}</DialogTitle>
            <DialogDescription>{tr("سيعود السند المحفوظ بنفس رقمه ومبلغه. لن تُحفظ التعديلات الحالية. يُزال الشيك من السجل النشط عند فصل آخر سند.","Restore the saved number and amount. Unsaved edits will be discarded. The last removal closes the cheque.")}</DialogDescription>
          </DialogHeader>
          <div className="rounded-lg bg-muted p-3 text-sm">
            <bdi>{existing?.receiptNumber}</bdi> · {tr("شيك رقم ","Cheque ")}<bdi>{original.serial}</bdi>
            <div className="mt-2 text-lg font-bold">{formatCurrency(Number(existing?.amount),undefined,lang)}</div>
          </div>
          {original.state==="cleared"?<>
            <b>{tr("هل تريد إلغاء المبلغ من حساب العميل؟","Reverse this amount in the client account?")}</b>
            <p className="text-sm">{tr("في الحالتين يُفصل المبلغ عن الفاتورة. الاحتفاظ بالرصيد ينشئ سندًا مستقلًا غير مرتبط بفاتورة بدل القبض السابق.","Both choices release the invoice. Keeping credit replaces the payment with a separate unallocated receipt.")}</p>
            <Button type="button" disabled={returnBusy} variant="destructive" onClick={()=>void returnToDraft("reverse")}>{tr("نعم، عكس القبض","Yes, reverse payment")}</Button>
            <Button type="button" disabled={returnBusy} onClick={()=>void returnToDraft("credit")}>{tr("لا، الاحتفاظ بالمبلغ كرصيد للعميل","No, keep client credit")}</Button>
          </>:<>
            <p>{tr("لم يُحصّل الشيك. لن يتغير رصيد العميل.","Cheque not collected. Client balance stays unchanged.")}</p>
            <Button type="button" disabled={returnBusy} onClick={()=>void returnToDraft("draft")}>{tr("تأكيد الإعادة إلى مسودة","Confirm return to draft")}</Button>
          </>}
          <Button type="button" disabled={returnBusy} variant="outline" onClick={()=>setReturnDialog(false)}>{tr("تراجع","Back")}</Button>
        </DialogContent>
      </Dialog>}
      <Dialog open={allocationDraft !== null} onOpenChange={(open) => {
        if (!open && !allocationBusy) setAllocationDraft(null);
      }}>
        <DialogContent dir={isAR ? "rtl" : "ltr"} className="max-h-[85vh] overflow-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{tr("تحديد الفواتير التي يغطيها السند", "Select invoices this receipt covers")}</DialogTitle>
            <DialogDescription>{tr("يُوزّع المبلغ على الفواتير المحددة من الأقدم، وأي فائض يبقى رصيدًا للعميل.", "Selected invoices are paid oldest first. Any excess remains as customer credit.")}</DialogDescription>
          </DialogHeader>
          {available.isFetching && <p role="status">{tr("جارٍ تحميل الفواتير…", "Loading invoices…")}</p>}
          {available.isError && <div role="alert">
            <p>{tr("تعذّر جلب الأرصدة الحالية. أعد تحميل الفواتير قبل تأكيد التوزيع.", "Current balances could not be loaded. Reload invoices before confirming the allocation.")}</p>
            <Button type="button" variant="outline" onClick={() => void available.refetch()}>{tr("إعادة التحميل", "Reload")}</Button>
          </div>}
          {available.isSuccess && !available.data.length && <p>{tr("لا توجد فواتير صادرة غير مسددة.", "No unpaid issued invoices.")}</p>}
          <div className="max-h-72 divide-y overflow-auto">
            {(available.data ?? []).map(row => {
              const applied = allocationLines.find(line => line.invoiceId === row.id)?.cents ?? 0;
              return <label key={row.id} className="flex flex-wrap items-center gap-3 py-2">
                <input type="checkbox" checked={allocationSelection.includes(row.id)} disabled={allocationBusy}
                  onChange={event => setAllocationSelection(ids => event.target.checked ? [...ids, row.id] : ids.filter(id => id !== row.id))} />
                <bdi>{row.number}</bdi>
                <span>{tr("المتبقي", "Outstanding")} {formatCurrency(row.remainingCents / 100, undefined, lang)}</span>
                {applied > 0 && <span>{tr("التخصيص", "Applied")} {formatCurrency(applied / 100, undefined, lang)}</span>}
              </label>;
            })}
          </div>
          <p>{tr("الرصيد غير المخصص", "Unallocated credit")} {formatCurrency(creditCents / 100, undefined, lang)}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={allocationBusy || !available.isSuccess || available.isFetching || allocationLines.length !== allocationSelection.length || !allocationLines.length}
              onClick={() => void confirmAllocation(true)}>{tr("تأكيد وإصدار السند", "Confirm and issue")}</Button>
            <Button type="button" variant="outline" disabled={allocationBusy}
              onClick={() => void confirmAllocation(false)}>{tr("حفظ دون ربط", "Save without allocation")}</Button>
          </div>
        </DialogContent>
      </Dialog>

      <form
          onSubmit={handleSubmit(
            onSubmit,
            (errors) => {
              console.log("receipt validation errors:", errors);
              toast({
                title: tr("بيانات ناقصة", "Missing information"),
                description: tr("راجع الحقول المطلوبة قبل الحفظ", "Review required fields before saving"),
                variant: "destructive",
              });
            }
          )}
          className="space-y-6 pb-24"
        >
        <div className="bg-card rounded-2xl border border-border p-6 space-y-5">
          {/* Client */}
          <div className="space-y-2">
            <Label>{tr("العميل", "Client")} <span className="text-destructive">*</span></Label>
            <Select
              key={watch("clientId") || linkedInvoice?.clientId || "empty-client"}
              value={String(watch("clientId") || linkedInvoice?.clientId || "")}
              onValueChange={(v) => {
                if(!v || Number(v)===Number(effectiveClientId))return;
                const selectedClient = (clients ?? []).find(c=>String(c.id)===v);
                if(!selectedClient)return;
                if(getValues("invoiceId"))setValue("amount",0,{shouldDirty:true});
                setValue("clientId", Number(v), { shouldValidate:true,shouldDirty:true });
                setValue("clientName",selectedClient.name||"",{shouldDirty:true});
                setValue("invoiceId",null,{shouldDirty:true});
                setValue("invoiceNumber","",{shouldDirty:true});
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder={selectedClientName || tr("اختر العميل", "Select client")} />
              </SelectTrigger>
              <SelectContent
                  position="popper"
                  className="z-[9999] bg-white dark:bg-slate-900 opacity-100 backdrop-blur-none border border-slate-300 shadow-2xl"
                >
                {(clients ?? []).map((c) => (
                  <SelectItem key={c.id} value={String(c.id)}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.clientId && <p className="text-destructive text-xs">{errors.clientId.message}</p>}
          </div>

          {/* Invoice (optional) */}
          <div className="space-y-2">
            <Label>{tr("الفاتورة", "Invoice")} <span className="text-muted-foreground text-xs">{tr("(اختياري - اتركه فارغاً للدفعة المستقلة)", "(optional - leave empty for an independent payment)")}</span></Label>
            <Select
              key={watch("invoiceId") || "none"}
              value={String(watch("invoiceId") || "none")}
              onValueChange={(v) => {
                if(!v)return;
                if(v==="none"){
                  if(getValues("invoiceId"))setValue("amount",0,{shouldDirty:true});
                  setValue("invoiceId",null,{shouldDirty:true});
                  setValue("invoiceNumber","",{shouldDirty:true});
                  return;
                }
                const id=Number(v);
                const invoice=clientInvoices.find(row=>Number(row.id)===id);
                if(!invoice || id===Number(getValues("invoiceId")))return;
                const choice=receiptChoice(byId.get(id));
                if(!isOriginal(id)&&choice.openId){
                  openOtherReceipt(`/receipts/${choice.openId}/edit`);
                  return;
                }
                if(isEdit&&!isOriginal(id)&&choice.drafts.length&&choice.amount>0){
                  openOtherReceipt(`/receipts/new?invoice=${id}&remaining=${choice.amount}`);
                  return;
                }
                const amount=isOriginal(id)?Number(existing?.amount):choice.amount;
                if(amount==null || !Number.isFinite(amount))return;
                setValue("invoiceId",id,{shouldValidate:true,shouldDirty:true});
                setValue("invoiceNumber",invoice.invoiceNumber??"",{shouldDirty:true});
                setValue("amount",amount,{shouldValidate:true,shouldDirty:true});
              }}
              disabled={!effectiveClientId || balances.isFetching}
            >
              <SelectTrigger>
                <SelectValue
                  placeholder={
                    selectedInvoiceNumber ||
                    (effectiveClientId ? tr("اختر فاتورة (اختياري)", "Select invoice (optional)") : tr("اختر العميل أولاً", "Select client first"))
                  }
                />
              </SelectTrigger>
              <SelectContent
                  position="popper"
                  className="z-[9999] bg-white dark:bg-slate-900 opacity-100 backdrop-blur-none border border-slate-300 shadow-2xl"
                >
                <SelectItem value="none">{tr("بدون فاتورة (دفعة مستقلة)", "No invoice (independent payment)")}</SelectItem>
                {clientInvoices.map((inv) => (
                  <SelectItem key={inv.id} value={String(inv.id)}>
                    {inv.invoiceNumber} · {inv.status==="paid" ? tr("مدفوعة","Paid") :
                      byId.get(Number(inv.id))?.partiallyPaid ? tr("مسددة جزئيًا","Partially paid") : tr("صادرة","Issued")}
                    {byId.has(Number(inv.id)) && !balances.isError &&
                      " · "+tr("المتبقي","Remaining")+" "+formatCurrency(inv.status==="paid"?0:byId.get(Number(inv.id))!.remaining, undefined, lang)}
                    {byId.get(Number(inv.id))?.receiptDrafts?.map(d=>
                      <span key={d.id} className="font-medium text-amber-700 dark:text-amber-400"> · {tr("سند مسودة رقم","Draft receipt no.")} <bdi dir="ltr">{d.number}</bdi></span>)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {balances.isError && <button type="button" className="text-sm text-red-600 underline" onClick={()=>void balances.refetch()}>
              {tr("تعذر تحميل الأرصدة، اضغط لإعادة المحاولة","Could not load balances. Retry")}
            </button>}
          </div>

          {/* Amount + Date */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="space-y-2">
              <Label>{tr("المبلغ (ر.ق)", "Amount (QR)")} <span className="text-destructive">*</span></Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                placeholder="0.00"
                {...register("amount", { valueAsNumber: true })}
              />
              {errors.amount && <p className="text-destructive text-xs">{errors.amount.message}</p>}
            </div>

            <div className="space-y-2">
              <Label>{tracking&&!blank?tr("تاريخ استلام الشيك","Cheque received on"):tr("تاريخ السند", "Receipt date")} <span className="text-destructive">*</span></Label>
              {saved?<Input type="date" {...dateInputProps(lang)} readOnly value={saved.received}/>:<Input type="date" {...dateInputProps(lang)} {...register("receiptDate")} />}
              {errors.receiptDate && <p className="text-destructive text-xs">{errors.receiptDate.message}</p>}
            </div>
          </div>

          {/* Payment Method */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="space-y-2">
              <Label htmlFor="receipt-paymentMethod">{tr("طريقة الدفع", "Payment method")} <span className="text-destructive">*</span></Label>
              <Controller
                name="paymentMethod"
                control={control}
                render={({ field }) => (
                  <Select disabled={!!original} value={field.value} onValueChange={method=>{
                    if(method!==field.value)setChequeState("held");
                    field.onChange(method);
                  }}>
                    <SelectTrigger id="receipt-paymentMethod" ref={field.ref} onBlur={field.onBlur}>
                      <SelectValue>
                        {PAYMENT_METHOD_LABELS[field.value]?.[lang]}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent
                        position="popper"
                        className="z-[9999] bg-white dark:bg-slate-900 opacity-100 backdrop-blur-none border border-slate-300 shadow-2xl"
                      >
                      {Object.entries(PAYMENT_METHOD_LABELS).map(([value, label]) => (
                        <SelectItem key={value} value={value}>{isAR ? label.ar : label.en}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </div>

            {tracking?<div className="space-y-2">
              <Label htmlFor="cheque-state">{tr("حالة السند","Receipt status")}</Label>
              <select id="cheque-state" disabled={!!saved&&!original} className="w-full rounded-md border bg-background p-2" value={chequeState} onChange={e=>{if(mayReturn&&e.target.value==="draft"){setReturnDialog(true);return;}setChequeState(e.target.value)}}>
                <option value="draft">{tr("مسودة","Draft")}</option>
                <option value="held">{tr("شيك مستلم","Cheque held")}</option>
                <option value="cleared">{tr("مقبوض","Cleared")}</option>
                <option value="returned">{tr("شيك مرتجع","Returned cheque")}</option>
              </select>
            </div>:<div className="space-y-2">
              <Label htmlFor="receipt-status">{tr("حالة السند", "Receipt status")} <span className="text-destructive">*</span></Label>
              <Controller
                name="status"
                control={control}
                render={({ field }) => (
                  <Select value={field.value} onValueChange={field.onChange}>
                    <SelectTrigger id="receipt-status" ref={field.ref} onBlur={field.onBlur}>
                      <SelectValue>
                        {RECEIPT_STATUS_LABELS[field.value]?.[lang]}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent
                        position="popper"
                        className="z-[9999] bg-white dark:bg-slate-900 opacity-100 backdrop-blur-none border border-slate-300 shadow-2xl"
                      >
                      {Object.entries(RECEIPT_STATUS_LABELS).map(([value, label]) => (
                        <SelectItem key={value} value={value}>{isAR ? label.ar : label.en}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </div>}
          </div>
          {tracking&&!blank&&<fieldset className="grid gap-3 rounded-xl border border-amber-400 p-4 sm:grid-cols-2">
            <legend>{tr("بيانات الشيك","Cheque details")}</legend>
            {original&&!watch("invoiceId")&&Number(selectedClientId)===Number(existing?.clientId)&&<label className="col-span-full flex items-center gap-2">
              <input type="checkbox" checked={keepPlan} onChange={e=>setKeepPlan(e.target.checked)}/>
              {tr("الاحتفاظ بالتوزيع الحالي","Keep current allocation")} {original.invoices?.join(" · ")}
            </label>}
            <label>{tr("البنك","Bank")}<Input required={!saved} maxLength={100} value={bank} onChange={e=>setBank(e.target.value)}/></label>
            <label>{tr("رقم الشيك","Cheque number")}<Input required maxLength={60} value={serial} onChange={e=>setSerial(e.target.value)}/></label>
            <label>{tr("القيمة الإجمالية للشيك (ر.ق)","Total cheque value (QAR)")}
              <Input dir="ltr" type="number" step="0.01" min={Number(watch("amount"))||0.01} placeholder={saved?"":String(watch("amount")||"")} readOnly={!!saved} value={chequeTotal} onChange={e=>setChequeTotal(e.target.value)}/>
              <small>{correcting?tr("الإجمالي المؤكد عند الحفظ","Confirmed on save"):saved?tr("من سجل الشيكات","From register"):tr("أدخل إجمالي الشيك مرة واحدة، أو اتركه فارغًا لسند واحد.","Enter the full amount once. Leave blank for one receipt.")}</small>
            </label>
            <label>{tr("تاريخ الاستحقاق","Due date")}<Input required type="date" readOnly={!!saved} value={due} onChange={e=>setDue(e.target.value)}/></label>
            <label>{tr("تاريخ الإيداع (اختياري)","Deposit date (optional)")}<Input type="date" min={saved?.received||watch("receiptDate")} max={todayQatar()} readOnly={!!saved&&!original} value={deposited} onChange={e=>setDeposited(e.target.value)}/></label>
            {finalState&&<label>{chequeState==="cleared"?tr("تاريخ التحصيل","Clearance date"):tr("تاريخ الارتجاع","Return date")}<Input required type="date" min={deposited||watch("receiptDate")} max={todayQatar()} value={finalDate} onChange={e=>setFinalDate(e.target.value)}/></label>}
            {saved&&!missingTotal&&<div aria-live="polite" className="col-span-full rounded-lg border border-teal-500/40 bg-teal-500/5 p-3">
              <div className="flex flex-wrap justify-between gap-2 text-sm font-semibold">
                <span>{saved.bank} · <bdi>{saved.serial}</bdi></span>
                <span>{tr("السندات السابقة","Prior receipts")} {parts.map(r=>r.receiptNumber).join(" · ")}</span>
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {([ [tr("إجمالي الشيك","Cheque total"),fullCents],
                    [tr("المخصوم لسندات سابقة","Already allocated"),allocated],
                    [tr("المتاح لهذا السند","Available"),chequeAvailable],
                    [tr("المتبقي بعد هذا السند","Remaining after receipt"),chequeAfter] ] as [string,number][]).map(([label,value])=>
                  <div key={label} className="rounded-md bg-background p-2 text-center"><dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd dir="ltr" className={value<0?"font-bold text-destructive":"font-bold tabular-nums"}>{value<0?"—":showMoney(value)}</dd></div>)}
              </dl>
              {canCorrect&&<label className="mt-3 flex items-center gap-2 font-semibold">
                <input type="checkbox" checked={correcting} onChange={e=>setConfirmation(e.target.checked?correctionKey:"")}/>
                {tr("أؤكد أن الشيك نفسه يغطي السندين وأن قيمته المطبوعة هي ","I confirm the same cheque covers both receipts and its face value is ")}
                <bdi>{showMoney(allocated+receiptCents)}</bdi>
              </label>}
            </div>}
            {lookupWarning&&<div role="status" className="col-span-full text-sm font-semibold text-amber-700">{lookupWarning}
              {savedParts.isError&&<button type="button" className="mx-2 underline" onClick={()=>void savedParts.refetch()}>{tr("إعادة المحاولة","Retry")}</button>}</div>}
            <p className="col-span-full text-sm">{tr("يتبع تاريخ السند آخر حركة للشيك. يُحتسب المبلغ عند تأكيد التحصيل فقط.","The voucher date follows the latest cheque movement. Only confirmed clearance posts payment.")}</p>
          </fieldset>}

          {isEdit&&!tracking&&selectedMethod==="check"&&<p className="text-amber-700">{tr("هذا السند مقبوض أو ملغى. حالات الشيك متاحة عند إنشاء سند أو تعديل مسودة.","For cheque tracking, use a new receipt or a draft.")}</p>}
          {/* Notes */}
          <div className="space-y-2">
            <Label>{tr("ملاحظات", "Notes")}</Label>
            <Textarea placeholder={tr("أي ملاحظات إضافية...", "Any additional notes...")} rows={3} {...register("notes")} />
          </div>
        </div>

        {selectedId>0 && (
          <section className="overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-sm">
            <button type="button" aria-expanded={historyOpen} aria-controls="receipt-history-content"
              onClick={()=>setHistoryOpen(open=>!open)}
              className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-4 text-start hover:bg-muted/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2">
              <span className="flex flex-wrap items-center gap-2 font-semibold">
                {tr("سجل أحداث الفاتورة والسندات","Invoice and receipt history")}
                <bdi dir="ltr" className="rounded-md bg-muted px-2 py-1 text-xs font-medium">{selectedInvoiceNumber}</bdi>
              </span>
              <span className="flex items-center gap-2 text-sm font-medium text-primary">
                {historyOpen?tr("طي السجل","Collapse"):tr("عرض السجل","Expand")}
                <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8"
                  className={`h-4 w-4 transition-transform ${historyOpen?"rotate-180":""}`}>
                  <path d="m5 8 5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
            </button>
            {!balances.isError && byId.has(selectedId) && (
              <dl className="mx-5 mb-4 grid gap-2 rounded-xl bg-muted/40 p-3 text-sm sm:grid-cols-3">
                {[
                  {label:tr("المتبقي على الفاتورة","Outstanding"),value:byId.get(selectedId)!.remaining,color:"text-foreground"},
                  {label:tr("إجمالي المسودات","Draft total"),value:selectedChoice.drafts.reduce((n,d)=>n+d.cents,0)/100,color:"text-amber-700 dark:text-amber-400"},
                  {label:tr("المتاح لسند جديد","Available for a new receipt"),value:selectedChoice.amount,color:"text-blue-700 dark:text-blue-400"}
                ].map(item=><div key={item.label} className="flex flex-wrap items-center justify-between gap-1 px-2 sm:flex-col sm:items-start">
                  <dt className="text-xs text-muted-foreground">{item.label}</dt>
                  <dd className={`font-semibold tabular-nums ${item.color}`}><bdi dir="ltr">{formatCurrency(item.value,undefined,lang)}</bdi></dd>
                </div>)}
              </dl>
            )}
            <div hidden={!historyOpen} id="receipt-history-content" className="space-y-3 border-t px-5 py-4">
              {selectedChoice.drafts.map(d=><div key={d.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>{tr("سند مسودة رقم","Draft receipt no.")} <bdi dir="ltr" className="font-medium">{d.number}</bdi> · <bdi dir="ltr">{formatCurrency(d.cents/100,undefined,lang)}</bdi></span>
                {d.id===receiptId?<span className="text-muted-foreground">{tr("السند الحالي","Current receipt")}</span>:
                <button type="button" className="rounded-lg border px-3 py-1 text-blue-700 dark:text-blue-300" onClick={()=>openOtherReceipt(`/receipts/${d.id}/edit`)}>{tr("فتح المسودة","Open draft")}</button>}
              </div>)}
              {isEdit&&selectedChoice.drafts.length>0&&selectedChoice.amount>0&&!balances.isError&&<button type="button" className="rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground" onClick={()=>openOtherReceipt(`/receipts/new?invoice=${selectedId}&remaining=${selectedChoice.amount}`)}>
                {tr("سند جديد بالباقي","New receipt for balance")}
              </button>}
              {events.isError?<button type="button" className="text-sm text-red-600" onClick={()=>void events.refetch()}>{tr("تعذر تحميل الأحداث، اضغط للمحاولة","History unavailable. Retry")}</button>:
              events.data?.length?<div className="max-h-48 overflow-auto rounded-lg border">
                <table className="w-full text-start text-xs">
                  <thead className="sticky top-0 bg-muted"><tr>{[tr("التاريخ","Date"),tr("الحدث","Event"),tr("رقم السند","Receipt"),tr("المبلغ","Amount")].map(h=><th className="p-2 text-start" key={h}>{h}</th>)}</tr></thead>
                  <tbody>{events.data.map((e,index)=><tr className="border-t" key={index}>
                    <td className="whitespace-nowrap p-2"><bdi dir="ltr">{new Date(e.date).toLocaleDateString("en-GB",{timeZone:"Asia/Qatar"})}</bdi></td>
                    <td className={`p-2 font-medium ${["cancel","cancelledRecord","returned","trash"].includes(e.kind)?"text-red-600":["paid","cleared","apply"].includes(e.kind)?"text-green-700 dark:text-green-400":""}`}>{eventNames[e.kind]||e.kind}</td>
                    <td className="p-2"><bdi dir="ltr">{e.receiptNumber}</bdi></td>
                    <td className="whitespace-nowrap p-2"><bdi dir="ltr">{e.beforeCents!=null&&e.beforeCents!==e.cents?formatCurrency(e.beforeCents/100,undefined,lang)+" → ":""}{formatCurrency(e.cents/100,undefined,lang)}</bdi></td>
                  </tr>)}</tbody>
                </table>
              </div>:<p className="text-sm text-muted-foreground">{events.isFetching?tr("جارٍ التحميل…","Loading…"):tr("لا توجد حركات سندات سابقة","No earlier receipt events")}</p>}
            </div>
          </section>
        )}

        {/* Action bar */}
        <div className="fixed bottom-6 right-6 left-6 md:right-[18rem] flex gap-3 justify-end z-10">
          {mayReturn&&<Button type="button" variant="outline" disabled={returnBusy||isSubmitting} className="bg-background text-red-600 shadow-lg" onClick={()=>setReturnDialog(true)}>{tr("إعادة السند إلى مسودة","Restore to draft")}</Button>}
          <Link href="/receipts">
            <Button type="button" variant="outline" className="bg-background shadow-lg">
              {tr("إلغاء", "Cancel")}
            </Button>
          </Link>
          <Button
            type="submit"
            disabled={isSubmitting}
            className="gap-2 shadow-lg shadow-primary/20"
          >
            <Save className="w-4 h-4" />
            {isSubmitting ? tr("جارٍ الحفظ...", "Saving...") : blank ? tr("حفظ المسودة","Save draft") : tracking ? tr("حفظ السند وطباعته","Save and print receipt") : isEdit ? tr("تحديث السند", "Update receipt") : tr("حفظ وطباعة", "Save and print")}
          </Button>
          {isEdit && !tracking && watch("status") === "draft" && (
            <Button
              type="button"
              disabled={isSubmitting}
              onClick={handleIssue}
              className="gap-2 bg-emerald-700 text-white hover:bg-emerald-800 shadow-lg shadow-emerald-700/20"
            >
              <Printer className="w-4 h-4" />
              {tr("إصدار السند", "Issue receipt")}
            </Button>
          )}
        </div>
        {/* Spacer for fixed bar */}
        <div className="h-20" />
      </form>
    </div>
  );
}
