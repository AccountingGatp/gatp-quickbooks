"use client";
import { useEffect, useRef, useState } from "react";
import { Wand2, Info } from "lucide-react";
import { Badge, Button, Label, Panel, Toggle, cx, useToast } from "@/components/ui";
import { statementMappingIssue } from "@/lib/import/automap";
import { api } from "@/lib/client";
import { assignField, mappingForType } from "@/lib/import/mapping";
import { catalogForOperation, type CatalogEntity } from "@/lib/import/entities";
import { SETTING_LABELS } from "@/lib/terminology";
import type { ImportSettings } from "@/lib/types";
import { RefLists, accountListId, type Lists } from "./RefLists";

export type MappingState = { entity: string; mapping: Record<string, string | null>; fixed: Record<string, string>; flipSign: boolean; settings: ImportSettings };

type MappingProps = {
  cat: CatalogEntity[]; headers: string[]; samples: Record<string, unknown>[]; initial: MappingState; notice?: React.ReactNode;
  saved: { updatedBy: string; updatedAt: string } | null; lists: Lists; busy: boolean;
  onSubmit: (m: MappingState) => void; onCancel?: () => void;
};

export function JobMapping({ operation, ...props }: Omit<MappingProps, "cat"> & { operation?: string }) {
  return <Mapping {...props} cat={catalogForOperation(operation)} />;
}

function UnavailableMapping({ onCancel }: Pick<MappingProps, "onCancel">) {
  return <Panel title="Transaction type unavailable">
    <p role="alert">This transaction type is not available for the selected operation. Return to the upload screen and select a supported type. Nothing has been posted.</p>
    {onCancel && <Button variant="ghost" onClick={onCancel}>Back to Review</Button>}
  </Panel>;
}

export function Mapping(props: MappingProps) {
  const initialDef = props.cat.find(e => e.key === props.initial.entity);
  if (!initialDef) return <UnavailableMapping onCancel={props.onCancel} />;
  return <MappingEditor key={props.initial.entity} {...props} initialDef={initialDef} />;
}

function MappingEditor({ cat, headers, samples, initial, saved, lists, busy, onSubmit, onCancel, notice, initialDef }: MappingProps & { initialDef: CatalogEntity }) {
  const toast = useToast();
  const [m, setM] = useState<MappingState>(() => ({ ...initial, mapping: mappingForType(initialDef, headers, initial.mapping) }));
  const [matching, setMatching] = useState(false);
  const [matchingSaved, setMatchingSaved] = useState(saved);
  const edited = useRef(false);
  const request = useRef(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [preview, setPreview] = useState(false);
  const def = cat.find((e) => e.key === m.entity);
  const initKey = JSON.stringify(initial);
  useEffect(() => {
    if (!edited.current) {
      setM({ ...initial, mapping: mappingForType(initialDef, headers, initial.mapping) });
      setMatchingSaved(saved);
    }
  }, [initKey, saved]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { request.current++; }, []);

  const changeEntity = async (key: string) => {
    const d = cat.find((e) => e.key === key);
    if (!d) return;
    edited.current = true;
    const token = ++request.current;
    setExpanded({}); setPreview(false); setMatching(true); setMatchingSaved(null);
    setM((prev) => ({ ...prev, entity: key, mapping: mappingForType(d, headers), fixed: {}, flipSign: !!d.sign?.defaultFlip }));
    try {
      const result = await api("/api/mappings", { json: { headers, entity: key } });
      if (request.current !== token) return;
      const hit = result.mapping?.entity === key ? result.mapping : null;
      if (hit) {
        const fixed = Object.fromEntries(d.fields.filter((f) => hit.fixed?.[f.key]).map((f) => [f.key, hit.fixed[f.key]]));
        setM((prev) => ({ ...prev, mapping: mappingForType(d, headers, hit.mapping), fixed, flipSign: !!hit.flipSign }));
        setMatchingSaved(hit);
      }
    } catch { if (request.current === token) toast("info", "Saved matching could not be loaded. Columns were matched for this type by their titles."); }
    finally { if (request.current === token) setMatching(false); }
  };
  if (!def) return <UnavailableMapping onCancel={onCancel} />;
  const used = new Set(Object.values(m.mapping).filter(Boolean) as string[]);
  const sample = (h: string) => samples.map((s) => s[h]).filter((v) => v != null && String(v).trim() !== "").slice(0, 3).map(String);
  const missing = def.fields.filter((f) => f.required === true && !m.mapping[f.key] && !m.fixed[f.key]);
  const oneOf = def.fields.filter((f) => f.required === "one-of");
  const oneOfMissing = oneOf.length > 0 && !oneOf.some((f) => m.mapping[f.key] || m.fixed[f.key]);
  const amountMappingIssue = statementMappingIssue(m.entity, headers, m.mapping);
  const disabled = busy || matching;

  // a bank / card account field matched to a column of categories (e.g. a register's "Account" column)
  const wrongType = (f: CatalogEntity["fields"][number], samples: string[]) => {
    if (f.ref !== "Account" || !f.accountTypes?.length || !samples.length || !lists.Account?.length) return "";
    const low = (x: string) => x.toLowerCase().replace(/\s+/g, " ").trim();
    const strip = (x: string) => low(x).split(":").map((p) => p.replace(/^\d[\d.-]*\s+/, "")).join(":");
    const bad = samples.map((v) => lists.Account.find((a) => low(a.name) === strip(v) || low(a.name.split(":").pop()!) === strip(v).split(":").pop()))
      .filter((a): a is NonNullable<typeof a> => !!a && !!a.type && !f.accountTypes!.includes(a.type));
    return bad.length ? `This column holds ${bad[0].type} accounts like “${bad[0].name}”, not ${f.accountTypes.join(" / ")} accounts. Map it to the line account instead, then use Fixed value for ${f.label}.` : "";
  };
  const fieldRow = (f: CatalogEntity["fields"][number]) => {
    const h = m.mapping[f.key] || "";
    const values = h ? sample(h) : [];
    const fixed = m.fixed[f.key] || "";
    const warning = wrongType(f, values);
    const dlId = f.type === "ref" ? (f.ref === "Account" ? accountListId(f.accountTypes) : "dl-"+f.ref) : undefined;
    const showFixed = !!expanded[f.key] || !!fixed;
    return <tr key={f.key} className="border-b border-rule-2 align-top last:border-0">
      <th scope="row" className="px-4 py-3 text-left">
        <div className="break-words text-[13.5px] font-semibold">{f.label}{f.required === true && <span className="ml-1 text-red">*</span>}</div>
        {values.length>0 && <div className="mt-1 break-words text-[12px] font-normal text-ink-3">{values.join(" · ")}</div>}
        {f.help && <p className="mt-1 text-[12px] font-normal text-ink-3">{f.help}</p>}
        {f.required === "one-of" && <p className="mt-1 text-xs font-normal text-ink-3">Supply this or another amount field.</p>}
      </th>
      <td className="px-2 py-3 text-center" aria-label={h?"Mapped":fixed?"Fixed value":"Unmapped"}>
        <span className={cx("inline-grid size-5 place-items-center rounded-full text-xs",h||fixed?"bg-green text-white":"bg-ledger text-ink-3")}>{h||fixed?"✓":"–"}</span>
      </td>
      <td className="px-3 py-3">
        <select aria-label={"Map "+f.label} className={cx("field w-full",h?"border-green-line":"")} disabled={disabled} value={h}
          onChange={e=>{edited.current=true; const value=e.target.value; setM(prev=>({...prev,mapping:assignField(def,prev.mapping,f.key,value,headers),fixed:{...prev.fixed,[f.key]:""}}));}}>
          <option value=""> </option>
          {headers.map(col=>{const others=def.fields.filter(g=>g.key!==f.key&&m.mapping[g.key]===col).map(g=>g.label);return <option key={col} value={col}>{col}{others.length?" (also mapped to "+others.join(", ")+")":""}</option>;})}
        </select>
        {showFixed && <div className="mt-2 space-y-1">
          <label className="block text-xs text-ink-3" htmlFor={"fixed-"+f.key}>{h?"Default if source cell is blank":"Fixed value for every row"}</label>
          {f.options?.length?<select id={"fixed-"+f.key} className="field" value={fixed} disabled={disabled} onChange={e=>{edited.current=true;setM(prev=>({...prev,fixed:{...prev.fixed,[f.key]:e.target.value}}));}}><option value=""> </option>{f.options.map(o=><option key={o} value={o}>{o}</option>)}</select>:
          <input id={"fixed-"+f.key} className="field" list={dlId} disabled={disabled} value={fixed} placeholder="Optional fixed value" onChange={e=>{edited.current=true;setM(prev=>({...prev,fixed:{...prev.fixed,[f.key]:e.target.value}}));}}/>}
        </div>}
        {warning&&<p className="mt-1 text-xs text-red" role="alert">{warning}</p>}
      </td>
      <td className="px-3 py-3 text-right">
        <div className="flex flex-wrap justify-end gap-2 text-xs">
          <button type="button" disabled={disabled} className="text-ink-2 hover:underline" onClick={()=>setExpanded(prev=>({...prev,[f.key]:!prev[f.key]}))}>{showFixed&&!fixed?"Hide value":"Fixed value"}</button>
          <button type="button" disabled={disabled||(!h&&!fixed)} className="text-ink-2 hover:underline disabled:opacity-40" onClick={()=>{edited.current=true;setM(prev=>({...prev,mapping:assignField(def,prev.mapping,f.key,"",headers),fixed:{...prev.fixed,[f.key]:""}}));setExpanded(prev=>({...prev,[f.key]:false}));}}>Reset</button>
        </div>
      </td>
    </tr>;
  };
  const cash = (f: CatalogEntity["fields"][number]) => f.key.startsWith("cashBack");
  const other = (f: CatalogEntity["fields"][number]) => ["qboId","syncToken","memo","location","currency","exchangeRate"].includes(f.key)&&!f.line;
  const fieldGroups = [
    {label:"Transaction Details",fields:def.fields.filter(f=>!f.line&&!cash(f)&&!other(f))},
    {label:"Line Details",fields:def.fields.filter(f=>f.line)},
    {label:"Cash Back Details",fields:def.fields.filter(cash)},
    {label:"Other Fields",fields:def.fields.filter(other)},
  ].filter(g=>g.fields.length);
  const unused=headers.filter(h=>!used.has(h));
  const set = (k: keyof ImportSettings, v: ImportSettings[keyof ImportSettings]) => { edited.current = true; setM({ ...m, settings: { ...m.settings, [k]: v } }); };

  return (
    <>
    <Panel title="Select QuickBooks Entity">
      <label htmlFor="mapping-import-type" className="mb-2 block text-[13px] font-medium">QuickBooks Entity</label>
      <select id="mapping-import-type" className="field max-w-[360px]" disabled={busy} value={m.entity} onChange={(e) => changeEntity(e.target.value)}>
        {["Banking", "Purchases", "Sales", "Accounting", "Lists"].map((g) => <optgroup key={g} label={g}>{cat.filter((e) => e.group === g).map((e) => <option key={e.key} value={e.key}>{e.label}</option>)}</optgroup>)}
      </select>
      <p className="mt-2 text-[13px] text-ink-3">{def.description}</p>
      <p className="mt-1 text-[12px] text-ink-3">Only {def.label.toLowerCase()} fields are available below. Changing the type rebuilds the mapping for this worksheet.</p>
    </Panel>
    {m.entity === initial.entity && notice}
    <div className="mt-5 grid gap-5 xl:grid-cols-[1fr_320px]">
      <RefLists lists={lists} />
      <div className="space-y-5">
        <Panel pad={false} title={`Map Fields — ${def.label}`} actions={matching ? <Badge tone="blue">Matching {def.label.toLowerCase()}…</Badge> : matchingSaved
          ? <Badge tone="green"><Wand2 className="size-3" /> Saved {def.label.toLowerCase()} matching (by {matchingSaved.updatedBy})</Badge>
          : <Badge tone="blue"><Wand2 className="size-3" /> Matched for {def.label.toLowerCase()}</Badge>}>
          <p className="border-b border-rule-2 px-4 py-3 text-[12.5px] text-ink-3">{headers.length} uploaded columns · {used.size} mapped. Select an uploaded column for each QuickBooks field. Memo, Description and supported reference fields may share a column. Document/reference numbers can affect transaction grouping; choose them carefully. Leave optional fields blank. Use Fixed value only when the file does not supply a value or needs a default.</p>
          {fieldGroups.map(group=><section key={group.label} className="border-b border-rule last:border-0">
            <h3 className="bg-ledger px-4 py-3 text-[13px] font-semibold">{group.label}</h3>
            <div className="overflow-x-auto"><table className="w-full min-w-[560px] table-fixed" aria-label={def.label+" "+group.label}>
              <colgroup><col className="w-[35%]"/><col className="w-[8%]"/><col className="w-[38%]"/><col className="w-[19%]"/></colgroup>
              <thead><tr className="border-b border-rule text-left text-xs text-ink-3"><th className="px-4 py-2 font-medium">QuickBooks Field</th><th className="px-2 py-2"><span className="sr-only">Status</span></th><th className="px-3 py-2 font-medium">Uploaded Fields</th><th className="px-3 py-2 text-right font-medium">Action</th></tr></thead>
              <tbody>{group.fields.map(fieldRow)}</tbody>
            </table></div>
          </section>)}
          {!!unused.length&&<p className="px-4 py-3 text-xs text-ink-3">Unmapped uploaded columns (not imported): {unused.join(", ")}</p>}
        </Panel>
        {preview&&<Panel title="Preview Mapping" pad={false}>
          <p className="px-4 py-3 text-xs text-ink-3">Mapped and fixed values only. This preview does not post anything to QuickBooks.</p>
          <div className="overflow-x-auto"><table className="w-full text-left text-xs"><thead><tr className="border-b border-rule"><th className="p-3">QuickBooks field</th><th className="p-3">Uploaded field / fixed value</th><th className="p-3">Example</th></tr></thead>
          <tbody>{def.fields.filter(f=>m.mapping[f.key]||m.fixed[f.key]).map(f=><tr key={f.key} className="border-b border-rule-2"><td className="p-3">{f.label}</td><td className="p-3">{m.mapping[f.key]||"Fixed value"}{m.fixed[f.key]?" · "+m.fixed[f.key]:""}</td><td className="p-3">{(m.mapping[f.key]?sample(m.mapping[f.key]!).join(" · "):"")||m.fixed[f.key]||"—"}</td></tr>)}</tbody></table></div>
        </Panel>}
      </div>
      <aside className="space-y-5">
        {def.groupBy && <Panel title="How lines are grouped"><p className="flex gap-1.5 text-[12.5px] text-ink-3"><Info className="mt-0.5 size-3.5 shrink-0" />{m.settings.processEachLine ? "Each file row is imported as an individual transaction. Required fields must be supplied on every row." : <>Rows with the same {def.fields.find((f) => f.key === def.groupBy)?.label} become one transaction with several lines.</>}</p></Panel>}

        {def.sign && (
          <Panel title="Amount signs">
            <Label>A positive amount means</Label>
            <div className="grid grid-cols-2 gap-1 rounded-[var(--radius-sm)] border border-rule p-0.5">
              {[false, true].map((flip) => (
                <button key={String(flip)} disabled={disabled} onClick={() => { edited.current = true; setM({ ...m, flipSign: flip }); }}
                  className={cx("rounded-[4px] px-2 py-1.5 text-[12.5px] font-medium", m.flipSign === flip ? "bg-green text-white" : "text-ink-2 hover:bg-ledger")}>
                  {flip ? def.sign!.neg : def.sign!.pos}
                </button>
              ))}
            </div>
            <p className="mt-2 text-[12px] text-ink-3">Only used for the single Amount column. The labels explain the sign convention for this transaction type.</p>
          </Panel>
        )}

        <Panel title="Import Settings">
          <div className="space-y-3.5">
            <div>
              <Label>{SETTING_LABELS.dateFormat}</Label>
              <select className="field" value={m.settings.dateFormat} onChange={(e) => set("dateFormat", e.target.value as ImportSettings["dateFormat"])}>
                <option value="auto">Work it out (US month/day first)</option>
                <option value="MDY">Month / day / year (12/31/2025)</option>
                <option value="DMY">Day / month / year (31/12/2025)</option>
                <option value="YMD">Year-month-day (2025-12-31)</option>
              </select>
            </div>
            <Toggle checked={m.settings.autoCreate} onChange={(v) => set("autoCreate", v)} label={SETTING_LABELS.autoCreate} help="New vendors, customers, classes, locations and payment methods are added to QuickBooks. Accounts and products are never created by accident." />
            <Toggle checked={m.settings.duplicateCheck} onChange={(v) => set("duplicateCheck", v)} label="Look for duplicates" help="Flags rows that match a transaction already in QuickBooks (same account, date and amount, or same document number)." />
            <Toggle checked={m.settings.useFileRefNo} onChange={(v) => set("useFileRefNo", v)} label={SETTING_LABELS.useFileRefNo} />
            {(def.key === "bank-statement" || def.key === "card-statement") && <Toggle checked={m.settings.applyRules} onChange={(v) => set("applyRules", v)} label="Apply bank rules" help="Fills the account, payee and type from your rules when the file leaves them empty." />}
            {!def.isList && <Toggle checked={m.settings.processEachLine} onChange={(v) => set("processEachLine", v)} label={SETTING_LABELS.processEachLine} help="Off groups rows into complete transactions. Modify requires this to stay off." />}
            {!def.isList && <Toggle checked={m.settings.skipZero} onChange={(v) => set("skipZero", v)} label={SETTING_LABELS.skipZero} help="Ignore zero-value transactions. Nonzero journal lines are retained even when the entry balances." />}
            {["expenses", "checks"].includes(def.key) && <Toggle checked={m.settings.negativeToPositive} onChange={(v) => set("negativeToPositive", v)} label={SETTING_LABELS.negativeToPositive} help="Expenses and Checks only. Does not reverse signed Bank Statements or Credit Card Statements." />}
            <Toggle checked={m.settings.truncateText} onChange={(v) => set("truncateText", v)} label={SETTING_LABELS.truncateText} help="When off, overlong text is held for correction rather than cut." />
            <Toggle checked={m.settings.matchAccountByNumber} onChange={(v) => set("matchAccountByNumber", v)} label="Accounts can be given by number" />
          </div>
        </Panel>

        <div className="panel sticky top-[72px] p-4">
          {amountMappingIssue && <p className="mb-3 text-[13px] text-red" role="alert">{amountMappingIssue}</p>}
          {missing.length || oneOfMissing ? (
            <p className="mb-3 text-[13px] text-amber">
              Still needed: {[...missing.map((f) => f.label), ...(oneOfMissing ? [oneOf.map((f) => f.label).join(" or ")] : [])].join(", ")}. Match a column or type a value for every row.
            </p>
          ) : !amountMappingIssue && <p className="mb-3 text-[13px] text-ink-3">All required {def.label.toLowerCase()} fields are covered. Next, every row is checked against QuickBooks. Nothing is posted yet.</p>}
          <Button variant="ghost" className="mb-2 w-full" disabled={disabled} onClick={()=>setPreview(v=>!v)}>{preview?"Hide Mapping Preview":"Preview Mapping"}</Button>
          <Button variant="primary" size="lg" className="w-full" loading={busy} disabled={disabled || !!missing.length || oneOfMissing || !!amountMappingIssue} onClick={() => onSubmit(m)}>Review</Button>
          {onCancel && <Button variant="ghost" className="mt-2 w-full" onClick={onCancel}>Back to Review</Button>}
        </div>
      </aside>
    </div>
    </>
  );
}


