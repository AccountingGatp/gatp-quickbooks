import type {BuildCtx,Vals} from "./entities";
export type DepositSource={type:"SalesReceipt"|"Payment";id:string;number:string;amount:number;account:string;customer:string;currency:string;date:string;paymentMethod:string;refNo:string;deposited:boolean};
export const linkType=(v?:string):DepositSource["type"]|undefined=>{
 const key=String(v||"").toLowerCase().replace(/[\s_-]/g,"");
 return key==="salesreceipt"?"SalesReceipt":key==="payment"||key==="receivepayment"?"Payment":undefined;
};
export const hasDepositLink=(v:Vals)=>!!(v.linkedTxnId||v.linkedTxnNumber||v.linkedTxnType);
const norm=(v:string)=>v.trim().toLowerCase();
const round=(n:number)=>Math.round(n*100);
export function buildLinkedDepositLine(v:Vals,c:BuildCtx){
 const type=linkType(v.linkedTxnType);
 if(!type)throw new Error("Linked Transaction Type must be SalesReceipt or Payment.");
 const id=(v.linkedTxnId||"").trim(),no=(v.linkedTxnNumber||"").trim();
 if(!id&&!no)throw new Error("Supply Linked Transaction ID or Number.");
 if(id&&!/^\d+$/.test(id))throw new Error("Linked Transaction ID must be a numeric QuickBooks ID.");
 if(type==="Payment"&&no)throw new Error("For Payment, supply its QuickBooks ID and leave Linked Transaction Number blank.");
 const sources=[...(c.depositSources?.values()||[])].filter(s=>s.type===type&&(!id||s.id===id)&&(!no||norm(s.number)===norm(no)));
 if(sources.length!==1)throw new Error(sources.length?"Linked transaction number is ambiguous. Supply the exact QuickBooks ID.":"Linked "+type+" was not found in this company.");
 const s=sources[0],key=type+"|"+s.id;
 if(s.deposited||c.usedDepositSources?.has(key))throw new Error("Linked "+type+" "+s.id+" is already deposited or used by another line.");
 const uf=c.r.list("Account").find(a=>a.id===s.account&&a.subType==="UndepositedFunds"&&a.active!==false);
 if(!uf)throw new Error("Linked "+type+" is not held in Undeposited Funds.");
 if(v.category&&c.r.find("Account",v.category)?.value!==uf.id)throw new Error("For linked transactions leave Line Account blank, or select Undeposited Funds.");
 if(!Number.isFinite(s.amount)||s.amount<=0||!v.amount||!Number.isFinite(Number(v.amount))||round(Number(v.amount))!==round(s.amount))throw new Error("Line Amount must equal the full existing receipt/payment amount. Use separate direct fee lines if needed.");
 if(v.date&&s.date&&v.date<s.date)throw new Error("Deposit date cannot precede the linked transaction date.");
 if(v.currency&&s.currency&&v.currency.toUpperCase()!==s.currency.toUpperCase())throw new Error("Deposit currency differs from the linked transaction.");
 if(v.payee){const p=c.r.find("Customer",v.payee);if(!p||p.isNew||p.value!==s.customer)throw new Error("Received From does not match the linked transaction customer.");}
 if(v.paymentMethod&&c.r.find("PaymentMethod",v.paymentMethod)?.value!==s.paymentMethod)throw new Error("Line Payment Method does not match the linked transaction.");
 if(v.checkNo&&v.checkNo!==s.refNo)throw new Error("Line Ref No does not match the linked transaction.");
 // Class on a linked deposit line is not an independently writable accounting allocation.
 if(v.className)throw new Error("Leave Line Class blank for linked receipts/payments; their original coding is preserved.");
 c.usedDepositSources?.add(key);
 return {Amount:s.amount,DetailType:"DepositLineDetail",...(v.description?{Description:v.description}:{}),LinkedTxn:[{TxnId:s.id,TxnType:s.type,TxnLineId:"0"}]};
}
