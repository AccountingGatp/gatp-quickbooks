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
const billPaymentBody = (before: any, patch: any, identity: any) => strip({ ...mergeDefined(before, patch), ...identity, sparse: false, ProcessBillPayment: false });
const headerPatch = (b: any, keys: string[]) => Object.fromEntries(keys.filter(k => b[k] !== undefined).map(k => [k, b[k]]));
const lineTypes = (type: string) => sales.has(type) ? ["SalesItemLineDetail", "SubTotalLineDetail"] :
  expenses.has(type) ? ["AccountBasedExpenseLineDetail", "ItemBasedExpenseLineDetail"] :
  type === "Deposit" ? ["DepositLineDetail"] : type === "JournalEntry" ? ["JournalEntryLineDetail"] : [];
const canonicalAllocations = (r: any) => (r.Line || []).map((l: any) =>
  JSON.stringify([cents(l.Amount), (l.LinkedTxn || []).map((t: any) => [String(t.TxnType), String(t.TxnId)]).sort()])).sort();
const eq = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);

// Merge only supplied nonempty fields. Reference objects are atomic when their identity changes.
function mergeDefined(before: any, patch: any): any {
  if (patch === undefined) return before;
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
  if (before && typeof before === "object" && "value" in patch && String(patch.value) !== String(before.value)) return patch;
  const out = { ...(before || {}) };
  for (const [key, val] of Object.entries(patch)) if (val !== undefined) out[key] = mergeDefined(out[key], val);
  return out;
}
const lineKey = (l: any) => {
  const d = l[l.DetailType] || {};
  return JSON.stringify([l.DetailType, value(d.ItemRef), value(d.AccountRef), d.PostingType || ""]);
};

/** No add/remove/reorder-by-position. Each input line must resolve to a unique existing line. */
function preserveLines(before: any, patch: any, lineIds?: string[]) {
  const old = editableLines(before), next = patch.Line || [];
  if (!Array.isArray(next) || !old.length || old.length !== next.length)
    throw new Error("Modify blocked: the uploaded line count does not match QuickBooks. Export and include every existing line; Modify never removes or adds lines.");
  if (lineIds && lineIds.length !== next.length) throw new Error("Modify blocked: one source row must correspond to each existing line.");
  const explicit = lineIds?.some(Boolean);
  if (explicit && lineIds!.some(id => !id)) throw new Error("Supply QuickBooks Line ID on every transaction line.");
  if (old.some((l: any) => !l.Id) || new Set(old.map((l: any) => String(l.Id))).size !== old.length)
    throw new Error("Modify blocked: QuickBooks did not supply unique existing line IDs.");
  const used = new Set<string>(), changes = new Map<string, any>();
  for (let i = 0; i < next.length; i++) {
    const n = next[i];
    const candidates = explicit ? old.filter((l: any) => String(l.Id) === lineIds![i])
      : old.length === 1 ? old : old.filter((l: any) => lineKey(l) === lineKey(n));
    if (candidates.length !== 1) throw new Error("Modify blocked: ambiguous line match. Export the transaction and include its QuickBooks Line ID on every row.");
    const l = candidates[0], id = String(l.Id);
    if (used.has(id) || l.DetailType !== n.DetailType) throw new Error("Modify blocked: repeated line ID or changed line type. Review directly in QuickBooks.");
    if (!Number.isFinite(cents(n.Amount)) || cents(l.Amount) !== 0 && cents(n.Amount) === 0)
      throw new Error("Modify blocked: a nonzero existing line cannot be cleared to zero. Review directly in QuickBooks.");
    const merged = { ...mergeDefined(l, n), Id: l.Id };
    const d = merged[merged.DetailType] || {};
    if (d.Qty != null && d.UnitPrice != null && Number.isFinite(Number(d.Qty)) && Number.isFinite(Number(d.UnitPrice)) &&
        Math.abs(cents(Number(d.Qty)*Number(d.UnitPrice)) - cents(merged.Amount)) > 1)
      throw new Error("Modify blocked: line quantity, rate and amount do not agree. Include the correct quantity and rate in the file.");
    used.add(id);
    changes.set(id, merged);
  }
  return old.map((l: any) => changes.get(String(l.Id)));
}


/** Same ID/version, party and transaction subtype; never creates a replacement transaction. */
export function prepareUpdate(built: Built, existing: any[], previous?: RowDoc["target"], expectedToken?: string, lineIds?: string[]) {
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
  if (b.CurrencyRef && value(b.CurrencyRef) !== value(before.CurrencyRef) ||
      b.ExchangeRate != null && Number(b.ExchangeRate) !== Number(before.ExchangeRate))
    throw new Error("Modify blocked: currency and exchange rate must stay unchanged.");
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
  if (type === "Transfer" && cents(before.Amount) !== 0 && cents(b.Amount) === 0) throw new Error("Modify blocked: cannot clear an existing transfer amount.");
  const hasLines = Array.isArray(before.Line) && before.Line.length > 0 || Array.isArray(b.Line);
  const Line = hasLines ? preserveLines(before, b, lineIds) : undefined;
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
    const headers = headerPatch(b, linkedHeaders);
    return result({ ...mergeDefined(headerPatch(before, Object.keys(headers)), headers), ...identity, sparse: true, Line });
  }
  // Sparse header update and complete, identity-preserving line array. Never reuse a create payload as a full replacement.
  const { Line: _line, ...headers } = b;
  const body = strip({ ...mergeDefined(headerPatch(before, Object.keys(headers).filter(k => headers[k] !== undefined)), headers), ...identity, sparse: true });
  if (Line) { delete body.TotalAmt; body.Line = Line; }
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

// Compare the re-read record with both the requested changes and the preserved original.
const volatile = new Set(["MetaData", "domain", "sparse", "SyncToken", "HomeTotalAmt", "TotalAmt", "Balance", "RemainingCredit", "UnappliedAmt", "LinkedTxn", "Line", "ProcessPayment", "ProcessBillPayment", "LineNum"]);
function sameFields(expected: any, actual: any): boolean {
  if (expected === undefined) return true;
  if (expected === null || typeof expected !== "object") return typeof expected === "number" ? actual != null && actual !== "" && Number.isFinite(Number(actual)) && Math.abs(expected - Number(actual)) < 0.000001 : String(expected) === String(actual);
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length && expected.every((v, i) => sameFields(v, actual[i]));
  if (!actual || typeof actual !== "object") return false;
  // QuickBooks may return canonical display names; reference IDs and types are authoritative.
  return Object.entries(expected).every(([k,v]) => (k === "name" && "value" in expected) || k === "LineNum" || sameFields(v, actual[k]));
}
const linkKey = (r: any) => links(r).map(l => [String(l.TxnType), String(l.TxnId), String(l.TxnLineId ?? "")].join("|")).sort();
export function assertVerifiedUpdate(type: string, before: any, body: any, returned: any, actual: any) {
  const fail = (what: string): never => { throw new Error("QuickBooks update verification failed for " + type + " " + before.Id + ": " + what + ". Stop and contact support; do not upload again. The original backup and API response are retained."); };
  if (!actual || !returned || String(actual.Id) !== String(before.Id) || String(returned.Id) !== String(before.Id) ||
      returned.SyncToken == null || String(actual.SyncToken) !== String(returned.SyncToken) || String(actual.SyncToken) === String(before.SyncToken)) fail("record identity/version could not be verified");
  const expected = mergeDefined(before, body);
  for (const [k, v] of Object.entries(expected)) if (!volatile.has(k) && !sameFields(v, actual[k])) fail("field " + k + " differs");
  const expectedLines = editableLines(expected), actualLines = editableLines(actual);
  if (!sameFields(expectedLines, actualLines)) fail("transaction lines or their details differ");
  if (!eq(linkKey(before), linkKey(actual))) fail("linked transactions differ");
  if (payment(type) || type === "Invoice" && paidInvoice(before)) {
    for (const key of ["TotalAmt","Balance","UnappliedAmt"]) if (before[key] != null && !sameMoney(before[key], actual[key])) fail("payment total or balance changed");
  } else if (expectedLines.length && type !== "JournalEntry" && before.TotalAmt != null) {
    if (totalLines(expectedLines) !== cents(actual.TotalAmt)) fail("transaction total differs");
    for (const key of ["Balance","RemainingCredit"]) if (before[key] != null && sameMoney(before[key], before.TotalAmt) && !sameMoney(actual[key], actual.TotalAmt)) fail("open balance or credit differs");
  } else if (body.Amount != null && !sameMoney(body.Amount, actual.Amount)) fail("amount differs");
}
