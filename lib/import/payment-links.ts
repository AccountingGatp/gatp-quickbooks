import { query, escapeQ } from "../qbo/client";
import type { BuildCtx, Vals } from "./entities";

import { paymentIds } from "./deposit-links";
import { hasDepositLink, linkType } from "./linked-deposits";

/** Explicit IDs only: an equal amount is not proof that a receipt belongs to a deposit. */
export async function loadPaymentLinks(realmId: string, values: Vals[], ctx: BuildCtx) {
  const ids = [...new Set(values.flatMap((v) => paymentIds(v.paymentIds)))].filter((id) => /^\d+$/.test(id));
  const linked=values.filter(hasDepositLink);
  if (!ids.length && !linked.length) return;
  ctx.depositPayments = new Map(); ctx.usedPayments = new Set();
  ctx.depositSources = new Map(); ctx.usedDepositSources = new Set();
  for(const type of ["SalesReceipt","Payment"] as const){
    const rows=linked.filter(v=>linkType(v.linkedTxnType)===type);
    const ids=[...new Set(rows.map(v=>(v.linkedTxnId||"").trim()).filter(id=>/^\d+$/.test(id)))];
    const numbers=type==="SalesReceipt"?[...new Set(rows.map(v=>(v.linkedTxnNumber||"").trim()).filter(Boolean))]:[];
    for(const [field,need] of [["Id",ids],["DocNumber",numbers]] as const){
      for(let i=0;i<need.length;i+=40){
        const res=await query(realmId,`select * from ${type} where ${field} IN (${need.slice(i,i+40).map(n=>`\x27${escapeQ(n)}\x27`).join(",")}) maxresults 1000`);
        const found=res[type]||[];
        if(found.length>=1000)throw new Error("Too many matching linked transactions; use exact QuickBooks IDs.");
        for(const t of found){const id=String(t.Id);ctx.depositSources.set(type+"|"+id,{type,id,number:String(t.DocNumber||""),amount:Number(t.TotalAmt),account:String(t.DepositToAccountRef?.value||""),customer:String(t.CustomerRef?.value||""),currency:String(t.CurrencyRef?.value||""),date:String(t.TxnDate||""),paymentMethod:String(t.PaymentMethodRef?.value||""),refNo:String(t.PaymentRefNum||""),deposited:(t.LinkedTxn||[]).some((l:any)=>l.TxnType==="Deposit")});}
      }
    }
  }
  for (let i = 0; i < ids.length; i += 40) {
    const res = await query(realmId, `select * from Payment where Id IN (${ids.slice(i, i + 40).map((id) => `'${escapeQ(id)}'`).join(",")}) maxresults 1000`);
    for (const p of res.Payment || []) ctx.depositPayments.set(String(p.Id), { amount: Number(p.TotalAmt), account: String(p.DepositToAccountRef?.value || ""), customer: String(p.CustomerRef?.value || ""), deposited: false });
  }
  // Deposited payments cannot be re-used. Read all deposits; never infer availability from amount alone.
  for (let start = 1; ; start += 1000) {
    const rows = (await query(realmId, `select * from Deposit startposition ${start} maxresults 1000`)).Deposit || [];
    for (const d of rows) for (const l of d.Line || []) for (const link of l.LinkedTxn || []) {
      const p = link.TxnType === "Payment" ? ctx.depositPayments.get(String(link.TxnId)) : null;
      if (p) p.deposited = true;
      const source=ctx.depositSources?.get(String(link.TxnType)+"|"+String(link.TxnId));
      if(source)source.deposited=true;
    }
    if (rows.length < 1000) break;
    if (start >= 99_001) throw new Error("Too many deposits to verify payment availability. Narrow the company data before linking payments.");
  }
}

