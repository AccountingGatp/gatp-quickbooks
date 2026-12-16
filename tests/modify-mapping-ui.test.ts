import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as XLSX from "xlsx";
import { catalog, catalogForOperation } from "../lib/import/entities";
import { UPDATE_TYPES } from "../lib/import/updates";
import { mappingForType, assignField } from "../lib/import/mapping";
import { DEFAULT_SETTINGS } from "../lib/types";
import { readWorkbook } from "../lib/parse/file";
import { JobMapping } from "../components/import/Mapping";

// The Next compiler supplies JSX automatically; tsx's preserve mode uses React for this render test.
Object.assign(globalThis, { React });
const props = (entity: string, headers: string[], mapping: Record<string, string | null>, samples: Record<string, unknown>[] = []) => ({
  headers, samples, initial: { entity, mapping, fixed: {}, flipSign: false, settings: DEFAULT_SETTINGS },
  saved: null, lists: {}, busy: false, onSubmit: () => { throw new Error("Rendering must never submit"); },
});

test("Modify upload and mapping use exactly the same server-supported transaction catalog", () => {
  assert.deepEqual(catalogForOperation("update").map(e => e.key).sort(), Object.keys(UPDATE_TYPES).sort());
  assert.deepEqual(catalogForOperation("create"), catalog());
  assert.deepEqual(catalogForOperation(), catalog());
});

for (const def of catalogForOperation("update")) {
  test("Modify Excel upload opens the real mapping UI for " + def.label, () => {
    const wb = XLSX.utils.book_new();
    const headers = def.fields.map(f => f.label);
    const values = def.fields.map(f => f.key === "qboId" ? "777" : f.type === "date" ? "2026-11-01" : f.type === "number" ? "100" : "Sample");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, values]), def.label.slice(0,31));
    const data = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const [sheet] = readWorkbook(data, "modify.xlsx");
    const mapping = mappingForType(def, sheet.headers);
    const idLabel = def.fields.find(f => f.key === "qboId")!.label;
    assert.equal(mapping.qboId, idLabel);
    const html = renderToStaticMarkup(React.createElement(JobMapping, { ...props(def.key, sheet.headers, mapping), operation: "update" }));
    assert(html.includes("Map Fields — " + def.label), html.slice(0, 200));
    assert(html.includes('aria-label="Map ' + idLabel + '"'));
    assert(html.includes(">Review</button>"));
    assert(!html.includes('value="bank-statement"'));
    for (const key of Object.keys(UPDATE_TYPES)) assert(html.includes('value="' + key + '"'), "missing option " + key);
  });
}
test("unsupported or obsolete Modify jobs show a safe error instead of throwing or submitting", () => {
  for (const key of ["bank-statement", "unknown-old-type"]) {
    const html = renderToStaticMarkup(React.createElement(JobMapping, { ...props(key, ["Memo"], {}), operation: "update" }));
    assert(html.includes("Transaction type unavailable"));
    assert(!html.includes(">Review</button>"));
  }
});
test("create mode retains bank statement and list mapping", () => {
  for (const key of ["bank-statement", "customers"]) {
    const def = catalog().find(e => e.key === key)!;
    const html = renderToStaticMarkup(React.createElement(JobMapping, { ...props(key, ["Memo"], mappingForType(def, ["Memo"])), operation: "create" }));
    assert(html.includes("Map Fields — " + def.label));
  }
});
test("reopening an expense Modify mapping keeps Memo mapped to three destinations", () => {
  const def = catalogForOperation("update").find(e => e.key === "expenses")!;
  const headers = ["Memo", "QuickBooks ID", "Amount"];
  let mapping = mappingForType(def, headers);
  for (const field of ["description", "memo", "docNumber"]) mapping = assignField(def, mapping, field, "Memo", headers);
  const html = renderToStaticMarkup(React.createElement(JobMapping, { ...props(def.key, headers, mapping, [{ Memo: "Shared reference" }]), operation: "update" }));
  assert.equal((html.match(/value="Memo" selected=""/g) || []).length, 3);
  assert(html.includes("also mapped to"));
});
