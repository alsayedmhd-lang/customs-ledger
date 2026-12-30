import {Link} from "wouter";
import {useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {useAuth} from "@/lib/auth-context";
import {useLanguage} from "@/lib/language-context";
import {openPrintPreview} from "@/lib/open-print-preview";

type Cheque={ref:string;id:number;state:string;bank:string;serial:string;client:string;clientId:number;
  totalCents:number;cents:number;received:string;due:string;deposited:string;cleared:string;returned:string;notes:string;
  receiptId:number;receiptNumber:string;posting:string;removed:number;
  lines:{invoiceId:number;number:string;cents:number}[]};
export const todayQatar=()=>new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"});
export async function chequeRequest<T>(body?:object):Promise<T>{
  const r=await fetch((import.meta.env.VITE_API_BASE_URL||"")+"/api/cheques",{
    method:body?"POST":"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+sessionStorage.getItem("auth_token")},
    body:body?JSON.stringify(body):undefined,cache:"no-store"
  });
  const data=await r.json().catch(()=>null);
  if(!r.ok||!data) throw new Error(data?.error||"تعذر الوصول إلى سجل الشيكات / Cheques unavailable");
  return data;
}
export function chequeUUID(){
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  bytes[6]=(bytes[6]&15)|64;
  bytes[8]=(bytes[8]&63)|128;
  return Array.from(bytes,(n,i)=>([4,6,8,10].includes(i)?"-":"")+n.toString(16).padStart(2,"0")).join("");
}
const active=(c:Cheque)=>c.state==="held"||c.state==="pending";
function money(cents:number){return (cents/100).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});}
export function useCheques(){
  const {user,can}=useAuth();
  const enabled=!!user&&user.role!=="client"&&(user.role==="admin"||(can("canEditInvoices")&&can("canEditReceipts")));
  return useQuery({queryKey:["receipt-cheques",user?.id],enabled,queryFn:()=>chequeRequest<Cheque[]>(),retry:false,staleTime:5000,refetchInterval:60000});
}
export function ChequeSummary({clientId,balance}:{clientId:number;balance?:number}){
  const {data}=useCheques();
  const rows=data?.filter(c=>c.clientId===clientId&&active(c));
  if(!rows?.length)return null;
  const sum=rows.reduce((n,c)=>n+c.cents,0);
  return <div className="my-2 border border-amber-400 p-2 text-xs" dir="rtl">
    شيكات حالية لم تُحصّل بعد / Outstanding cheques • {money(sum)} — لم تُخصم من الرصيد
    {rows.map(c=><div key={c.id}>{c.bank} • {c.serial} • شيك مستلم / Received • {money(c.cents)}</div>)}
    {balance!==undefined&&<b>المطلوب حاليًا بعد استبعاد الشيكات / Uncovered balance • {money(Math.max(0,Math.round(balance*100)-sum))}</b>}
  </div>;
}
export function ChequePanel({show,dashboard=false,receiptId,onDraft}:{onDraft?:()=>void;show:boolean;dashboard?:boolean;receiptId?:number}){
  const {lang,currencySymbol}=useLanguage();
  const tr=(ar:string,en:string)=>lang==="ar"?ar:en;
  const {data:all,error,isFetching}=useCheques();
  const data=receiptId?all?.filter(c=>c.receiptId===receiptId):all;
  const qc=useQueryClient();
  const [busy,setBusy]=useState(false);
  const [op,setOp]=useState<{c:Cheque;action:string;date:string}|null>(null);
  const [msg,setMsg]=useState("");
  if(error)return <p role="alert">{String(error)}</p>;
  if(!data||!data.length&&receiptId)return receiptId?<p>{isFetching?tr("جارٍ التحميل","Loading"):tr("تعذر عرض السند أو لا توجد صلاحية","Receipt unavailable or permission denied")}</p>:null;
  const labels:Record<string,string>={all:tr("الكل","All"),held:tr("شيك مستلم","Held"),pending:tr("شيك مستلم","Held"),cleared:tr("مقبوض","Cleared"),returned:tr("شيك مرتجع","Returned cheque")};
  const actions:Record<string,string>={deposit:tr("تسجيل تاريخ الإيداع","Record deposit date"),clear:tr("تأكيد التحصيل","Confirm clearance"),credit:tr("تحصيل كرصيد دون توزيع","Clear as unallocated credit"),return:tr("ارتجاع","Return")};
  const sum=(rows:Cheque[])=>show?money(rows.reduce((n,c)=>n+c.cents,0))+" "+currencySymbol:"••••";
  async function apply(){
    if(!op||busy)return;
    setBusy(true);setMsg("");
    try{
      const {c,date,action}=op;
      if(c.totalCents>c.cents&&!window.confirm(tr("ستطبق الحركة على جميع سندات الشيك معًا. متابعة؟","Apply to all receipts for this cheque?")))return;
      const result=await chequeRequest<{receiptId?:number}>({id:c.id,expected:c.state,date,action:action==="credit"?"clear":action,creditOnly:action==="credit"});
      setOp(null);setMsg(tr("تم الحفظ","Saved")+(result.receiptId?" ✓":""));
      await qc.invalidateQueries();
    }catch(e){setMsg(String(e));}finally{setBusy(false);}
  }
  const btn="rounded-lg border px-3 py-1.5 text-sm hover:bg-amber-100 hover:text-black disabled:opacity-50";
  const openCheques=new Map<string,Cheque>();
  for(const row of data.filter(active)){
    const key=JSON.stringify([row.clientId,row.bank.toLowerCase(),row.serial.toLowerCase()]);
    if(!openCheques.has(key))openCheques.set(key,row);
  }
  const outstanding=[...openCheques.values()];
  const today=todayQatar();
  const dueCount=outstanding.filter(c=>c.due<=today).length;
  if(dashboard)return <Link href="/cheque-register" className="flex items-center justify-between rounded-xl border bg-card px-4 py-3 text-sm font-semibold">
    <span>{tr("شيكات مستلمة غير محصلة","Uncollected cheques")} ({outstanding.length}) · {sum(outstanding.map(c=>({...c,cents:c.totalCents||c.cents})))}</span>
    {dueCount>0&&<span className="rounded-lg bg-amber-100 text-amber-900 px-2 py-1">{tr("حل استحقاقها","Due")} {dueCount}</span>}
  </Link>;
  const current=receiptId?data[0]:undefined;
  return <section className="rounded-xl border border-border bg-card p-3 space-y-2">
    {current?<label className="block font-semibold">{tr("حالة السند","Receipt status")}
      <select className="block rounded-md border bg-background p-2 my-2" disabled={busy||(!onDraft&&!active(current))}
        value={op?(op.action==="deposit"?"held":op.action==="return"?"returned":"cleared"):active(current)?"held":current.state}
        onChange={e=>{
          const next=e.target.value;
          if(next==="draft"){onDraft?.();return;}
          setMsg("");
          setOp(next==="held"||next===current.state?null:{c:current,action:next==="returned"?"return":"clear",date:todayQatar()});
        }}>
        {onDraft&&<option value="draft">{tr("مسودة","Draft")}</option>}
        {["held","cleared","returned"].map(state=><option key={state} value={state}
          disabled={!active(current)&&state!==current.state}>
          {state==="returned"?tr("شيك مرتجع","Returned cheque"):labels[state]}</option>)}
      </select>
    </label>:null}
    <>
      {op&&<div className="flex flex-wrap items-center gap-3 border p-3">
        <b>{actions[op.action]} · {op.c.client} · {op.c.serial} · {show?money(op.c.totalCents||op.c.cents):"••••"}</b>
        <input className="border bg-background p-2" type="date" max={todayQatar()} min={op.c.deposited||op.c.received} value={op.date} onChange={e=>setOp({...op,date:e.target.value})}/>
        <button className={btn} disabled={busy||!op.date||!show} onClick={apply}>{tr("تأكيد","Confirm")}</button>
        <button className={btn} disabled={busy} onClick={()=>setOp(null)}>{tr("إلغاء","Cancel")}</button>
      </div>}
      {msg&&<p role="status">{msg}</p>}
      <div className="max-h-96 overflow-auto divide-y">
      {data.map(c=><div className="py-3 space-y-1 text-sm" key={c.id}>
        <div className="flex flex-wrap gap-3"><strong>CH-{c.id} · {c.client}</strong><span>{c.bank} · {c.serial}</span>
          <b className={c.state==="returned"?"text-red-600":c.state==="cleared"?"text-green-600":"text-blue-600"}>{labels[c.state]}</b>
          <b>{show?money(c.cents):"••••"}{show&&c.totalCents>c.cents&&tr(" من إجمالي "," of ")+money(c.totalCents)}</b></div>
        <div>{tr("استلام","Received")} {c.received} · <span className={active(c)&&c.due<=today?"rounded px-2 py-0.5 bg-amber-100 text-amber-900 font-bold":""}>{tr("استحقاق","Due")} {c.due}</span> {c.deposited&&" · "+tr("إيداع","Deposit")+" "+c.deposited} · {c.cleared||c.returned}
        {c.lines.length>0&&" · "+tr("الفواتير المقترحة","Planned invoices")+" "+c.lines.map(l=>l.number).join(", ")}</div>
        <div className="flex flex-wrap gap-2">
          {active(c)&&[...(!c.deposited?["deposit"]:[]),"clear",...(c.lines.length&&c.totalCents===c.cents?["credit"]:[]),"return"].map(action=>
            <button className={btn} key={action} disabled={busy} onClick={()=>{if(!show){setMsg(tr("أظهر الأرقام أولًا لمراجعة المبلغ","Show amounts to verify the cheque first"));return;}setMsg("");setOp({c,action,date:todayQatar()});}}>{actions[action]}</button>)}
          {c.receiptId&&c.receiptNumber&&!c.removed&&(c.state!=="cleared"||c.posting==="issued")?
            <button className={btn} onClick={()=>void openPrintPreview("#/receipts/"+c.receiptId+"/print")}>{tr("طباعة سند قبض","Print receipt")} {c.receiptNumber}</button>:
            <b>{tr("راجع السند غير النشط","Check inactive receipt")}</b>}
        </div>
      </div>)}
      </div>
    </>
  </section>;
}
