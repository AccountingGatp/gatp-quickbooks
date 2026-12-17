import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { ObjectId } from "mongodb";
import * as XLSX from "xlsx";
import { readWorkbook } from "../lib/parse/file";
import { mappingForType } from "../lib/import/mapping";
import { DEFAULT_SETTINGS } from "../lib/types";

let job: any, rows: any[], records: any[];
const match = (r: any, q: any) => Object.entries(q).every(([k, v]) => v && typeof v === "object" && "$nin" in v ? !(v.$nin as any[]).includes(r[k]) : String(r[k]) === String(v));
const R = {
  find(q: any) { const c = { sort: () => c, toArray: async () => structuredClone(rows.filter((r) => match(r, q))), async *[Symbol.asyncIterator]() { yield* rows.filter(r => match(r, q)); } }; return c; },
  async bulkWrite(ops: any[]) { for (const op of ops) { const r = rows.find((r) => String(r._id) === String(op.updateOne.filter._id)); Object.assign(r, op.updateOne.update.$set); for (const k of Object.keys(op.updateOne.update.$unset || {})) delete r[k]; } },
};
function replace(path: string, exports: any) { const key = require.resolve(path); require(key); require.cache[key]!.exports = exports; }
replace("../lib/db", { jobs: async () => ({ findOne: async () => structuredClone(job), updateOne: async (_q: any, u: any) => Object.assign(job, u.$set) }), jobRows: async () => R, companies: async () => ({}), rules: async () => ({}), mappings: async () => ({ updateOne: async () => {} }) });
const lists: Record<string, any[]> = {
  Customer: [{ id: "C", name: "Customer", active: true }],
  Vendor: [{ id: "V", name: "Vendor", active: true }],
  Item: [{ id: "P", name: "Service", active: true }],
  Account: [{ id: "B", name: "Bank", type: "Bank", active: true }, { id: "S", name: "Savings", type: "Bank", active: true },
    { id: "CC", name: "Card", type: "Credit Card", active: true }, { id: "E", name: "Supplies", type: "Expense", active: true }]
};
replace("../lib/qbo/lists", { getList: async (_realm: string, kind: string) => lists[kind] || [] });
replace("../lib/qbo/client", { escapeQ: (s: string) => s, query: async (_realm: string, sql: string) => {
  const type = sql.match(/from (\w+)/i)![1];
  if (sql.includes("DocNumber IN") && type === "Bill" && sql.includes("'B1'")) return { Bill: [{ Id: "80", DocNumber: "B1", VendorRef: { value: "V" } }] };
  if (sql.includes("DocNumber IN") && type === "Invoice" && sql.includes("'I1'")) return { Invoice: [{ Id: "81", DocNumber: "I1", CustomerRef: { value: "C" } }] };
  return { [type]: structuredClone(records) };
} });
function stub(path: string, exports: any) {
  const key = require.resolve(path);
  require.cache[key] = { id: key, filename: key, loaded: true, exports } as NodeModule;
}
stub("../lib/http", { requireSession: async () => ({name: "Test user"}), route: (fn: any) => fn });
stub("../lib/jobs", { getJob: async () => structuredClone(job) });
stub("../lib/audit", { logActivity: async () => {} });
stub("../lib/import/post", { lockJob: async () => ({ ...structuredClone(job), _id: job._id }), unlockJob: async () => {} });
const { validateJob } = require("../lib/import/validate") as typeof import("../lib/import/validate");

beforeEach(() => {
  job = { _id: new ObjectId(), entity: "invoices", realmId: "sandbox", status: "review", counts: {}, settings: { ...DEFAULT_SETTINGS, duplicateCheck: false, applyRules: false } };
  records = []; rows = [];
});
const add = (values: any) => rows.push({ _id: String(rows.length), jobId: String(job._id), idx: rows.length, sheetRow: rows.length + 2, status: "pending", values, issues: [], group: "" });

test("a bad line blocks its complete invoice and excludes its new names from confirmation", async () => {
  add({ docNumber: "I-1", customer: "New Customer", date: "2026-11-01", item: "Service", amount: "10" });
  add({ docNumber: "I-1", customer: "New Customer", date: "2026-11-01", item: "Missing Service", amount: "10" });
  const result = await validateJob(String(job._id));
  assert.equal(result.counts.ready, 0); assert.equal(result.counts.error, 2);
  assert.deepEqual(job.newNames, []); assert(rows.every((r) => r.status === "error"));
});

test("validation freezes the reviewed update version and blocks a newer QuickBooks edit", async () => {
  job.operation = "update";
  records = [{ Id: "45", SyncToken: "3", DocNumber: "I-1", CustomerRef: { value: "C" }, TotalAmt: 10, Balance: 10, Line: [{ Id: "1", DetailType: "SalesItemLineDetail", Amount: 10 }] }];
  add({ docNumber: "I-1", customer: "Customer", date: "2026-11-01", item: "Service", amount: "20" });
  assert.equal((await validateJob(String(job._id))).counts.ready, 1);
  assert.equal(rows[0].target.syncToken, "3");
  records[0].SyncToken = "4";
  assert.equal((await validateJob(String(job._id))).counts.error, 1);
  assert.equal(rows[0].target.syncToken, "3");
  assert(rows[0].issues.some((i: any) => /changed after review/.test(i.msg)));
});

test("create mode cannot accidentally replay exported QuickBooks IDs", async () => {
  add({ qboId: "45", customer: "Customer", date: "2026-11-01", item: "Service", amount: "20" });
  assert.equal((await validateJob(String(job._id))).counts.error, 1);
  assert(rows[0].issues.some((i: any) => /Choose Update existing/.test(i.msg)));
});

test("a successful recheck clears old posting errors", async () => {
  add({ customer: "Customer", date: "2026-11-01", item: "Service", amount: "20" });
  rows[0].status = "failed"; rows[0].error = "Old API refusal";
  assert.equal((await validateJob(String(job._id))).counts.ready, 1);
  assert.equal(rows[0].error, undefined);
});

test("individual transaction processing does not group repeated document numbers", async () => {
  job.settings.processEachLine = true;
  for (const amount of ["10", "20"]) add({ docNumber: "I-1", customer: "Customer", date: "2026-11-01", item: "Service", amount });
  const result = await validateJob(String(job._id));
  assert.equal(result.counts.ready, 2); assert.equal(result.counts.transactions, 2);
  assert.notEqual(rows[0].group, rows[1].group);
});

test("individual transactions never inherit a prior row's missing customer", async () => {
  job.settings.processEachLine = true;
  add({ docNumber: "I-1", customer: "Customer", date: "2026-11-01", item: "Service", amount: "10" });
  add({ docNumber: "I-1", date: "2026-11-01", item: "Service", amount: "20" });
  const result = await validateJob(String(job._id));
  assert.equal(result.counts.ready, 1); assert.equal(result.counts.error, 1);
});

test("zero transactions are skipped without creating names and rechecked when disabled", async () => {
  job.settings.skipZero = true;
  add({ customer: "New customer", date: "2026-11-01", item: "Service", amount: "0" });
  assert.equal((await validateJob(String(job._id))).counts.skipped, 1);
  assert.deepEqual(job.newNames, []); assert.equal(rows[0].skipReason, "zero");
  job.settings.skipZero = false;
  assert.equal((await validateJob(String(job._id))).counts.ready, 1);
  assert.equal(rows[0].skipReason, undefined);
});

test("negative conversion applies to Expense/Checks without reversing bank statement direction", async () => {
  job.entity = "expenses"; job.settings.negativeToPositive = true;
  add({ date: "2026-11-01", amount: "-20", account: "Missing bank", category: "Missing expense" });
  await validateJob(String(job._id)); assert.equal(rows[0].values.amount, "20");
  assert(rows[0].issues.some((i: any) => /converted to positive/.test(i.msg)));
  job.entity = "bank-statement"; rows[0].values = { date: "2026-11-01", amount: "-20", bankAccount: "Missing bank", category: "Missing expense" };
  await validateJob(String(job._id)); assert.equal(rows[0].values.amount, "-20");
});

test("text truncation can be disabled to block overlong reference numbers", async () => {
  job.settings.truncateText = false;
  add({ docNumber: "A".repeat(30), customer: "Customer", date: "2026-11-01", item: "Service", amount: "20" });
  assert.equal((await validateJob(String(job._id))).counts.error, 1);
  assert.equal(rows[0].values.docNumber.length, 30);
  assert(rows[0].issues.some((i: any) => /Shorten it/.test(i.msg)));
});

test("Modify refuses individual-line replacement before changing existing records", async () => {
  job.operation = "update"; job.settings.processEachLine = true;
  await assert.rejects(validateJob(String(job._id)), /Modify requires complete transactions/);
});

const { prepareUpdate, assertVerifiedUpdate } = require("../lib/import/updates") as typeof import("../lib/import/updates");
const { catalogForOperation, entityDef } = require("../lib/import/entities") as typeof import("../lib/import/entities");
const { Resolver } = require("../lib/import/resolver") as typeof import("../lib/import/resolver");
const { PUT } = require("../app/api/jobs/[id]/mapping/route") as typeof import("../app/api/jobs/[id]/mapping/route");

for (const def of catalogForOperation("update")) {
  test("Excel → mapping API → validated Modify review: " + def.label, async () => {
    job.operation = "update"; job.entity = def.key; job.status = "mapping";
    job.settings.autoCreate = false;
    const source: Record<string,string> = {
      qboId: "777", syncToken: "2", docNumber: "D1", date: "2026-11-01", customer: "Customer",
      vendor: "Vendor", payee: "Vendor", account: def.key === "card-credits" ? "Card" : "Bank",
      category: "Supplies", item: "Service", amount: "100", from: "Bank", to: "Savings",
      bankAccount: "Bank", ccAccount: "Card", billNo: "B1", invoiceNo: "I1", memo: "New memo", description: "New description"
    };
    const vals = Object.fromEntries(def.fields.filter(f => source[f.key]).map(f => [f.key, source[f.key]]));
    const input = def.key === "journal-entries" ? [{ ...vals, account: "Supplies" }, { ...vals, account: "Bank", amount: "-100" }] : [vals];
    const used = def.fields.filter(f => f.key in input[0]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([used.map(f => f.label), ...input.map(v => used.map(f => v[f.key]))]), "Modify");
    const [sheet] = readWorkbook(XLSX.write(wb, { type: "array", bookType: "xlsx" }), "modify.xlsx");
    job.headers = sheet.headers;
    for (const row of sheet.rows) {
      add({});
      rows[rows.length-1].raw = Object.fromEntries(sheet.headers.map((h, i) => ["c"+i, row.data[h]]));
    }
    // Simulated original using the actual builder, with exact identity, account and payment allocations.
    const r = new Resolver("sandbox", job.settings);
    await r.load(["Account","Vendor","Customer","Item"]);
    const ctx = { r, settings: job.settings, flip: false, update: true, docs: new Map([
      ["Bill|b1", [{id:"80", party:"V"}]], ["Invoice|i1", [{id:"81", party:"C"}]]
    ]) };
    const original = entityDef(def.key).build(input, ctx);
    if (original.body.Line) original.body.Line = original.body.Line.map((l: any, i: number) => ({ ...l, Id: String(i+1) }));
    records = [{ ...original.body, Id: "777", SyncToken: "2", TotalAmt: 100, Balance: 100, RemainingCredit: 100 }];
    const mapping = mappingForType(def, sheet.headers);
    const res: any = await PUT(new Request("http://localhost/api/jobs/test/mapping", {
      method:"PUT", body: JSON.stringify({entity:def.key, mapping, settings:job.settings})
    }), { params: Promise.resolve({id:String(job._id)}) });
    assert.equal(res.counts.ready, input.length, JSON.stringify(rows.map(r => r.issues)));
    assert.equal(res.counts.error, 0);
    assert(rows.every(row => row.target?.id === "777" && row.target?.syncToken === "2"));
    assert.equal(job.status, "review");
    // Run the same preservation/readback contract used by posting against each builder's realistic existing lines.
    const before = { ...records[0], PrivateNote: "Original memo" };
    if (before.Line) before.Line = before.Line.map((l: any) => ({...l, Description:"Original description"}));
    const built = entityDef(def.key).build(input, ctx);
    const u = prepareUpdate(built, [before], rows[0].target, "2", input.map(() => ""));
    const actual = {...before, ...u.body, SyncToken:"3"};
    assertVerifiedUpdate(built.entity,before,u.body,{Id:"777",SyncToken:"3"},actual);
    assert.throws(() => assertVerifiedUpdate(built.entity,before,u.body,{Id:"777",SyncToken:"3"},{...actual,PrivateNote:"Unexpected data loss"}),/verification failed/);
  });
}
