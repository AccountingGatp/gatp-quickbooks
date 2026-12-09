// Shared, deterministic PDF bill extraction and validation. No client-specific GL is assumed.
export type PdfLine = { description: string; amount: string; accountId: string; classId: string };
export type PdfDraft = { billNumber: string; billDate: string; dueDate: string; vendorId: string; apId: string; locationId: string; total: string; memo: string; lines: PdfLine[]; confirmed: boolean; currency: string; saveRule: boolean };
export type Extracted = { billNumber: string; billDate: string; dueDate: string; total: string; lines: PdfLine[]; vendorHint: string; billedTo: string; warnings: string[]; blocked: boolean };
export const MAX_PDF_BYTES = 4_000_000;
export const ACCOUNT_TYPES = ["Expense","Other Expense","Cost of Goods Sold","Fixed Asset","Other Current Asset","Other Asset","Other Current Liability","Long Term Liability","Equity"];
export const blankLine = (): PdfLine => ({description:"",amount:"",accountId:"",classId:""});
export const normalized = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[^a-z0-9]/g,"");
export function isoDate(s: string): string {
  const m = s.trim().match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
  const v = m ? m[3]+"-"+m[1].padStart(2,"0")+"-"+m[2].padStart(2,"0") : s.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return "";
  const d = new Date(v+"T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10)===v && v>="1900-01-01" ? v : "";
}
export function cents(s: unknown): number | null {
  if(typeof s!=="string") return null;
  const v=s.trim().replace(/^\$/,"").replace(/,/g,"");
  if(!/^-?\d{1,10}(?:\.\d{1,2})?$/.test(v)) return null;
  const n=Math.round(Number(v)*100);
  return Number.isSafeInteger(n)?n:null;
}
const datePattern = "(\\d{1,2}[/-]\\d{1,2}[/-]\\d{4}|\\d{4}-\\d{2}-\\d{2})";
const amountPattern = "\\$?\\s*-?\\d[\\d,]*\\.\\d{2}";
export function parseInvoiceText(text: string): Extracted {
  const rows=text.split(/\r?\n/).map(r=>r.trim().replace(/[ \t]+/g," ")).filter(Boolean);
  const header=rows.slice(0,30).join("\n");
  const billNumber=(header.match(/\b(?:invoice|bill)\s*(?:#|no\.?|number|num\.?)\s*:?\s*([A-Z0-9][A-Z0-9./_-]*)/i)||[])[1]||"";
  const billDate=isoDate((header.match(new RegExp("\\b(?:invoice\\s+date|bill\\s+date|date)\\s*:?\\s*"+datePattern,"i"))||[])[1]||"");
  const dueExplicit=isoDate((header.match(new RegExp("\\b(?:due\\s+date|payment\\s+due|due)\\s*:?\\s*"+datePattern,"i"))||[])[1]||"");
  const dueDate=dueExplicit||(/\bdue (?:upon|on) receipt\b/i.test(header)?billDate:"");
  // Do not treat a subtotal, previous balance, amount paid or bank routing number as invoice total.
  const totals=rows.flatMap(r=>{
    const m=r.match(new RegExp("^(?:invoice\\s+total|grand\\s+total|total\\s+due|amount\\s+due|balance\\s+due|total)\\s*:?\\s*("+amountPattern+")\\s*$","i"));
    return m?[cents(m[1].replace(/\s/g,""))]:[];
  }).filter((n):n is number=>n!==null);
  const distinct=[...new Set(totals)];
  const total=distinct.length===1?(distinct[0]/100).toFixed(2):"";
  let billedTo="";
  const billToIndex=rows.findIndex(r=>/^bill(?:ed)?\s*to\b/i.test(r));
  if(billToIndex>=0) billedTo=rows[billToIndex].replace(/^bill(?:ed)?\s*to\s*:?\s*/i,"")||rows[billToIndex+1]||"";
  // Recognize itemized service/expense invoice rows (including the original importer's legal bills).
  const lines: PdfLine[]=[];
  const lineRegex=new RegExp("^(?:expense|service|fee|item|time)\\s+"+datePattern+"\\s+(.+?)\\s+\\d+(?:\\.\\d+)?\\s+"+amountPattern+"\\s+("+amountPattern+")\\s*$","i");
  for(let i=0;i<rows.length;i++){
    const m=rows[i].match(lineRegex);
    if(!m) continue;
    const value=cents(m[3].replace(/\s/g,""));
    if(value===null) continue;
    let description=m[2];
    // Continuation lines within the invoice table; stop at headings, totals, payment instructions.
    for(let j=i+1;j<Math.min(rows.length,i+5);j++){
      const next=rows[j];
      if(lineRegex.test(next)||/^(?:sub\s*total|total|grand total|amount due|balance due|tax|discount|please|payment|wire|page|invoice|bill)\b/i.test(next)||/\$\s*\d/.test(next)) break;
      description+=" "+next;
    }
    lines.push({...blankLine(),description,amount:(value/100).toFixed(2)});
  }
  const warnings:string[]=[];
  const blocked=rows.slice(0,12).some(r=>/^(?:credit (?:memo|note)|statement(?: of account)?|payment receipt|receipt|estimate|quote|pro forma invoice)\b/i.test(r));
  if(blocked) warnings.push("This appears to be a credit, statement or another non-bill document. Do not post as a bill.");
  if(!billNumber) warnings.push("Invoice number not confidently extracted.");
  if(!billDate) warnings.push("Invoice date not confidently extracted.");
  if(!dueDate) warnings.push("Due date needs confirmation.");
  if(!total) warnings.push("A single unambiguous invoice total was not found.");
  if(!lines.length) warnings.push("Line details were not confidently extracted. Enter each category and amount from the PDF; do not assume the invoice is a single expense.");
  if(lines.length && total && lines.reduce((sum,l)=>sum+(cents(l.amount)||0),0)!==cents(total)) warnings.push("Extracted lines do not equal the invoice total. Check tax, discounts and missing lines.");
  return {billNumber,billDate,dueDate,total,lines:lines.length?lines:[blankLine()],vendorHint:header,billedTo,warnings,blocked};
}
export type NamedRef = {id:string;name:string;type?:string;number?:string};
export function vendorSuggestion(text: string, vendors: NamedRef[]): string {
  const source=normalized(text);
  const matches=vendors.filter(v=>normalized(v.name).length>=5&&source.includes(normalized(v.name)));
  return matches.length===1?matches[0].id:"";
}
export function validateBillDraft(raw: unknown): PdfDraft {
  if(!raw||typeof raw!=="object") throw new Error("Bill details are missing.");
  const o=raw as Record<string,unknown>;
  const str=(k:string,max:number,required=false)=>{
    if(typeof o[k]!=="string"||String(o[k]).trim().length>max||required&&!String(o[k]).trim()) throw new Error("Check "+k+" (maximum "+max+" characters).");
    return String(o[k]).trim();
  };
  const billNumber=str("billNumber",21,true),billDate=str("billDate",10,true),dueDate=str("dueDate",10,true);
  if(!isoDate(billDate)||isoDate(billDate)!==billDate||!isoDate(dueDate)||isoDate(dueDate)!==dueDate||dueDate<billDate) throw new Error("Enter valid bill and due dates; due date cannot precede the bill date.");
  if(!o.confirmed||o.confirmed!==true) throw new Error("Review the original PDF and confirm the bill before posting.");
  if(o.currency!=="USD") throw new Error("This initial importer supports USD bills only.");
  const total=str("total",20,true),value=cents(total);
  if(value===null||value<=0) throw new Error("Enter the positive invoice total from the PDF.");
  if(!Array.isArray(o.lines)||!o.lines.length||o.lines.length>50) throw new Error("Enter 1–50 expense/category lines.");
  const lines=o.lines.map((rawLine,i):PdfLine=>{
    if(!rawLine||typeof rawLine!=="object") throw new Error("Invalid line "+(i+1));
    const l=rawLine as Record<string,unknown>;
    const s=(k:string,max:number,required=false)=>{
      if(typeof l[k]!=="string"||String(l[k]).trim().length>max||required&&!String(l[k]).trim()) throw new Error("Check "+k+" on line "+(i+1));
      return String(l[k]).trim();
    };
    const description=s("description",4000,true), amount=s("amount",20,true), accountId=s("accountId",100,true), classId=s("classId",100);
    const n=cents(amount);
    if(n===null||n===0) throw new Error("Enter a nonzero amount with at most two decimals on line "+(i+1));
    return {description,amount:(n/100).toFixed(2),accountId,classId};
  });
  if(lines.reduce((a,l)=>a+cents(l.amount)!,0)!==value) throw new Error("The line amounts must exactly equal the invoice total.");
  return {billNumber,billDate,dueDate,vendorId:str("vendorId",100,true),apId:str("apId",100,true),locationId:str("locationId",100),total:(value/100).toFixed(2),memo:str("memo",3800),lines,confirmed:true,currency:"USD",saveRule:o.saveRule===true};
}
export function billBody(d: PdfDraft, marker: string, multiCurrency=false) {
  return {
    DocNumber:d.billNumber, TxnDate:d.billDate, DueDate:d.dueDate, VendorRef:{value:d.vendorId}, APAccountRef:{value:d.apId},
    PrivateNote:[d.memo,marker].filter(Boolean).join("\n"),
    ...(d.locationId?{DepartmentRef:{value:d.locationId}}:{}),
    ...(multiCurrency?{CurrencyRef:{value:"USD"}}:{}),
    Line:d.lines.map(l=>({Amount:cents(l.amount)!/100,DetailType:"AccountBasedExpenseLineDetail",Description:l.description,AccountBasedExpenseLineDetail:{AccountRef:{value:l.accountId},...(l.classId?{ClassRef:{value:l.classId}}:{})}}))
  };
}
export function matchesBill(b:any,d:PdfDraft,marker:string):boolean {
  return !!b?.Id && String(b.VendorRef?.value)===d.vendorId && String(b.DocNumber)===d.billNumber &&
    b.TxnDate===d.billDate && b.DueDate===d.dueDate && Math.round(Number(b.TotalAmt)*100)===cents(d.total) &&
    String(b.PrivateNote||"").includes(marker) && (!b.CurrencyRef||b.CurrencyRef.value==="USD") &&
    String(b.APAccountRef?.value)===d.apId && (!d.locationId||String(b.DepartmentRef?.value)===d.locationId) &&
    Array.isArray(b.Line) && b.Line.filter((l:any)=>l.DetailType==="AccountBasedExpenseLineDetail").length===d.lines.length &&
    d.lines.every((l,i)=>{const q=b.Line.filter((x:any)=>x.DetailType==="AccountBasedExpenseLineDetail")[i];return Math.round(Number(q.Amount)*100)===cents(l.amount)&&String(q.AccountBasedExpenseLineDetail?.AccountRef?.value)===l.accountId&&(!l.classId||String(q.AccountBasedExpenseLineDetail?.ClassRef?.value)===l.classId);});
}
