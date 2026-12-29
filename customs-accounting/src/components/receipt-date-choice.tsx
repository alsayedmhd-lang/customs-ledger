import { useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

export function useReceiptDateChoice(ar: boolean) {
  const [dates,setDates] = useState<{before:string;today:string}|null>(null);
  const pending = useRef<((result:boolean|null)=>void)|null>(null);
  function finish(result:boolean|null) {
    const resolve=pending.current;
    pending.current=null;
    setDates(null);
    resolve?.(result);
  }
  async function ask(before:string,method:string) {
    const today=new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"});
    if (!["cash","transfer"].includes(method) || before===today) return false;
    if (pending.current) return null;
    return new Promise<boolean|null>(resolve=>{
      pending.current=resolve;
      setDates({before,today});
    });
  }
  const dialog = dates && <Dialog open onOpenChange={open=>{if(!open)finish(null)}}>
    <DialogContent dir={ar?"rtl":"ltr"} className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{ar?"هل تريد تحديث تاريخ السند؟":"Update the receipt date?"}</DialogTitle>
        <DialogDescription>{ar?"اختر تاريخ السند لإتمام الدفع.":"Choose the receipt date to complete payment."}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <button type="button" className="rounded-lg bg-primary px-4 py-3 text-primary-foreground" onClick={()=>finish(true)}>
          {ar?"نعم، استخدم تاريخ اليوم":"Yes, use today"} · <bdi dir="ltr">{dates.today}</bdi>
        </button>
        <button type="button" className="rounded-lg border px-4 py-3 hover:bg-muted" onClick={()=>finish(false)}>
          {ar?"لا، احتفظ بالتاريخ الحالي":"No, keep current date"} · <bdi dir="ltr">{dates.before}</bdi>
        </button>
        <button type="button" className="rounded-lg p-2 text-muted-foreground" onClick={()=>finish(null)}>{ar?"إلغاء":"Cancel"}</button>
      </div>
    </DialogContent>
  </Dialog>;
  return {ask,dialog};
}
