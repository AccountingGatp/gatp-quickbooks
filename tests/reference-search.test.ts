import assert from "node:assert/strict";
import { test } from "node:test";
import { search, type SearchCursor } from "../lib/export";

test("reference search includes every reference past 100 and 500, deduplicates and paginates empty chunks", async () => {
  const refs = Array.from({ length: 621 }, (_, i) => "INV-" + (i + 1));
  const data = new Set(refs.filter((_, i) => i < 100 || i >= 200));
  const seen: string[] = [];
  const fetch = async (_realm: string, q: string) => {
    const numbers = [...q.matchAll(/'([^']+)'/g)].map(m => m[1]);
    assert(numbers.length <= 100);
    assert.match(q, /maxresults 500/);
    return { Invoice: numbers.filter(n => data.has(n)).map(n => ({ Id: n })) };
  };
  let cursor: SearchCursor | null = { start: 1, refOffset: 0 };
  do {
    const page: { records: any[]; next: SearchCursor | null } = await search("mock", { type: "Invoice", refs: [...refs, "inv-1", "INV-621"] }, cursor, 500, fetch);
    seen.push(...page.records.map(r => r.Id)); cursor = page.next;
  } while (cursor);
  // The duplicate case variant may be represented by either casing.
  assert.deepEqual(new Set(seen), data);
  assert.equal(seen.length, data.size);
  assert(seen.includes("INV-621"));
  assert(seen.includes("INV-501"));
  assert(seen.includes("INV-101") === false);
});
test("reference results above 500 in a single chunk continue before moving to next reference chunk", async () => {
  const refs = Array.from({ length: 101 }, (_, i) => "R" + i);
  const fetch = async (_realm: string, q: string) => {
    const start = Number(q.match(/startposition (\d+)/)![1]);
    const size = q.includes("'R100'") ? 1 : 501;
    return { Invoice: Array.from({ length: Math.max(0, Math.min(500, size - start + 1)) }, (_, i) => ({ Id: (q.includes("'R100'") ? 1000 : 0) + start + i })) };
  };
  const a = await search("mock", { type: "Invoice", refs }, undefined, 500, fetch);
  assert.equal(a.records.length, 500); assert.deepEqual(a.next, { start: 501, refOffset: 0 });
  const b = await search("mock", { type: "Invoice", refs }, a.next!, 500, fetch);
  assert.equal(b.records.length, 1); assert.deepEqual(b.next, { start: 1, refOffset: 100 });
  const c = await search("mock", { type: "Invoice", refs }, b.next!, 500, fetch);
  assert.equal(c.records.length, 1); assert.equal(c.next, null);
});
