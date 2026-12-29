export function invoiceQueryId(search: string, hash: string): number {
  const hashQuery = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  const value = new URLSearchParams(hashQuery).get("invoice") ?? new URLSearchParams(search).get("invoice");
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

export function invoiceReceiptAmount(invoice: { subtotal?: unknown; taxAmount?: unknown; total?: unknown; advancePayment?: unknown }): number {
  const gross = Number(invoice.subtotal ?? 0) + Number(invoice.taxAmount ?? 0);
  const amount = gross > 0 ? gross - Number(invoice.advancePayment ?? 0) : Number(invoice.total ?? 0);
  return Number.isFinite(amount) ? Math.max(0, Math.round(amount * 100) / 100) : 0;
}

function confirmInvoiceIssue(ar:boolean,number:string):Promise<boolean>{
  return new Promise(resolve=>{
    const modal=document.createElement("dialog");
    modal.dir=ar?"rtl":"ltr";
    modal.className="m-auto w-[min(92vw,26rem)] rounded-xl border bg-background p-6 text-foreground shadow-xl backdrop:bg-black/45";
    modal.setAttribute("aria-label",ar?"إصدار الفاتورة":"Issue invoice");
    const title=document.createElement("h2");
    title.className="text-lg font-bold";
    title.textContent=ar?"هل تريد إصدار الفاتورة لعمل سند قبض لها؟":"Issue this invoice to create a receipt?";
    const detail=document.createElement("p");
    detail.className="my-4 text-sm text-muted-foreground";
    detail.textContent=number+" · "+(ar?"سيفتح سند مسودة للمراجعة دون تسجيل قبض.":"A draft receipt will open for review. No payment will be posted.");
    const buttons=document.createElement("div");
    buttons.className="flex gap-3";
    const yes=document.createElement("button"), no=document.createElement("button");
    yes.type=no.type="button";
    yes.textContent=ar?"نعم":"Yes"; no.textContent=ar?"لا":"No";
    yes.className="flex-1 rounded-lg bg-primary text-primary-foreground py-2";
    no.className="flex-1 rounded-lg border py-2";
    no.autofocus=true;
    yes.onclick=()=>modal.close("yes"); no.onclick=()=>modal.close("no");
    buttons.append(yes,no);modal.append(title,detail,buttons);
    modal.onclose=()=>{modal.remove();resolve(modal.returnValue==="yes")};
    document.body.append(modal);modal.showModal();
  });
}

export async function lookupReceiptPath(invoiceId: number, baseUrl: string, token: string | null, request: typeof fetch = fetch, ar=true, afterIssue?:()=>void): Promise<string> {
  if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) throw new Error("Invalid invoice id");
  const response = await request(`${baseUrl}/api/receipts/by-invoice/${invoiceId}?forCollection=1`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!response.ok) throw new Error(`Receipt lookup failed with status ${response.status}`);
  const receipt = await response.json();
  if(receipt?.requiresInvoiceIssue){
    if(!await confirmInvoiceIssue(ar,receipt.number))return "";
    const result=await request(`${baseUrl}/api/receipts/issue-draft-invoice/${invoiceId}`,{
      method:"POST",headers:{"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{})},
      body:JSON.stringify({confirmed:true,version:receipt.version})
    });
    const saved=await result.json().catch(()=>null);
    if(!result.ok||!Number.isSafeInteger(saved?.id)||saved.id<=0){
      const msg=saved?.code==="NO_BALANCE"?(ar?"لا يوجد مبلغ متبقٍ للقبض.":"No balance to collect."):
        saved?.code==="LOCAL_ONLY"?(ar?"الإصدار متاح من قاعدة سطح المكتب المحلية.":"Use the local desktop database."):
        (ar?"تعذر إصدار الفاتورة. حدّث القائمة وراجع الفاتورة والسندات المرتبطة.":"Unable to issue. Refresh and review the invoice and linked receipts.");
      window.alert(msg);return "";
    }
    afterIssue?.();
    return `/receipts/${saved.id}/edit`;
  }
  if (typeof receipt?.remainingAmount === "number" && receipt.remainingAmount > 0) {
    return `/receipts/new?invoice=${invoiceId}&remaining=${receipt.remainingAmount}`;
  }
  if (receipt === null) return `/receipts/new?invoice=${invoiceId}`;
  const id = Number(receipt?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid receipt response");
  return `/receipts/${id}/edit`;
}
