import {useMemo,useState} from "react";
import {Link} from "wouter";
import {useQueryClient} from "@tanstack/react-query";
import {BookOpen,CalendarDays,CheckCircle2,CornerDownLeft,Eye,EyeOff,RefreshCw,Search} from "lucide-react";
import {useAuth} from "@/lib/auth-context";
import {useLanguage} from "@/lib/language-context";
import {Button} from "@/components/ui/button";
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription} from "@/components/ui/dialog";
import {chequeRequest,todayQatar,useCheques} from "./cheques";

type Part=NonNullable<ReturnType<typeof useCheques>["data"]>[number];
type Action="deposit"|"clear"|"return";
type Filter="all"|"held"|"due"|"cleared"|"returned";
function groupCheques(rows:Part[]){
  const groups=new Map<string,Part[]>();
  for(const row of rows){
    const key=JSON.stringify([row.clientId,row.bank.toLowerCase(),row.serial.toLowerCase()]);
    const parts=groups.get(key);
    if(parts)parts.push(row);else groups.set(key,[row]);
  }
  const state=(p:Part)=>p.state==="pending"?"held":p.state;
  return [...groups.entries()].map(([key,parts])=>{
    const first=parts[0],total=first.totalCents,allocated=parts.reduce((n,p)=>n+p.cents,0);
    const invalid=!Number.isSafeInteger(total)||total<allocated||parts.some(p=>
      p.totalCents!==total||!Number.isSafeInteger(p.cents)||p.cents<=0||p.removed!=null||
      !p.receiptId||!p.receiptNumber||state(p)!==state(first)||p.received!==first.received||
      p.due!==first.due||p.deposited!==first.deposited||p.posting!==(state(p)==="held"?"draft":state(p)==="cleared"?"issued":"cancelled"));
    const search=[first.bank,first.client,first.serial,...parts.flatMap(p=>[p.receiptNumber,...p.lines.map(l=>l.number)])].join(" ").toLowerCase();
    return {key,first,parts,total,allocated,remaining:total-allocated,invalid,state:state(first),search};
  }).sort((a,b)=>Number(b.state==="held")-Number(a.state==="held")||
    (a.state==="held"?a.first.due.localeCompare(b.first.due):0)||b.first.id-a.first.id);
}
type Group=ReturnType<typeof groupCheques>[number];
export default function ChequeRegister(){
  const {lang,currencySymbol}=useLanguage(),ar=lang==="ar",t=(a:string,b:string)=>ar?a:b;
  const {user,can}=useAuth(),qc=useQueryClient(),query=useCheques();
  const [q,setQ]=useState(""),[filter,setFilter]=useState<Filter>("all"),[show,setShow]=useState(false);
  const [op,setOp]=useState<{g:Group;action:Action;date:string}|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[message,setMessage]=useState("");
  const groups=useMemo(()=>groupCheques(query.data??[]),[query.data]);
  if(!user||user.role==="client"||(user.role!=="admin"&&!(can("canEditInvoices")&&can("canEditReceipts"))))
    return <p role="alert">{t("لا توجد صلاحية لعرض سجل الشيكات","Access denied")}</p>;
  const today=todayQatar();
  const money=(n:number)=>!show?"••••":Number.isSafeInteger(n)?(n/100).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):"—";
  const date=(value:string)=>value?value.split("-").reverse().join("/"):"—";
  const scope=groups.filter(g=>g.search.includes(q.trim().toLowerCase()));
  const due=(g:Group)=>g.state==="held"&&g.first.due<=today;
  const matches=(g:Group,k:Filter)=>k==="all"||(k==="due"?due(g):g.state===k);
  const visible=scope.filter(g=>matches(g,filter));
  const cards=[
    ["all",t("كل الشيكات","All cheques"),BookOpen,"bg-slate-500/10 text-foreground"],
    ["held",t("شيكات مستلمة","Received"),CalendarDays,"bg-blue-500/10 text-blue-700 dark:text-blue-300"],
    ["due",t("حل استحقاقها","Due"),CalendarDays,"bg-amber-500/10 text-amber-800 dark:text-amber-300"],
    ["cleared",t("مقبوضة","Cleared"),CheckCircle2,"bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"],
    ["returned",t("مرتجعة","Returned"),CornerDownLeft,"bg-rose-500/10 text-rose-700 dark:text-rose-300"]
  ] as const;
  const actions={deposit:t("تسجيل الإيداع","Record deposit"),clear:t("تأكيد التحصيل","Confirm clearance"),return:t("ارتجاع الشيك","Return cheque")};
  async function confirm(){
    if(!op||busy||!op.date)return;
    const {g,action,date}=op;
    setBusy(true);setError("");
    try{
      await chequeRequest({id:g.first.id,expected:g.first.state,action,date,
        registerSnapshot:g.parts.map(p=>[p.id,p.receiptId,p.state,p.cents,p.totalCents,p.received,p.due,p.deposited,p.ref,p.serial,p.bank,p.clientId])});
      setMessage(actions[action]+" · "+g.first.serial);setOp(null);
      await qc.invalidateQueries();
    }catch(e){setError(String(e));void query.refetch();}
    finally{setBusy(false);}
  }
  return <main dir={ar?"rtl":"ltr"} className="space-y-4 min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-bold">{t("سجل الشيكات","Cheque register")}</h1>
      <div className="flex gap-2">
        <button type="button" className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium transition-all ${show ? "bg-white/90 dark:bg-white/10 border-border text-slate-700 dark:text-white hover:bg-white dark:hover:bg-white/20" : "bg-amber-100 dark:bg-white/10 border-amber-200 dark:border-border text-amber-800 dark:text-white hover:bg-amber-200 dark:hover:bg-white/20"}`} data-ledger-action="amount" onClick={()=>setShow(!show)}>{show?<EyeOff size={16}/>:<Eye size={16}/>}{show?t("إخفاء المبالغ","Hide amounts"):t("إظهار المبالغ","Show amounts")}</button>
        <Button data-ledger-action="refresh" variant="outline" disabled={query.isFetching} onClick={()=>void query.refetch()}><RefreshCw size={16}/>{t("تحديث","Refresh")}</Button>
      </div>
    </div>
    <div data-ledger-grid="register" className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-3">
      {cards.map(([key,label,Icon,tint])=>{
        const rows=scope.filter(g=>matches(g,key));
        return <button data-ledger-tile="register" key={key} aria-pressed={key===filter} onClick={()=>setFilter(key===filter?"all":key)}
          className={`rounded-2xl border border-border/60 p-3 space-y-1 text-start hover:ring-1 hover:ring-primary ${tint} ${key===filter?"ring-2 ring-primary":""}`}>
          <span className="flex justify-between items-center"><Icon size={18}/><b>{rows.length}</b></span>
          <strong className="block tabular-nums text-lg" dir="ltr">{rows.some(g=>g.invalid)?"—":money(rows.reduce((n,g)=>n+g.total,0))} {show&&currencySymbol}</strong>
          <span className="text-sm font-medium">{label}</span>
        </button>
      })}
    </div>
    <div className="rounded-2xl border bg-card overflow-hidden shadow-sm">
      <div className="flex flex-wrap gap-3 p-3 items-center justify-between">
        <label className="flex items-center gap-2 rounded-lg border bg-background px-3 py-2 w-full max-w-lg"><Search size={16}/>
          <input className="flex-1 bg-transparent outline-none text-sm min-w-0" type="search" value={q} onChange={e=>setQ(e.target.value)} placeholder={t("الشيك، العميل، البنك، السند أو الفاتورة","Cheque, client, bank, receipt or invoice")}/>
        </label>
        <span className="text-xs text-muted-foreground">{t("القيم حسب الشيك. يُخصم المقبوض فقط من مديونية العميل.","Face values shown. Only cleared payments reduce balances.")}</span>
      </div>
      {message&&<p role="status" className="p-2 text-emerald-700">{message}</p>}
      {query.isError&&<p className="p-3 text-destructive" role="alert">{t("تعذر تحديث السجل. أعد المحاولة.","Refresh failed. Retry.")}</p>}
      <div className="overflow-auto max-h-[62vh]">
        <table className="w-full text-start text-sm whitespace-nowrap">
          <thead className="sticky top-0 z-10 bg-muted"><tr>{[t("الشيك والبنك","Cheque / bank"),t("العميل والسندات","Client / receipts"),t("قيمة الشيك","Face value"),t("المخصص","Allocated"),t("غير المخصص","Unallocated"),t("الاستلام","Received"),t("الاستحقاق","Due"),t("الإيداع","Deposit"),t("الحالة","Status"),t("الإجراءات","Actions")].map(h=><th className="px-3 py-3 text-start text-xs" key={h}>{h}</th>)}</tr></thead>
          <tbody className="divide-y">{visible.map(g=>{
            const c=g.first,card=cards.find(x=>x[0]===g.state);
            return <tr key={g.key} className="hover:bg-muted/40">
              <td className="p-3"><bdi className="font-bold">{c.serial}</bdi><div className="text-xs text-muted-foreground">{c.bank}</div></td>
              <td className="p-3"><div className="max-w-60 whitespace-normal font-medium">{c.client}</div>
                {g.parts.map(p=><div key={p.id} className="text-xs mt-1"><Link className="text-primary underline" href={`/receipts/${p.receiptId}/edit`}><bdi>{p.receiptNumber}</bdi></Link>{show&&<bdi> · {money(p.cents)}</bdi>}</div>)}</td>
              {[g.total,g.allocated,g.remaining].map((n,i)=><td className="p-3 font-semibold tabular-nums" key={i} dir="ltr">{g.invalid?"—":money(n)}</td>)}
              <td className="p-3" dir="ltr">{date(c.received)}</td>
              <td className="p-3" dir="ltr"><span className={due(g)?"rounded-md bg-amber-100 text-amber-900 p-1 font-bold":""}>{date(c.due)}</span></td>
              <td className="p-3" dir="ltr">{date(c.deposited)}</td>
              <td className="p-3"><span className={`rounded-md px-2 py-1 text-xs font-medium ${card?.[3]}`}>{card?.[1]}</span>
                {(c.cleared||c.returned)&&<div className="text-xs mt-2" dir="ltr">{date(c.cleared||c.returned)}</div>}</td>
              <td className="p-3">{g.invalid?t("راجع السندات","Review receipts"):g.state!=="held"?"—":<div className="flex flex-col gap-1">
                {g.remaining>0&&<small>{t("أكمل التوزيع للتحصيل","Allocate in full to clear")}</small>}
                {(["clear","deposit","return"] as const).filter(a=>a!=="deposit"||!c.deposited).map(a=>
                  <button key={a} className={`rounded-md border py-1 px-2 text-xs font-medium disabled:opacity-40 ${a==="clear"?"bg-emerald-700 text-white":a==="return"?"text-red-600":""}`}
                    disabled={query.isError||busy||(a==="clear"&&g.remaining!==0)}
                    onClick={()=>{if(!show){setMessage(t("أظهر المبالغ أولًا لمراجعة الشيك","Show amounts to review the cheque first"));return;}setMessage("");setError("");setOp({g,action:a,date:today});}}>{actions[a]}</button>)}
              </div>}</td>
            </tr>
          })}</tbody>
        </table>
        {!visible.length&&!query.isError&&<p className="p-8 text-center">{query.isLoading?t("جارٍ التحميل","Loading"):t("لا توجد شيكات مطابقة","No matching cheques")}</p>}
      </div>
    </div>
    <Dialog open={!!op} onOpenChange={open=>{if(!open&&!busy)setOp(null)}}>
      {op&&<DialogContent dir={ar?"rtl":"ltr"}>
        <DialogHeader><DialogTitle>{actions[op.action]} · <bdi>{op.g.first.serial}</bdi></DialogTitle>
        <DialogDescription>{op.g.first.client} · {op.g.first.bank}</DialogDescription></DialogHeader>
        <strong dir="ltr">{(op.g.total/100).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2})} {currencySymbol}</strong>
        <p>{t("تُطبّق الحركة على جميع السندات التالية","Applies to all listed receipts")}</p>
        <div className="max-h-40 overflow-auto">{op.g.parts.map(p=><div key={p.id} className="flex justify-between py-1 border-b"><bdi>{p.receiptNumber}</bdi><bdi>{(p.cents/100).toFixed(2)}</bdi></div>)}</div>
        <p>{op.action==="clear"?t("أكد فقط بعد تحصيل البنك للقيمة فعليًا.","Confirm only after funds have cleared."):op.action==="return"?t("سيتم إلغاء السندات المرتبطة دون تسجيل قبض.","Linked receipts will be cancelled without posting payment."):t("تسجيل الإيداع لا يغيّر رصيد العميل.","Recording a deposit does not affect the balance.")}</p>
        <label>{t("تاريخ الحركة","Action date")}<input type="date" className="block w-full rounded-lg border p-2 bg-background" value={op.date} min={op.g.first.deposited||op.g.first.received} max={today} onChange={e=>setOp({...op,date:e.target.value})}/></label>
        {error&&<p role="alert" className="text-destructive">{error}</p>}
        <div className="flex gap-2"><Button disabled={busy||!op.date||op.date>today||op.date<(op.g.first.deposited||op.g.first.received)} onClick={confirm}>{t("تأكيد","Confirm")}</Button>
        <Button variant="outline" disabled={busy} onClick={()=>setOp(null)}>{t("تراجع","Back")}</Button></div>
      </DialogContent>}
    </Dialog>
  </main>
}
