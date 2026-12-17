// Posting an import to QuickBooks, in small timed chunks (the browser calls this repeatedly, so it
// works within Vercel's time limits and can be resumed from History if the tab is closed).
// Safety:
//  - one poster per import at a time (job lock)
//  - transaction batches and their request IDs are saved before sending and replayed unchanged
//  - only transactions whose rows are all "ready" are posted; rows with errors are left out
import { ObjectId } from "mongodb";
import { createHash, randomUUID } from "crypto";
import { jobRows, jobs, postBatches, companies } from "../db";
import { batch, query, escapeQ, type BatchOp } from "../qbo/client";
import { addToList, clearLists } from "../qbo/lists";
import { assertCompleteResults, type PostBatchDoc } from "./batches";
import { unsupportedSheetAction } from "./grouping";
import { logActivity } from "../audit";
import { entityDef, type BuildCtx } from "./entities";
import { Resolver, norm } from "./resolver";
import { fillGroup, jobSettings, loadOpenBills, paysBills, recount, refKinds, validateJob } from "./validate";
import type { CreatedRef, JobDoc, ListKind, RowDoc } from "../types";
import { loadPaymentLinks } from "./payment-links";
import { prepareUpdate, restoreUpdate, ID_ONLY_UPDATE, assertVerifiedUpdate } from "./updates";
import { loadUpdateTargets, targetsFor } from "./update-targets";

const LOCK_MS = 300_000;

export async function lockJob(id: ObjectId, user: string) {
  const now = Date.now();
  const r = await (await jobs()).findOneAndUpdate(
    { _id: id, $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lt: now } }] },
    { $set: { lockUntil: now + LOCK_MS, lockToken: randomUUID() } },
    { returnDocument: "after" },
  );
  if (!r) throw new Error("This import is being worked on in another tab or by another person. Wait a moment and try again.");
  return r;
}
export async function unlockJob(id: ObjectId, lockToken: string | undefined) {
  await (await jobs()).updateOne({ _id: id, lockToken }, { $unset: { lockUntil: "", lockToken: "" } });
}

const requestId = (jobId: string, parts: string[]) =>
  createHash("sha256").update(jobId + "|" + parts.join(",")).digest("hex").slice(0, 36);

export async function lockCompany(realmId: string) {
  const token = randomUUID();
  const got = await (await companies()).findOneAndUpdate(
    { _id: realmId, $or: [{ postingLockUntil: { $exists: false } }, { postingLockUntil: { $lt: Date.now() } }] },
    { $set: { postingLockUntil: Date.now() + LOCK_MS, postingLockToken: token } },
  );
  if (!got) throw new Error("Another import, delete or undo is working in this company. Wait for it to finish, then retry.");
  return token;
}

export async function unlockCompany(realmId: string, token: string) {
  await (await companies()).updateOne({ _id: realmId, postingLockToken: token }, { $unset: { postingLockUntil: "", postingLockToken: "" } });
}

async function renewLocks(job: JobDoc, token: string) {
  const until = Date.now() + LOCK_MS;
  const j = await (await jobs()).updateOne({ _id: job._id, lockToken: job.lockToken }, { $set: { lockUntil: until } });
  const c = await (await companies()).updateOne({ _id: job.realmId, postingLockToken: token }, { $set: { postingLockUntil: until } });
  if (!j.matchedCount || !c.matchedCount) throw new Error("The import lock expired. Stop and resume from History before continuing.");
}

/** Create names that the file uses but QuickBooks does not have yet (vendors, customers, classes, …). */
async function createMissing(job: JobDoc, r: Resolver, def: ReturnType<typeof entityDef>, rows: RowDoc[], created: CreatedRef[]) {
  const failures = new Map<string, string>();
  const need = new Map<string, { kind: ListKind; name: string }>();
  for (const row of rows) {
    for (const f of def.fields) {
      if (f.type !== "ref" || !f.ref || !row.values[f.key]) continue;
      const prefer = f.prefer || (def.key === "deposits" || def.group === "Sales" ? "Customer" : "Vendor");
      if (r.find(f.ref, row.values[f.key], prefer)) continue;
      const k = r.canCreate(f.ref, prefer);
      if (k) need.set(`${k}|${norm(row.values[f.key])}`, { kind: k, name: row.values[f.key].trim() });
    }
  }
  const list = [...need.values()];
  for (let i = 0; i < list.length; i += 30) {
    const part = list.slice(i, i + 30);
    const ops: BatchOp[] = part.map((n, j) => ({
      bId: String(j), operation: "create", entity: n.kind,
      body: ["Vendor", "Customer"].includes(n.kind) ? { DisplayName: n.name.replace(/:/g, "-").slice(0, 500) } : { Name: n.name.replace(/:/g, "-").slice(0, 100) },
    }));
    const res = await batch(job.realmId, ops, requestId(String(job._id), ["names", ...part.map((p) => p.kind + p.name)]));
    assertCompleteResults(ops, res);
    for (let j = 0; j < part.length; j++) {
      const n = part[j], x = res[j];
      if (x.ok) {
        const item = { id: x.entity.Id, name: x.entity.DisplayName || x.entity.Name, full: x.entity.FullyQualifiedName, active: true, syncToken: x.entity.SyncToken, kind: n.kind };
        r.add(n.kind, item);
        await addToList(job.realmId, n.kind, item);
        created.push({ type: n.kind, id: x.entity.Id, name: item.name });
      } else if (/duplicate/i.test(x.error || "")) {
        // made by someone else meanwhile (or exists as another name type): re-read and continue
        await r.load([n.kind], true);
        if (!r.find(n.kind, n.name)) failures.set(`${n.kind}|${norm(n.name)}`, x.error || "A different name type already uses this name.");
      } else failures.set(`${n.kind}|${norm(n.name)}`, x.error || "QuickBooks refused this name.");
    }
  }
  return failures;
}

export type PostProgress = { done: boolean; counts: JobDoc["counts"]; status: string; message?: string };

/** Replay the exact stored request after interruption, even if row statuses were partly saved. */
async function finishBatch(intent: PostBatchDoc, job: JobDoc, resolver?: Resolver) {
  const B = await postBatches(), R = await jobRows();
  const updates = intent.ops.filter(op => op.operation === "update" && job.operation === "update");
  if (job.operation === "update" && (updates.length !== intent.ops.length || updates.some(op => !intent.groups.some(g => g.bId === op.bId && String(g.original?.Id) === String(op.body.Id))))) throw new Error("Modification request is missing a matching original backup or contains an unexpected operation. Automatic posting is blocked.");
  if (updates.length && intent.safeUpdateVersion !== 1) throw new Error("An older modification request may contain an unsafe replacement payload. Do not resume or retry it. Contact support to review the stored backup and QuickBooks record.");
  let results = intent.results;
  if (!results) {
    results = await batch(intent.realmId, intent.ops, intent._id);
    assertCompleteResults(intent.ops, results);
    await B.updateOne({ _id: intent._id }, { $set: { results } });
  }
  assertCompleteResults(intent.ops, results);
  // Read back every successful modified transaction before reporting any as posted.
  for (const type of new Set(updates.map(op => op.entity))) {
    const successful = updates.filter(op => op.entity === type && results!.some(r => r.bId === op.bId && r.ok));
    if (!successful.length) continue;
    const read = await query(intent.realmId, `select * from ${type} where Id IN (${successful.map(op => "'" + escapeQ(String(op.body.Id)) + "'").join(",")}) maxresults 1000`);
    for (const op of successful) {
      const group = intent.groups.find(g => g.bId === op.bId)!;
      const response = results.find(r => r.bId === op.bId)!;
      const actual = (read[type] || []).find((r: any) => String(r.Id) === String(op.body.Id));
      assertVerifiedUpdate(type, group.original, op.body, response.entity, actual);
    }
  }
  for (const res of results) {
    const op = intent.ops.find((x) => x.bId === res.bId)!;
    const group = intent.groups.find((x) => x.bId === res.bId)!;
    const e = res.entity || {};
    await R.updateMany({ jobId: intent.jobId, idx: { $in: group.idxs } }, res.ok ? {
      $set: { status: "posted", postedAt: new Date(), ...(group.original ? { original: group.original } : {}), qbo: { type: op.entity, id: String(e.Id), docNumber: e.DocNumber, syncToken: e.SyncToken, total: Number(e.TotalAmt ?? e.Amount ?? 0), paymentType: e.PaymentType, credit: !!e.Credit } },
      $unset: { error: "" },
    } : { $set: { status: "failed", error: res.error } });
    if (res.ok && entityDef(job.entity).list && resolver) {
      const kind = entityDef(job.entity).list!.kind as ListKind;
      resolver.add(kind, { id: String(e.Id), name: e.DisplayName || e.Name, full: e.FullyQualifiedName, active: true, kind, type: e.AccountType || e.Type });
    }
  }
  if (entityDef(job.entity).list) await clearLists(intent.realmId);
  await B.updateOne({ _id: intent._id }, { $set: { completed: true } });
}

export async function postChunk(jobId: string, user: string, budgetMs = 40_000): Promise<PostProgress> {
  const id = new ObjectId(jobId);
  const job = await lockJob(id, user);
  const started = Date.now();
  const J = await jobs(), Rw = await jobRows(), B = await postBatches();
  let companyLock: string | undefined;
  try {
    companyLock = await lockCompany(job.realmId);
    const unsupported = unsupportedSheetAction(job.sheetName || "", job.entity, job.operation);
    if (unsupported) throw new Error(unsupported);
    if (!["review", "posting", "partial", "failed"].includes(job.status)) throw new Error("This import cannot be posted in its current state.");
    // Older interrupted imports have no durable payload, so cannot be safely reconstructed.
    const pending = await B.find({ jobId, completed: false }).sort({ createdAt: 1 }).toArray();
    const uncertain = await Rw.find({ jobId, status: "posting" }).toArray();
    const covered = new Set(pending.flatMap((p) => p.groups.flatMap((g) => g.idxs)));
    if (uncertain.some((r) => !covered.has(r.idx))) throw new Error("An older import stopped before its QuickBooks result was saved. Check these rows in QuickBooks before retrying; automatic replay is blocked to prevent duplicates.");
    if (job.status !== "posting") await validateJob(jobId, undefined, true);
    if (job.status !== "posting") {
      await J.updateOne({ _id: id }, { $set: { status: "posting", updatedAt: new Date() } });
      await logActivity({ user, realmId: job.realmId, companyName: job.companyName, action: "Started posting", detail: `${job.entityLabel}, ${job.fileName}`, jobId });
    }
    for (const intent of pending) {
      await finishBatch(intent, job);
      await renewLocks(job, companyLock);
      await J.updateOne({ _id: id, lockToken: job.lockToken }, { $set: { lockUntil: Date.now() + LOCK_MS } });
      if (Date.now() - started >= budgetMs) return { done: false, counts: await recount(jobId), status: "posting" };
    }

    const def = entityDef(job.entity);
    const settings = await jobSettings(job);
    const r = new Resolver(job.realmId, settings);
    await r.load(refKinds(def));
    const created: CreatedRef[] = [...(job.created || [])];
    const all = await Rw.find({ jobId, status: { $in: ["ready", "error", "failed"] } }).sort({ idx: 1 }).toArray();
    const byGroup = new Map<string, RowDoc[]>();
    for (const row of all) byGroup.set(row.group, [...(byGroup.get(row.group) || []), row]);
    const postable = [...byGroup.entries()].filter(([, rows]) => rows.every((x) => x.status === "ready"));
    const ctx: BuildCtx = { r, settings, flip: !!job.flipSign, update: job.operation === "update", docs: new Map() };
    await loadPaymentLinks(job.realmId, postable.flatMap(([, rows]) => rows.map((x) => x.values)), ctx);
    const targets = job.operation === "update" ? await loadUpdateTargets(job.realmId, def.key, postable.flatMap(([, rows]) => rows.map((x) => x.values))) : [];
    const usedTargets = new Set<string>();
    if (paysBills(def, postable.flatMap(([, rows]) => rows.map((x) => x.values)))) { ctx.openBills = await loadOpenBills(job.realmId); ctx.usedBills = new Set(); }
    for (const dl of def.docLookups || []) {
      const nums = [...new Set(postable.flatMap(([, rows]) => rows.map((x) => x.values[dl.field]).filter(Boolean)))];
      for (let i = 0; i < nums.length; i += 40) {
        const res = await query(job.realmId, `select * from ${dl.type} where DocNumber IN (${nums.slice(i, i + 40).map((n) => `'${escapeQ(n)}'`).join(",")}) maxresults 1000`);
        if ((res[dl.type] || []).length >= 1000) throw new Error("Too many matching documents. Narrow the import so every payment target can be verified.");
        for (const t of res[dl.type] || []) {
          const k = `${dl.type}|${String(t.DocNumber).toLowerCase()}`;
          ctx.docs.set(k, [...(ctx.docs.get(k) || []), { id: t.Id, party: t.VendorRef?.value || t.CustomerRef?.value }]);
        }
      }
    }
    let cursor = 0;
    while (cursor < postable.length && Date.now() - started < budgetMs) {
      const chunk = postable.slice(cursor, cursor + 30);
      cursor += chunk.length;
      const nameFailures = await createMissing(job, r, def, chunk.flatMap(([, rows]) => rows), created);
      await renewLocks(job, companyLock);
      await J.updateOne({ _id: id, lockToken: job.lockToken }, { $set: { created, lockUntil: Date.now() + LOCK_MS } });
      const ops: BatchOp[] = [], groups: PostBatchDoc["groups"] = [];
      for (let j = 0; j < chunk.length; j++) {
        const [, rows] = chunk[j];
        try {
          // A failed name creation must not leak placeholder IDs into a QuickBooks transaction.
          for (const row of rows) for (const f of def.fields) if (f.type === "ref" && f.ref && row.values[f.key]) {
            const prefer = f.prefer || (def.key === "deposits" || def.group === "Sales" ? "Customer" : "Vendor");
            const hit = r.find(f.ref, row.values[f.key], prefer);
            if (!hit || hit.isNew) {
              const kind = f.ref === "Name" ? prefer : f.ref;
              throw new Error(`QuickBooks could not create or resolve ${f.label} “${row.values[f.key]}”: ${nameFailures.get(`${kind}|${norm(row.values[f.key])}`) || "Check the company's tracking settings and check the rows again."}`);
            }
          }
          const built = def.build(fillGroup(def, rows.map((x) => x.values)), ctx);
          if (job.operation === "update") {
            if (ID_ONLY_UPDATE.has(built.entity) && !rows[0].values.qboId) throw new Error("This transaction type requires an exported QuickBooks ID.");
            const u = prepareUpdate(built, targetsFor(targets, rows[0].values), rows[0].target, rows[0].values.syncToken, rows.map(r => r.values.lineId || ""));
            if (!rows[0].target) throw new Error("Check and review the update target before posting.");
            if (usedTargets.has(u.target.id)) throw new Error("The same QuickBooks record is targeted more than once in this file.");
            usedTargets.add(u.target.id);
            ops.push({ bId: String(j), operation: "update", entity: built.entity, body: u.body });
            groups.push({ bId: String(j), idxs: rows.map((x) => x.idx), original: u.before });
          } else {
            ops.push({ bId: String(j), operation: "create", entity: built.entity, body: built.body });
            groups.push({ bId: String(j), idxs: rows.map((x) => x.idx) });
          }
        } catch (e) {
          await Rw.updateMany({ jobId, idx: { $in: rows.map((x) => x.idx) } }, { $set: { status: "failed", error: (e as Error).message } });
        }
      }
      if (ops.length) {
        const intent: PostBatchDoc = { _id: randomUUID(), jobId, realmId: job.realmId, ops, groups, completed: false, createdAt: new Date(), ...(job.operation === "update" ? { safeUpdateVersion: 1 } : {}) };
        await B.insertOne(intent);
        await Rw.updateMany({ jobId, idx: { $in: groups.flatMap((g) => g.idxs) } }, { $set: { status: "posting", requestId: intent._id } });
        await renewLocks(job, companyLock);
        await finishBatch(intent, job, r);
      }
      await J.updateOne({ _id: id, lockToken: job.lockToken }, { $set: { lockUntil: Date.now() + LOCK_MS, updatedAt: new Date() } });
    }
    const counts = await recount(jobId);
    const remaining = await Rw.countDocuments({ jobId, status: { $in: ["ready", "posting"] } });
    const done = remaining === 0 || cursor >= postable.length;
    const status: JobDoc["status"] = !done ? "posting" : counts.posted === 0 ? "failed" : counts.failed || counts.error ? "partial" : "completed";
    if (done) await logActivity({ user, realmId: job.realmId, companyName: job.companyName, action: status === "completed" ? "Posted import" : status === "partial" ? "Posted import (some rows not posted)" : "Import failed", detail: `${job.entityLabel}, ${counts.posted} rows posted, ${counts.failed} failed`, jobId });
    await J.updateOne({ _id: id }, { $set: { counts, status, updatedAt: new Date(), ...(done ? { finishedAt: new Date() } : {}) } });
    return { done, counts, status };
  } finally {
    try { if (companyLock) await unlockCompany(job.realmId, companyLock); }
    finally { await unlockJob(id, job.lockToken); }
  }
}

// ---------------------------------------------------------------- undo
const LIST_TYPES = new Set(["Customer", "Vendor", "Employee", "Item", "Account", "Class", "Department", "PaymentMethod", "Term"]);

export async function rollbackChunk(jobId: string, user: string, budgetMs = 40_000): Promise<PostProgress> {
  const id = new ObjectId(jobId);
  const job = await lockJob(id, user);
  const started = Date.now();
  const J = await jobs(), Rw = await jobRows();
  let companyLock: string | undefined;
  try {
    companyLock = await lockCompany(job.realmId);
    if (job.kind !== "import") throw new Error("Only imports can be undone.");
    if (await (await postBatches()).countDocuments({ jobId, completed: false })) throw new Error("Resume posting first to recover the outstanding QuickBooks response before undoing this import.");
    const posted = await Rw.find({ jobId, status: "posted", qbo: { $exists: true } }).sort({ idx: 1 }).toArray();
    // one QuickBooks record may cover several rows
    const recs = new Map<string, { type: string; id: string; syncToken?: string; idxs: number[]; original?: Record<string, any> }>();
    for (const row of posted) {
      const k = `${row.qbo!.type}|${row.qbo!.id}`;
      const cur = recs.get(k) || { type: row.qbo!.type, id: row.qbo!.id, syncToken: row.qbo!.syncToken, idxs: [], original: row.original };
      cur.idxs.push(row.idx);
      recs.set(k, cur);
    }
    const list = [...recs.values()];
    const problems: string[] = [];
    for (let i = 0; i < list.length && Date.now() - started < budgetMs; i += 30) {
      await renewLocks(job, companyLock);
      const part = list.slice(i, i + 30);
      if (job.operation === "update" && part.some((x) => !x.original || x.syncToken == null)) throw new Error("The update backup or returned version is missing. Restore this record manually; automatic deletion is blocked.");
      const run = async (items: typeof part) => batch(job.realmId, items.map((x, j) => x.original
        ? { bId: String(j), operation: "update" as const, entity: x.type, body: restoreUpdate(x.original, x.id, x.syncToken!, x.type) }
        : LIST_TYPES.has(x.type)
        ? { bId: String(j), operation: "update" as const, entity: x.type, body: { Id: x.id, SyncToken: x.syncToken || "0", sparse: true, Active: false } }
        : { bId: String(j), operation: "delete" as const, entity: x.type, body: { Id: x.id, SyncToken: x.syncToken || "0" } }));
      const res = await run(part);
      // A changed SyncToken means someone edited the record. Preserve their work.
      const bulk = part.map((x, j) => {
        const ok = res[j].ok || !x.original && job.operation !== "update" && /not found|deleted/i.test(res[j].error || "");
        if (!ok) problems.push(`${x.type} ${x.id}: ${res[j].error}`);
        return { updateMany: { filter: { jobId, idx: { $in: x.idxs } }, update: ok ? { $set: { status: "rolled_back" as const } } : { $set: { error: `Undo failed: ${res[j].error}` } } } };
      });
      await Rw.bulkWrite(bulk as any, { ordered: false });
      await J.updateOne({ _id: id }, { $set: { lockUntil: Date.now() + LOCK_MS } });
    }
    const stillThere = await Rw.find({ jobId, status: "posted" }, { projection: { error: 1 } }).toArray();
    const left = stillThere.filter((x) => !String(x.error || "").startsWith("Undo failed")).length;
    const done = left === 0;
    // Keep auto-created names active: other transactions may now use them.
    const counts = await recount(jobId);
    const stillPosted = counts.posted;
    if (done) {
      await logActivity({ user, realmId: job.realmId, companyName: job.companyName, action: "Undid import", detail: `${job.entityLabel}, ${counts.rolledBack} rows ${job.operation === "update" ? "restored in" : "removed from"} QuickBooks${stillPosted ? `, ${stillPosted} could not be undone` : ""}`, jobId });
    }
    await J.updateOne({ _id: id }, { $set: { counts, updatedAt: new Date(), ...(done ? { status: stillPosted ? "partial" : "rolled_back", finishedAt: new Date() } : {}) } });
    return { done, counts, status: done ? (stillPosted ? "partial" : "rolled_back") : "posting", message: problems.slice(0, 5).join("\n") || undefined };
  } finally {
    try { if (companyLock) await unlockCompany(job.realmId, companyLock); }
    finally { await unlockJob(id, job.lockToken); }
  }
}

