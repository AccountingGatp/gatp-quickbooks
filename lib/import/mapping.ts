import { autoMap, hnorm, repairStatementMapping } from "./automap";
import type { CatalogEntity } from "./entities";

type Mapping = Record<string, string | null>;

// Reuse is opt-in through the field dropdowns. Never share amounts, accounts,
// dates, or entity/link identifiers. References retain their existing QBO limits.
const SHARED_TEXT_FIELDS = new Set(["memo", "description", "docNumber", "refNo", "checkNo"]);
function canShare(a: string, b: string) {
  return SHARED_TEXT_FIELDS.has(a) && SHARED_TEXT_FIELDS.has(b);
}

/** Saved mappings can contain obsolete fields. Only this type and worksheet may supply options. */
export function mappingForType(def: CatalogEntity, headers: string[], saved?: Mapping) {
  const normalised = saved && Object.fromEntries(Object.entries(saved).map(([key, h]) => {
    const matches = h ? headers.filter((header) => hnorm(header) === hnorm(h)) : [];
    return [key, h && headers.includes(h) ? h : matches.length === 1 ? matches[0] : null];
  }));
  const source = repairStatementMapping(def.key, headers, { ...autoMap(def.fields, headers), ...normalised });
  const used = new Map<string, string[]>();
  return Object.fromEntries(def.fields.map((f) => {
    const h = source[f.key];
    const valid = h && headers.includes(h) && (used.get(h) || []).every((key) => canShare(key, f.key)) ? h : null;
    if (valid) used.set(valid, [...(used.get(valid) || []), f.key]);
    return [f.key, valid];
  })) as Mapping;
}

/** A destination has one source; compatible descriptive/reference fields may share it. */
export function assignColumn(def: CatalogEntity, input: Mapping, header: string, field: string) {
  const validField = def.fields.some((f) => f.key === field);
  const out = Object.fromEntries(def.fields.map((f) => [f.key, input[f.key] === header && (!validField || !canShare(f.key, field)) ? null : input[f.key] || null])) as Mapping;
  if (validField) out[field] = header;
  return out;
}

export function repeatedSource(mapping: Mapping) {
  const seen = new Map<string, string[]>();
  for (const [key, h] of Object.entries(mapping)) if (h) {
    const prior = seen.get(h) || [];
    if (prior.some((other) => !canShare(other, key))) return h;
    seen.set(h, [...prior, key]);
  }
  return null;
}


/** Map a QuickBooks destination to a file header; blank explicitly clears it. */
export function assignField(def: CatalogEntity, input: Mapping, field: string, header: string, headers: string[]) {
  if (!def.fields.some((f) => f.key === field)) return mappingForType(def, headers, input);
  if (!header || !headers.includes(header)) return { ...input, [field]: null };
  return assignColumn(def, input, header, field);
}
