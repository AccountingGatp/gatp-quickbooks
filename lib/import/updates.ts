import type { Built } from "./entities";
import type { RowDoc } from "../types";

export const UPDATE_TYPES: Record<string, string> = {
  invoices: "Invoice", "credit-memos": "CreditMemo", expenses: "Purchase", checks: "Purchase",
  "card-credits": "Purchase", deposits: "Deposit", transfers: "Transfer", "card-payments": "Transfer",
  bills: "Bill", "vendor-credits": "VendorCredit", "purchase-orders": "PurchaseOrder",
  estimates: "Estimate", "sales-receipts": "SalesReceipt", "refund-receipts": "RefundReceipt",
  "journal-entries": "JournalEntry", "receive-payments": "Payment", "bill-payments": "BillPayment",
};
export const ID_ONLY_UPDATE = new Set(["Deposit", "Transfer", "Payment"]);
export const modificationSheet = (name: string) => /^\s*(modify|update|edit)\b/i.test(name);
const value = (r: any) => String(r?.value ?? "");
const cents = (n: any) => n == null || n === "" || !Number.isFinite(Number(n)) ? NaN : Math.round(Number(n) * 100);
const sameMoney = (a: any, b: any) => Number.isFinite(cents(a)) && cents(a) === cents(b);
const totalLines = (lines: any[]) => lines.reduce((s, l) => s + cents(l.Amount), 0);
const links = (r: any): any[] => [...(r.LinkedTxn || []), ...(r.Line || []).flatMap((l: any) => l.LinkedTxn || [])];
const sales = new Set(["Invoice", "CreditMemo", "Estimate", "SalesReceipt", "RefundReceipt"]);
const expenses = new Set(["Purchase", "Bill", "VendorCredit", "PurchaseOrder"]);
const payment = (type: string) => type === "Payment" || type === "BillPayment";
const headerRefs = (type: string) => sales.has(type) || type === "Payment" ? ["CustomerRef"] :
  ["Bill", "VendorCredit", "PurchaseOrder", "BillPayment"].includes(type) ? ["VendorRef"] :
  type === "Purchase" ? ["AccountRef", "EntityRef"] : type === "Deposit" ? ["DepositToAccountRef"] :
  type === "Transfer" ? ["FromAccountRef", "ToAccountRef"] : [];
const readOnly = ["MetaData", "domain", "status", "HomeTotalAmt", "Balance", "RemainingCredit", "UnappliedAmt", "LinkedTxn", "PrintStatus", "EmailStatus", "DeliveryInfo"];
const strip = (body: any) => { for (const k of readOnly) delete body[k]; return body; };
const editableLines = (r: any) => (r.Line || []).filter((l: any) => l.DetailType !== "SubTotalLineDetail");
const paidInvoice = (r: any) => links(r).length > 0 || !sameMoney(r.Balance, r.TotalAmt);
const linkedHeaders = ["TxnDate", "DueDate", "PrivateNote", "CustomerMemo", "BillEmail", "BillAddr", "ShipAddr", "SalesTermRef", "DepartmentRef"];
const paymentHeaders = ["TxnDate", "PrivateNote", "PaymentMethodRef", "PaymentRefNum", "DocNumber"];
// BillPayment exposes full updates; carry its original allocations and all required fields verbatim.
const billPaymentBody = (before: any, patch: any, identity: any) => strip({ ...headerPatch(before, [
  "VendorRef", "TotalAmt", "Line", "PayType", "CurrencyRef", "TxnDate", "ExchangeRate", "APAccountRef",
  "DepartmentRef", "CheckPayment", "CreditCardPayment", "PrivateNote", "DocNumber",
]), ...patch, ...identity, sparse: false, ProcessBillPayment: false });
const headerPatch = (b: any, keys: string[]) => Object.fromEntries(keys.filter(k => b[k] !== undefined).map(k => [k, b[k]]));
const lineTypes = (type: string) => sales.has(type) ? ["SalesItemLineDetail", "SubTotalLineDetail"] :
  expenses.has(type) ? ["AccountBasedExpenseLineDetail", "ItemBasedExpenseLineDetail"] :
  type === "Deposit" ? ["DepositLineDetail"] : type === "JournalEntry" ? ["JournalEntryLineDetail"] : [];
const canonicalAllocations = (r: any) => (r.Line || []).map((l: any) =>
  JSON.stringify([cents(l.Amount), (l.LinkedTxn || []).map((t: any) => [String(t.TxnType), String(t.TxnId)]).sort()])).sort();
const eq = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);

/** Same ID/version, party and transaction subtype; never creates a replacement transaction. */
export function prepareUpdate(built: Built, existing: any[], previous?: RowDoc["target"], expectedToken?: string) {
  const b = built.body, type = built.entity;
  const matches = existing.filter(r => headerRefs(type).every(k => b[k] == null || value(r[k]) === value(b[k]) && (!b[k].type || b[k].type === r[k]?.type))
    && (type !== "Purchase" || r.PaymentType === b.PaymentType && !!r.Credit === !!b.Credit));
  if (matches.length !== 1) throw new Error(matches.length ? "Several existing records match this party and document. Use a unique QuickBooks ID." : "No existing record matches this party, account and transaction subtype. Update mode never creates a new transaction.");
  const before = matches[0];
  if (b.DocNumber && String(b.DocNumber) !== String(before.DocNumber)) throw new Error("Bulk update cannot renumber an existing record. Keep its current document number.");
  if (!before.Id || before.SyncToken == null) throw new Error("QuickBooks did not return the record version. Check again before updating.");
  if (previous && (previous.id !== String(before.Id) || previous.type !== type || previous.syncToken !== String(before.SyncToken))) throw new Error("This record changed after review. Change columns and check the complete file again before approving the newer version.");
  if (expectedToken != null && expectedToken !== "" && expectedToken !== String(before.SyncToken)) throw new Error("The file's SyncToken is out of date. Export the current record and review the changes again.");
  const identity = { Id: String(before.Id), SyncToken: String(before.SyncToken) };
  const target = { type, id: identity.Id, syncToken: identity.SyncToken };
  const result = (body: any) => ({ body, before, target });
  if (payment(type)) {
    // Never write allocations or totals on an existing payment. Even a sparse payment Line replaces links.
    if (!sameMoney(before.TotalAmt, b.TotalAmt) || !eq(canonicalAllocations(before), canonicalAllocations(b)) ||
        (b.DepositToAccountRef && value(b.DepositToAccountRef) !== value(before.DepositToAccountRef)) ||
        (type === "BillPayment" && (b.PayType !== before.PayType ||
          value(b.CheckPayment?.BankAccountRef || b.CreditCardPayment?.CCAccountRef) !== value(before.CheckPayment?.BankAccountRef || before.CreditCardPayment?.CCAccountRef))))
      throw new Error("Payment amounts, accounts and allocations must stay unchanged. Modify payment details only.");
    if (type === "BillPayment") return result(billPaymentBody(before, headerPatch(b, ["TxnDate", "PrivateNote", "DocNumber"]), identity));
    return result({ ...identity, sparse: true, ...headerPatch(before, ["CustomerRef", "TotalAmt", "CurrencyRef"]), ...headerPatch(b, paymentHeaders), ProcessPayment: false });
  }
  const linked = links(before), invoiceApplied = type === "Invoice" && paidInvoice(before);
  if (type === "Invoice" && (!Number.isFinite(cents(before.Balance)) || !Number.isFinite(cents(before.TotalAmt)))) throw new Error("Unknown invoice balance; update blocked.");
  if (type === "CreditMemo" && !sameMoney(before.RemainingCredit, before.TotalAmt) || type === "Bill" && !sameMoney(before.Balance, before.TotalAmt)) throw new Error("This record has applied payments, credits or unknown balance; update blocked.");
  if (linked.length && (!invoiceApplied || linked.some(l => l.TxnType !== "Payment") || (before.Line || []).some((l: any) => l.LinkedTxn?.length))) throw new Error("This record has linked transactions; bulk replacement is blocked.");
  if ((before.Line || []).some((l: any) => !lineTypes(type).includes(l.DetailType)) || Number(before.TxnTaxDetail?.TotalTax || 0) || before.GlobalTaxCalculation === "TaxInclusive") throw new Error("This record has tax, discounts or grouped lines. Review its changes directly in QuickBooks.");
  if ((b.Line || []).some((l: any) => l.SalesItemLineDetail?.TaxCodeRef?.value === "TAX") || links(b).length) throw new Error("Taxable or linked line replacement is not supported in bulk update mode.");
  if (type === "Deposit" && (before.CashBack || b.CashBack)) throw new Error("Deposits with cash back must be reviewed directly in QuickBooks.");
  if (invoiceApplied) {
    // Invoice.Payment links and Balance are read-only; sending neither preserves the Payment's allocation.
    // Keep existing line identities, total, currency and customer. Do not remove/recreate any lines.
    const old = editableLines(before), next = b.Line || [];
    if (!linked.length || cents(before.Balance) < 0 || cents(before.Balance) > cents(before.TotalAmt) ||
        old.length !== next.length || old.some((l: any) => !l.Id) ||
        totalLines(next) !== cents(before.TotalAmt) || totalLines(old) !== cents(before.TotalAmt) ||
        (b.CurrencyRef && value(b.CurrencyRef) !== value(before.CurrencyRef)) ||
        (b.ExchangeRate != null && Number(b.ExchangeRate) !== Number(before.ExchangeRate)))
      throw new Error("Paid invoice update blocked: keep the same total, currency and number of lines, and use an invoice with verifiable payment links.");
    const Line = old.map((l: any, i: number) => ({
      ...l, ...next[i], Id: l.Id,
      SalesItemLineDetail: { ...l.SalesItemLineDetail, ...next[i].SalesItemLineDetail },
    }));
    return result({ ...identity, sparse: true, ...headerPatch(b, linkedHeaders), Line });
  }
  const body = strip({ ...before, ...b, ...identity, sparse: false });
  if (b.Line) { delete body.TotalAmt; body.Line = b.Line; }
  return result(body);
}

export function restoreUpdate(before: any, id: string, syncToken: string, type = "Invoice") {
  const identity = { Id: id, SyncToken: syncToken };
  if (type === "BillPayment") return billPaymentBody(before, {}, identity);
  if (type === "Payment") return { ...identity, sparse: true, ...headerPatch(before, ["CustomerRef", "TotalAmt", "CurrencyRef", ...paymentHeaders]), PrivateNote: before.PrivateNote ?? "", ProcessPayment: false };
  if (type === "Invoice" && paidInvoice(before)) {
    return { ...identity, sparse: true, ...headerPatch(before, linkedHeaders), PrivateNote: before.PrivateNote ?? "", Line: editableLines(before) };
  }
  const body = strip({ ...before, ...identity, sparse: false });
  if (before.Line) { delete body.TotalAmt; body.Line = editableLines(before); }
  return body;
}
