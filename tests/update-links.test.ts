import assert from "node:assert/strict";
import { test } from "node:test";
import { entityDef, type BuildCtx } from "../lib/import/entities";
import { Resolver } from "../lib/import/resolver";
import { DEFAULT_SETTINGS } from "../lib/types";
import { prepareUpdate, restoreUpdate, UPDATE_TYPES } from "../lib/import/updates";
import { groupKey, unsupportedSheetAction } from "../lib/import/grouping";
import { autoMap } from "../lib/import/automap";
import { flatten } from "../lib/export";

function ctx(): BuildCtx {
  const r = new Resolver("sandbox", DEFAULT_SETTINGS);
  r.add("Account", { id: "1", name: "Checking", type: "Bank", active: true });
  r.add("Account", { id: "2", name: "Undeposited Funds", type: "Other Current Asset", subType: "UndepositedFunds", active: true });
  return { r, settings: DEFAULT_SETTINGS, flip: false, docs: new Map(), usedPayments: new Set(), depositPayments: new Map([
    ["101", { amount: 60, account: "2", customer: "A", deposited: false }],
    ["102", { amount: 40, account: "2", customer: "B", deposited: false }],
  ]) };
}
const deposit = { date: "2026-11-01", bankAccount: "Checking", category: "Undeposited Funds", credit: "100", type: "Deposit", paymentIds: "101,102" };

test("explicit payment links create a multi-payment deposit with the original amounts", () => {
  const c = ctx(), def = entityDef("bank-statement");
  assert.equal(def.check!([deposit], c).length, 0);
  const b = def.build([deposit], c);
  assert.equal(b.entity, "Deposit"); assert.equal(b.body.DepositToAccountRef.value, "1");
  assert.deepEqual(b.body.Line.map((l: any) => [l.Amount, l.LinkedTxn[0].TxnId]), [[60, "101"], [40, "102"]]);
  assert.throws(() => def.build([deposit], c), /already deposited or used/);
});

test("deposit links reject missing, repeated, mismatched and previously deposited receipts", () => {
  const def = entityDef("bank-statement");
  for (const [ids, pattern] of [["999", /not found/], ["101,101", /repeated/], ["101", /do not add up/], ["", /needs Payment IDs/]] as const) assert.throws(() => def.build([{ ...deposit, paymentIds: ids }], ctx()), pattern);
  const c = ctx(); c.depositPayments!.get("101")!.deposited = true;
  assert.throws(() => def.build([deposit], c), /already deposited/);
  const other = ctx(); other.depositPayments!.get("101")!.account = "1";
  assert.throws(() => def.build([deposit], other), /not an available/);
});

test("an explicit bill number permits a verified partial vendor payment", () => {
  const c = ctx(); c.r.add("Vendor", { id: "V", name: "Vendor", active: true });
  c.usedBills = new Set(); c.openBills = new Map([["V", [{ id: "B", docNumber: "INV-1", balance: 150, date: "2026-10-01" }]]]);
  const def = entityDef("bank-statement"), v = { bankAccount: "Checking", payee: "Vendor", type: "BillPayment", debit: "100", billNo: "INV-1" };
  const b = def.build([v], c);
  assert.equal(b.body.Line[0].Amount, 100); assert.equal(b.body.Line[0].LinkedTxn[0].TxnId, "B");
  c.usedBills.clear(); assert.throws(() => def.build([{ ...v, debit: "151" }], c), /exceeds the open balance/);
});

const original = { Id: "45", SyncToken: "3", DocNumber: "I-10", CustomerRef: { value: "C" }, Balance: 100, TotalAmt: 100, DueDate: "2026-12-01", PrivateNote: "Keep this", Line: [{ Id: "1", DetailType: "SalesItemLineDetail", Amount: 100, SalesItemLineDetail: { ItemRef: { value: "P" } } }] };
const built = { entity: "Invoice", label: "Invoice", body: { DocNumber: "I-10", CustomerRef: { value: "C" }, Line: [{ DetailType: "SalesItemLineDetail", Amount: 120, SalesItemLineDetail: { ItemRef: { value: "P" } } }] } };

test("bulk update preserves IDs and unmapped headers and saves a full original", () => {
  const u = prepareUpdate(built, [original]);
  assert.equal(u.body.Id, "45"); assert.equal(u.body.SyncToken, "3"); assert.equal(u.body.sparse, true);
  assert.equal(u.body.DueDate, undefined); assert.equal(u.body.PrivateNote, undefined); assert.equal(u.body.Line[0].Id, "1");
  assert.equal(u.body.Line[0].Amount, 120); assert.equal(u.before.Line[0].Amount, 100);
  assert.equal(u.body.TotalAmt, undefined);
  assert.equal(restoreUpdate(u.before, "45", "4").Line[0].Amount, 100);
});

test("bulk update never creates missing or ambiguous targets or overwrites a newer version", () => {
  assert.throws(() => prepareUpdate(built, []), /never creates/);
  assert.throws(() => prepareUpdate(built, [original, { ...original, Id: "46" }]), /Several existing/);
  assert.throws(() => prepareUpdate(built, [original], { id: "45", type: "Invoice", syncToken: "2" }), /changed after review/);
  assert.throws(() => prepareUpdate(built, [original], undefined, "2"), /out of date/);
  assert.throws(() => prepareUpdate({ ...built, body: { ...built.body, DocNumber: "I-11" } }, [original]), /cannot renumber/);
});

test("bulk update holds paid, applied, taxed and complex documents", () => {
  for (const existing of [{ ...original, Balance: 0 }, { ...original, LinkedTxn: [{ TxnId: "P", TxnType: "Payment" }] }, { ...original, TxnTaxDetail: { TotalTax: 10 } }, { ...original, Line: [{ DetailType: "GroupLineDetail" }] }]) assert.throws(() => prepareUpdate(built, [existing]), /blocked|directly in QuickBooks/);
  assert.throws(() => prepareUpdate({ ...built, entity: "CreditMemo" }, [{ ...original, RemainingCredit: 50 }]), /blocked/);
});

test("modification sheets require explicit update mode and conversion stays blocked", () => {
  assert(unsupportedSheetAction("Modify - Invoices", "invoices", "create"));
  assert.equal(unsupportedSheetAction("Modify - Invoices", "invoices", "update"), null);
  assert.equal(unsupportedSheetAction("Modify - Bills", "bills", "update"), null);
  assert(unsupportedSheetAction("Modify - Bank Statement", "bank-statement", "update"));
  assert(unsupportedSheetAction("Type Chg - Inv to CN", "credit-memos", "update"));
});

test("exported invoices retain version and line columns that map back into update mode", () => {
  const rows = flatten("Invoice", [original]), def = entityDef("invoices");
  const mapping = autoMap(def.fields, Object.keys(rows[0]));
  assert.equal(rows[0].SyncToken, "3");
  assert.equal(mapping.qboId, "Id"); assert.equal(mapping.syncToken, "SyncToken");
  assert.equal(mapping.customer, "Customer"); assert.equal(mapping.item, "Line Product/Service");
  assert.equal(mapping.amount, "Line Amount");
  assert.equal(groupKey(def, { qboId: "45", customer: "C" }, 0), groupKey(def, { qboId: "45", customer: "C" }, 1));
});

test("paid and partially paid invoices keep links, balance, line IDs and original for undo", () => {
  const paid = { ...original, Balance: 0, LinkedTxn: [{ TxnId: "60", TxnType: "Payment" }] };
  for (const Balance of [0, 40]) {
    const before = { ...paid, Balance };
    const changed = { ...built, body: { ...built.body, PrivateNote: "New memo", Line: [{ ...built.body.Line[0], Amount: 100, Description: "New description" }] } };
    const u = prepareUpdate(changed, [before]);
    assert.equal(u.body.sparse, true);
    assert.equal(u.body.Line[0].Id, "1");
    assert.equal(u.body.Line[0].Description, "New description");
    assert.equal(u.body.LinkedTxn, undefined);
    assert.equal(u.body.Balance, undefined);
    assert.equal(u.body.CustomerRef, undefined);
    // Simulate QBO sparse semantics: untouched server-managed payment links and balance survive.
    const after = { ...before, ...u.body };
    assert.deepEqual(after.LinkedTxn, before.LinkedTxn);
    assert.equal(after.Balance, Balance);
    const undo = restoreUpdate(u.before, "45", "4", "Invoice");
    assert.equal(undo.sparse, true);
    assert.equal(undo.LinkedTxn, undefined);
    assert.equal(undo.Line[0].Id, "1");
    assert.equal(undo.PrivateNote, "Keep this");
    assert.throws(() => prepareUpdate(built, [before]), /same total/);
  }
});
test("all enabled modification types expose identity and version mapping", () => {
  for (const key of Object.keys(UPDATE_TYPES)) {
    const def = entityDef(key);
    const mapping = autoMap(def.fields, ["Id", "SyncToken"]);
    assert.equal(mapping.qboId, "Id", key);
    assert.equal(mapping.syncToken, "SyncToken", key);
  }
});
test("expense/check/card credit cannot be confused; bill and journal lines update safely", () => {
  const l = { Id: "1", DetailType: "AccountBasedExpenseLineDetail", Amount: 80 };
  const purchase = { Id: "9", SyncToken: "1", AccountRef: { value: "1" }, EntityRef: { value: "V", type: "Vendor" }, PaymentType: "Check", Line: [l] };
  const b = { entity: "Purchase", label: "Check", body: { PaymentType: "Check", AccountRef: purchase.AccountRef, EntityRef: purchase.EntityRef, Line: [{ ...l, Amount: 90 }] } };
  assert.equal(prepareUpdate(b, [purchase]).body.Line[0].Amount, 90);
  assert.throws(() => prepareUpdate(b, [{ ...purchase, PaymentType: "Cash" }]), /never creates/);
  assert.throws(() => prepareUpdate(b, [{ ...purchase, Credit: true }]), /never creates/);
  const bill = { Id: "11", SyncToken: "0", VendorRef: { value: "V" }, TotalAmt: 80, Balance: 80, Line: [l] };
  const bb = { entity: "Bill", label: "Bill", body: { VendorRef: bill.VendorRef, Line: [l] } };
  assert.equal(prepareUpdate(bb, [bill]).body.Id, "11");
  assert.throws(() => prepareUpdate(bb, [{ ...bill, Balance: 40 }]), /blocked/);
  const lines = [{ Id: "1", DetailType: "JournalEntryLineDetail", Amount: 20, JournalEntryLineDetail: { PostingType: "Debit" } }, { Id: "2", DetailType: "JournalEntryLineDetail", Amount: 20, JournalEntryLineDetail: { PostingType: "Credit" } }];
  assert.equal(prepareUpdate({ entity: "JournalEntry", label: "JE", body: { Line: lines } }, [{ Id: "13", SyncToken: "1", Line: lines }]).body.Line.length, 2);
});
test("payment updates preserve allocations and reject edited totals or links", () => {
  for (const type of ["Payment", "BillPayment"]) {
    const before = { Id: "9", SyncToken: "2", TotalAmt: 40, PrivateNote: "old", Line: [{ Amount: 40, LinkedTxn: [{ TxnId: "7", TxnType: type === "Payment" ? "Invoice" : "Bill" }] }] };
    const b = { entity: type, label: type, body: { TotalAmt: 40, PrivateNote: "new", Line: before.Line } };
    const u = prepareUpdate(b, [before]);
    assert.equal(u.body.sparse, type === "Payment");
    assert.deepEqual(u.body.Line, type === "Payment" ? undefined : before.Line);
    assert.equal(u.body.TotalAmt, before.TotalAmt);
    assert.deepEqual(restoreUpdate(before, "9", "3", type).Line, type === "Payment" ? undefined : before.Line);
    assert.throws(() => prepareUpdate({ ...b, body: { ...b.body, TotalAmt: 41 } }, [before]), /allocations/);
  }
});

test("regression: bill with omitted original line cannot be modified", () => {
  const body = { VendorRef:{value:"V"}, Line:[{DetailType:"AccountBasedExpenseLineDetail",Amount:100,AccountBasedExpenseLineDetail:{AccountRef:{value:"E"}}}] };
  const before = { ...body,Id:"123",SyncToken:"1",TotalAmt:200,Balance:200,
    Line:[{...body.Line[0],Id:"1"},{...body.Line[0],Id:"2"}] };
  assert.throws(() => prepareUpdate({entity:"Bill",label:"Bill",body},[before]), /line count/);
});
test("regression: all existing line details and nested address fields survive sparse Modify", () => {
  const l = {Id:"1",DetailType:"SalesItemLineDetail",Amount:100,Description:"Original",SalesItemLineDetail:{ItemRef:{value:"P"},Qty:2,UnitPrice:50,ClassRef:{value:"C"},ServiceDate:"2026-11-01",TaxCodeRef:{value:"NON"}}};
  const before = {...original, Line:[l], BillAddr:{Line1:"Old",City:"Boston",PostalCode:"12345"}};
  const body = {...built.body, BillAddr:{Line1:"New"}, Line:[{DetailType:l.DetailType,Amount:100,SalesItemLineDetail:{ItemRef:{value:"P"}}}]};
  const u = prepareUpdate({...built,body},[before]);
  assert.equal(u.body.sparse,true); assert.deepEqual(u.body.BillAddr,{Line1:"New",City:"Boston",PostalCode:"12345"});
  assert.deepEqual(u.body.Line,[l]); assert.deepEqual(before.Line,[l]);
});
test("multi-line records match by exported IDs, reject ambiguous, repeated and wrong IDs", () => {
  const line = original.Line[0], second = {...line, Id:"2",Description:"Second",SalesItemLineDetail:{...line.SalesItemLineDetail,ClassRef:{value:"C2"}}};
  const before = {...original,TotalAmt:200,Balance:200,Line:[line,second]};
  const b = {...built,body:{...built.body,Line:[{...built.body.Line[0],Amount:100,Description:"Change second"},{...built.body.Line[0],Amount:100,Description:"Change first"}]}};
  assert.throws(()=>prepareUpdate(b,[before]),/ambiguous line/);
  assert.throws(()=>prepareUpdate(b,[before],undefined,undefined,["1","1"]),/repeated line/);
  assert.throws(()=>prepareUpdate(b,[before],undefined,undefined,["2","999"]),/ambiguous line/);
  assert.throws(()=>prepareUpdate(b,[before],undefined,undefined,["2",""]),/every transaction line/);
  const u=prepareUpdate(b,[before],undefined,undefined,["2","1"]);
  assert.deepEqual(u.body.Line.map((l:any)=>[l.Id,l.Description]),[["1","Change first"],["2","Change second"]]);
  assert.equal(u.body.Line[1].SalesItemLineDetail.ClassRef.value,"C2");
});

test("Modify cannot silently zero an existing line or send conflicting quantity and rate", () => {
  assert.throws(()=>prepareUpdate({...built,body:{...built.body,Line:[{...built.body.Line[0],Amount:0}]}},[original]),/cleared to zero/);
  const before = {...original,Line:[{...original.Line[0],SalesItemLineDetail:{ItemRef:{value:"P"},Qty:2,UnitPrice:50}}]};
  assert.throws(()=>prepareUpdate(built,[before]),/quantity, rate and amount/);
});
