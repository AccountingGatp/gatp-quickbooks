import assert from "node:assert/strict";
import {test} from "node:test";
import {parseInvoiceText,validateBillDraft,blankLine,isoDate,cents,billBody,matchesBill,vendorSuggestion} from "../lib/pdf-bills/model";
const fixture=(no:string,entity:string)=>"INVOICE\nInvoice # "+no+"\nDate: 12/07/2026\nDue Upon Receipt\nExample Legal PC\nBill To: Example Holdings LLC\nType Date Notes Quantity Rate Total\nExpense 12/07/2026 Corporate Services: 2026 - Registered 1.00 $250.00 $250.00\nAgent Fee - TX\n"+entity+"\nTotal $250.00\nPlease make payment to Example Legal PC";
test("two equal-amount PDFs remain distinct; line continuation and related entity are preserved",()=>{
 const a=parseInvoiceText(fixture("18435","Example A LLC")),b=parseInvoiceText(fixture("18436","Example B LLC"));
 assert.equal(a.billNumber,"18435");assert.equal(b.billNumber,"18436");assert.equal(a.billDate,"2026-12-07");assert.equal(a.dueDate,a.billDate);assert.equal(a.total,"250.00");assert.equal(a.lines[0].amount,"250.00");
 assert.match(a.lines[0].description,/Example A LLC/);assert.match(b.lines[0].description,/Example B LLC/);
});
test("ambiguous totals and non-bill documents are held",()=>{
 assert.equal(parseInvoiceText("Invoice # 123\nTotal $20.00\nAmount Due $10.00").total,"");
 assert.equal(parseInvoiceText("Credit Memo\nTotal $250.00").blocked,true);
 assert.equal(parseInvoiceText("Invoice # 123\nSubtotal $10.00\nBank routing 12345").total,"");
});
const draft={billNumber:"18435",billDate:"2026-12-07",dueDate:"2026-12-07",vendorId:"v1",apId:"ap",locationId:"",total:"250.00",memo:"",currency:"USD",confirmed:true,saveRule:false,lines:[{...blankLine(),description:"Registered agent",amount:"250.00",accountId:"a1"}]};
test("unbalanced, invalid date, no GL or unconfirmed drafts cannot post",()=>{
 assert.throws(()=>validateBillDraft({...draft,total:"251.00"}));
 assert.throws(()=>validateBillDraft({...draft,confirmed:false}));
 assert.throws(()=>validateBillDraft({...draft,billDate:"2026-02-30"}));
 assert.throws(()=>validateBillDraft({...draft,lines:[{...draft.lines[0],accountId:""}]}));
 assert.throws(()=>validateBillDraft({...draft,currency:"EUR"}));
 assert.equal(isoDate("02/29/2024"),"2024-02-29");assert.equal(cents("0.01"),1);assert.equal(cents("1.005"),null);
});
test("verified response must match the original intent, amounts, vendor and GL",()=>{
 const d=validateBillDraft(draft),marker="[GATP PDF example]",body=billBody(d,marker);
 const returned={...body,Id:"123",TotalAmt:250};
 assert.equal(matchesBill(returned,d,marker),true);
 assert.equal(matchesBill({...returned,DocNumber:"18436"},d,marker),false);
 assert.equal(matchesBill({...returned,PrivateNote:"manual"},d,marker),false);
 assert.equal(matchesBill({...returned,TotalAmt:249},d,marker),false);
});
test("vendor suggestion is unique, never guesses between two matches",()=>{
 assert.equal(vendorSuggestion("Invoice from Example | Legal PC",[{id:"1",name:"Example Legal PC"}]),"1");
 assert.equal(vendorSuggestion("Example Legal PC and Example Legal",[{id:"1",name:"Example Legal PC"},{id:"2",name:"Example Legal"}]),"");
});
