import type { Built } from "./entities";
import type { RowDoc } from "../types";

export const UPDATE_TYPES: Record<string, string> = { invoices: "Invoice", "credit-memos": "CreditMemo" };
export const modificationSheet = (name: string) => /^\s*(modify|update|edit)\b/i.test(name);

/** Updates must have an unambiguous customer/document identity and preserve the reviewed version. */
export function prepareUpdate(built: Built, existing: any[], previous?: RowDoc["target"], expectedToken?: string) {
  const b = built.body;
  const matches = existing.filter((r) => String(r.CustomerRef?.value) === String(b.CustomerRef?.value));
  if (matches.length !== 1) throw new Error(matches.length ? "Several existing records match this customer and document. Use a unique QuickBooks ID." : "No existing record matches this customer and document. Update mode never creates a new transaction.");
  const before = matches[0];
  if (b.DocNumber && String(b.DocNumber) !== String(before.DocNumber)) throw new Error("Bulk update cannot renumber an existing record. Keep its current document number.");
  if (!before.Id || before.SyncToken == null) throw new Error("QuickBooks did not return the record version. Check again before updating.");
  if (previous && (previous.id !== String(before.Id) || previous.type !== built.entity || previous.syncToken !== String(before.SyncToken))) throw new Error("This record changed after review. Change columns and check the complete file again before approving the newer version.");
  if (expectedToken != null && expectedToken !== "" && expectedToken !== String(before.SyncToken)) throw new Error("The file's SyncToken is out of date. Export the current record and review the changes again.");
  const open = Number(built.entity === "Invoice" ? before.Balance : before.RemainingCredit), total = Number(before.TotalAmt);
  const links = before.LinkedTxn || [];
  const linked = links.length > 0 || Math.abs(open - total) > 0.004;
  const paidInvoice = built.entity === "Invoice" && linked && links.length > 0 && links.every((l: any) => l.TxnType === "Payment" && l.TxnId);
  if (!Number.isFinite(open) || !Number.isFinite(total) || (linked && !paidInvoice)) throw new Error("This record has unsupported links or unknown balance. Bulk replacement is blocked.");
  if (paidInvoice) {
    const applied = Math.round((total - open) * 100);
    const lines = b.Line || [];
    const amounts = lines.map((l: any) => Number(l.Amount));
    const proposed = Math.round(amounts.reduce((sum: number, amount: number) => sum + amount, 0) * 100);
    if (open < 0 || applied < 0 || !lines.length || amounts.some((n: number) => !Number.isFinite(n)) || proposed < applied) throw new Error("The revised invoice total cannot be below the amount already applied.");
    if ((b.CurrencyRef && b.CurrencyRef.value !== before.CurrencyRef?.value) || (b.ExchangeRate != null && Number(b.ExchangeRate) !== Number(before.ExchangeRate ?? 1))) throw new Error("Changing currency or exchange rate on a paid invoice is blocked.");
    if (Number(before.Deposit || 0) || (before.Line || []).some((l: any) => l.LinkedTxn?.length)) throw new Error("This paid invoice has additional linked lines or deposits. Review directly in QuickBooks.");
  }
  if ((before.Line || []).some((l: any) => !["SalesItemLineDetail", "SubTotalLineDetail"].includes(l.DetailType)) || Number(before.TxnTaxDetail?.TotalTax || 0) || before.GlobalTaxCalculation === "TaxInclusive") throw new Error("This record has tax, discounts or grouped lines. Review its changes directly in QuickBooks.");
  if ((b.Line || []).some((l: any) => l.SalesItemLineDetail?.TaxCodeRef?.value === "TAX")) throw new Error("Taxable line replacement is not supported in bulk update mode yet.");
  const body = { ...(paidInvoice ? {} : before), ...b, Id: String(before.Id), SyncToken: String(before.SyncToken), sparse: paidInvoice };
  for (const key of ["MetaData", "domain", "status", "TotalAmt", "HomeTotalAmt", "Balance", "RemainingCredit", "LinkedTxn", "PrintStatus", "EmailStatus", "DeliveryInfo"]) delete body[key];
  // A full update replaces the complete line collection; do not append new lines with a sparse update.
  body.Line = b.Line;
  return { body, before, target: { type: built.entity, id: String(before.Id), syncToken: String(before.SyncToken) } };
}

export function restoreUpdate(before: any, id: string, syncToken: string) {
  const paidInvoice = Array.isArray(before.LinkedTxn) && before.LinkedTxn.length > 0 && before.LinkedTxn.every((l: any) => l.TxnType === "Payment");
  const body = { ...before, Id: id, SyncToken: syncToken, sparse: paidInvoice };
  for (const key of ["MetaData", "domain", "status", "TotalAmt", "HomeTotalAmt", "Balance", "RemainingCredit", "LinkedTxn", "PrintStatus", "EmailStatus", "DeliveryInfo"]) delete body[key];
  return body;
}
