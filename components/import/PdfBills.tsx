"use client";
import {useEffect,useRef,useState} from "react";
import {api,money} from "@/lib/client";
import {blankLine,parseInvoiceText,vendorSuggestion,validateBillDraft,MAX_PDF_BYTES,cents,type PdfDraft,type NamedRef,type Extracted} from "@/lib/pdf-bills/model";
import {pdfText} from "@/lib/pdf-bills/read-pdf";
type History={id:string;realmId:string;name:string;companyName:string;billNumber:string;vendor:string;total:string;status:string;billId?:string;attachmentId?:string;error?:string;createdAt:string;updatedAt:string;user:string;link?:string};
type Dashboard={realmId:string;companyName:string;environment:string;blocked:string;vendors:NamedRef[];accounts:NamedRef[];apAccounts:NamedRef[];classes:NamedRef[];locations:NamedRef[];history:History[];rules:Record<string,string>};
type Entry={id:string;file:File;url:string;source:Extracted;draft:PdfDraft;error?:string;result?:History};
const button="rounded-md border border-rule px-3 py-2 text-sm font-medium hover:bg-ledger disabled:opacity-50";
const primary=button+" bg-green text-white hover:bg-green/90";
const label="flex flex-col gap-1 text-xs font-medium text-ink-2";
const input="field w-full";
const statuses:Record<string,string>={creating:"Creation not confirmed",bill_created:"Bill created — attachment pending",attachment_pending:"Attachment pending — do not repost",complete:"Posted + PDF attached",review:"Manual review required",rejected:"Rejected by QuickBooks"};
function statusLabel(h:History){return statuses[h.status]||h.status;}
function resumable(h:History){return ["creating","bill_created","attachment_pending"].includes(h.status);}
function RefSelect({value,onChange,options,disabled,optional=false}:{value:string;onChange:(s:string)=>void;options:NamedRef[];disabled?:boolean;optional?:boolean}){
  return <select className={input} value={value} disabled={disabled} onChange={e=>onChange(e.target.value)}>
    <option value="">{optional?"None":"Select…"}</option>{options.map(o=><option key={o.id} value={o.id}>{o.number?o.number+" — ":""}{o.name}{o.type?" ("+o.type+")":""}</option>)}
  </select>;
}
function createDraft(source:Extracted,d:Dashboard):PdfDraft{
  const vendorId=vendorSuggestion(source.vendorHint,d.vendors);
  const suggested=d.rules[vendorId];
  return {billNumber:source.billNumber,billDate:source.billDate,dueDate:source.dueDate,total:source.total,vendorId,apId:d.apAccounts.length===1?d.apAccounts[0].id:"",locationId:"",memo:source.billedTo?"Billed to: "+source.billedTo:"",currency:"USD",confirmed:false,saveRule:false,
    lines:source.lines.map(l=>({...l,accountId:suggested&&d.accounts.some(a=>a.id===suggested)?suggested:""}))};
}
export default function PdfBills({expectedRealm}:{expectedRealm:string}){
  const [dash,setDash]=useState<Dashboard|null>(null),[entries,setEntries]=useState<Entry[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(""),[note,setNote]=useState("");
  const mounted=useRef(true),urls=useRef<string[]>([]),picker=useRef<HTMLInputElement>(null),running=useRef(false);
  async function refresh(fresh=false){
    if(!expectedRealm)return;
    const d=await api<Dashboard>("/api/pdf-bills"+(fresh?"?fresh=1":""));
    if(d.realmId!==expectedRealm)throw new Error("Company changed. Reopen the page before reviewing or posting.");
    if(mounted.current)setDash(d);
    return d;
  }
  useEffect(()=>{
    mounted.current=true;
    refresh().catch(e=>{if(mounted.current)setError((e as Error).message);});
    return()=>{mounted.current=false;urls.current.forEach(u=>URL.revokeObjectURL(u));urls.current=[];};
    // Component is keyed by active realm, so switching companies clears all drafts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[expectedRealm]);
  function update(id:string,fn:(d:PdfDraft)=>PdfDraft){
    setEntries(xs=>xs.map(x=>x.id===id?{...x,draft:fn(x.draft),error:undefined}:x));
  }
  function edit(id:string,patch:Partial<PdfDraft>){update(id,d=>({...d,...patch,confirmed:false}));}
  function editLine(id:string,n:number,patch:Partial<PdfDraft["lines"][number]>){update(id,d=>({...d,confirmed:false,lines:d.lines.map((l,i)=>i===n?{...l,...patch}:l)}));}
  async function add(files:File[]){
    if(!dash||running.current||!files.length)return;
    running.current=true;setBusy(true);setError("");setNote("");
    try{
      const added:Entry[]=[],problems:string[]=[];
      for(const file of files.slice(0,25)){
        if(!file.name.toLowerCase().endsWith(".pdf")||!file.size||file.size>MAX_PDF_BYTES){problems.push(file.name+": choose a nonempty PDF up to 4 MB.");continue;}
        const signature=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))).map(x=>x.toString(16).padStart(2,"0")).join("");
        if(entries.some(x=>x.id===signature)||added.some(x=>x.id===signature)){problems.push(file.name+": identical PDF already in this batch.");continue;}
        let source:Extracted;
        try{source=parseInvoiceText(await pdfText(file));}
        catch(e){
          // A PDF may be image-only or encrypted. Keep a review draft but never invent numbers.
          const head=new TextDecoder().decode((await file.arrayBuffer()).slice(0,5));
          if(head!=="%PDF-"){problems.push(file.name+": invalid PDF.");continue;}
          source={...parseInvoiceText(""),warnings:["PDF text could not be read: "+(e as Error).message,"Open the original PDF and enter all fields manually."]};
        }
        if(!mounted.current)break;
        const url=URL.createObjectURL(file);urls.current.push(url);
        added.push({id:signature,file,url,source,draft:createDraft(source,dash)});
      }
      if(mounted.current){setEntries(xs=>[...xs,...added]);if(files.length>25)problems.push("Select up to 25 PDFs per batch.");if(problems.length)setError(problems.join("\n"));}
    }catch(e){if(mounted.current)setError((e as Error).message);}finally{running.current=false;if(mounted.current)setBusy(false);if(picker.current)picker.current.value="";}
  }
  function remove(id:string){
    const e=entries.find(x=>x.id===id);if(e){URL.revokeObjectURL(e.url);urls.current=urls.current.filter(u=>u!==e.url);}
    setEntries(xs=>xs.filter(x=>x.id!==id));
  }
  function ready(e:Entry):boolean{
    if(e.source.blocked||e.result)return false;
    try{validateBillDraft(e.draft);return true;}catch{return false;}
  }
  function result(id:string,h:History){
    if(!mounted.current)return;
    setEntries(xs=>xs.map(x=>x.id===id?{...x,result:h,error:undefined}:x));
    setDash(old=>old?{...old,history:[h,...old.history.filter(y=>y.id!==h.id)]}:old);
  }
  async function advance(h:History){
    return api<History>("/api/pdf-bills",{json:{realmId:expectedRealm,action:"resume",id:h.id}});
  }
  async function post(){
    if(!dash||dash.blocked||running.current)return;
    const selected=entries.filter(e=>!e.result&&!e.source.blocked&&e.draft.confirmed);
    if(!selected.length)return;
    const invalid=selected.find(e=>!ready(e));
    if(invalid){try{validateBillDraft(invalid.draft);}catch(e){setError(invalid.file.name+": "+(e as Error).message);}return;}
    const keys=new Set<string>();
    for(const e of selected){
      const key=e.draft.vendorId+"|"+e.draft.billNumber.trim().toLowerCase();
      if(keys.has(key)){setError("Two approved PDFs use the same vendor and bill number. Remove the duplicate before posting.");return;}keys.add(key);
    }
    if(!window.confirm("Create "+selected.length+" approved bill(s) in "+dash.companyName+" ("+dash.environment+") and attach the original PDFs? This does not pay any bills."))return;
    running.current=true;setBusy(true);setError("");setNote("");
    try{
      for(const e of selected){
        if(!mounted.current)break;
        try{
          const form=new FormData();form.set("realmId",expectedRealm);form.set("pdf",e.file);form.set("draft",JSON.stringify(e.draft));
          let h=await api<History>("/api/pdf-bills",{method:"POST",body:form});
          result(e.id,h);
          // Separate server requests keep bill creation and the attachment recoverable.
          if(h.status==="bill_created"&&mounted.current){h=await advance(h);result(e.id,h);}
          if(h.status!=="complete"){setError(statusLabel(h)+": "+(h.error||"Open PDF import history and review or resume this bill.")+" Remaining approved bills were not sent.");break;}
        }catch(err){
          if(mounted.current){setEntries(xs=>xs.map(x=>x.id===e.id?{...x,error:(err as Error).message}:x));setError("Posting stopped. Check PDF import history before retrying; no other bills were sent.");}break;
        }
      }
      await refresh();
    }catch(e){if(mounted.current)setError((e as Error).message);}finally{running.current=false;if(mounted.current)setBusy(false);}
  }
  async function resume(h:History){
    if(running.current||dash?.blocked)return;
    running.current=true;setBusy(true);setError("");setNote("");
    try{
      let next=await advance(h);
      if(next.status==="bill_created")next=await advance(next);
      if(mounted.current){setEntries(xs=>xs.map(x=>x.result?.id===next.id?{...x,result:next}:x));setNote(statusLabel(next));await refresh();}
    }catch(e){if(mounted.current)setError((e as Error).message);}finally{running.current=false;if(mounted.current)setBusy(false);}
  }
  if(!expectedRealm)return <section><h1 className="text-xl font-semibold">Import PDF Bills</h1><p className="mt-3">Choose a connected QuickBooks company from Current Account first.</p></section>;
  const count=entries.filter(ready).length,total=entries.filter(ready).reduce((sum,e)=>sum+(cents(e.draft.total)||0),0);
  return <div className="space-y-5">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-xl font-semibold">Import PDF Bills</h1><p className="mt-1 text-sm text-ink-3">Upload original invoices, review the coding and post bills with PDF attachments.</p></div>
      <button className={button} disabled={busy} onClick={()=>{setError("");setBusy(true);refresh(true).catch(e=>setError((e as Error).message)).finally(()=>setBusy(false));}}>Refresh QuickBooks lists</button>
    </header>
    {dash&&<div className="rounded-lg border border-rule bg-paper p-4"><b>Current company: {dash.companyName}</b> <span className="text-xs uppercase">({dash.environment})</span>
      {dash.blocked&&<p className="mt-2 text-sm text-amber-700">{dash.blocked} You can still review and test extraction here.</p>}
      <p className="mt-2 text-xs text-ink-3">USD category-based bills only. One invoice per PDF, up to 4 MB per file. Scanned or unfamiliar formats require manual entry and review. Bills are not paid by this importer.</p></div>}
    {!dash&&!error&&<p>Loading company accounts and vendors…</p>}
    {error&&<div role="alert" className="whitespace-pre-wrap rounded-lg border border-red-line bg-red-soft p-3 text-sm text-red">{error}</div>}
    {note&&<p role="status" className="text-sm">{note}</p>}
    {dash&&<>
      <label className="block cursor-pointer rounded-lg border-2 border-dashed border-rule bg-paper p-8 text-center" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();if(!busy)add(Array.from(e.dataTransfer.files));}}>
        <b>Drop bill PDFs here or browse</b><p className="mt-1 text-sm text-ink-3">Select multiple original PDF invoices (up to 25 at a time).</p>
        <input ref={picker} type="file" accept=".pdf,application/pdf" multiple disabled={busy} className="mt-3 max-w-full text-sm" onChange={e=>add(Array.from(e.target.files||[]))}/>
      </label>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rule bg-paper p-3">
        <span className="text-sm">{entries.length} PDF(s) · {count} approved and valid · {money(total/100)}</span>
        <button className={primary} disabled={busy||!count||!!dash.blocked} onClick={post}>{busy?"Processing…":"Post approved bills + PDFs"}</button>
      </div>
      {entries.map(e=>{
        const d=e.draft,disabled=busy||!!e.result||e.source.blocked;
        const lineTotal=d.lines.reduce((a,l)=>a+(cents(l.amount)||0),0);
        const change=(p:Partial<PdfDraft>)=>edit(e.id,p);
        return <section key={e.id} className="space-y-3 rounded-lg border border-rule bg-paper p-4">
          <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="break-all font-semibold">{e.file.name}</h2><p className="text-xs text-ink-3">{e.result?statusLabel(e.result):e.source.blocked?"Not a supported bill":d.confirmed?"Approved for posting":"Review required"}</p></div><div className="flex gap-2"><a className={button} href={e.url} target="_blank" rel="noreferrer">View original PDF</a><button className={button} disabled={busy} onClick={()=>remove(e.id)}>Remove</button></div></div>
          {!!e.source.warnings.length&&<p className="whitespace-pre-wrap rounded border border-amber-300 p-2 text-xs">{e.source.warnings.join("\n")}</p>}
          {e.error&&<p className="text-sm text-red">{e.error}</p>}
          {e.result?.error&&<p className="text-sm text-red">{e.result.error}</p>}
          {e.result?.link&&<a className="text-sm text-green underline" href={e.result.link} target="_blank" rel="noreferrer">Open QuickBooks bill {e.result.billId}</a>}
          {e.result?.attachmentId&&<p className="text-sm">Verified attachment ID: {e.result.attachmentId}</p>}
          <fieldset disabled={disabled} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className={label}>Vendor<RefSelect options={dash.vendors} value={d.vendorId} onChange={v=>change({vendorId:v,lines:d.lines.map(l=>({...l,accountId:dash.accounts.some(a=>a.id===dash.rules[v])?dash.rules[v]:""}))})}/></label>
            <label className={label}>Bill number<input className={input} value={d.billNumber} maxLength={21} onChange={ev=>change({billNumber:ev.target.value})}/></label>
            <label className={label}>Bill date<input className={input} type="date" value={d.billDate} onChange={ev=>change({billDate:ev.target.value})}/></label>
            <label className={label}>Due date<input className={input} type="date" value={d.dueDate} onChange={ev=>change({dueDate:ev.target.value})}/></label>
            <label className={label}>Invoice total (USD)<input className={input} inputMode="decimal" value={d.total} onChange={ev=>change({total:ev.target.value})}/></label>
            <label className={label}>A/P account<RefSelect options={dash.apAccounts} value={d.apId} onChange={v=>change({apId:v})}/></label>
            <label className={label}>Location (optional)<RefSelect options={dash.locations} value={d.locationId} optional onChange={v=>change({locationId:v})}/></label>
            <label className={label}>Memo / related entity<input className={input} value={d.memo} onChange={ev=>change({memo:ev.target.value})}/></label>
          </fieldset>
          <fieldset disabled={disabled} className="space-y-2"><h3 className="text-sm font-semibold">Category details</h3>
            {d.lines.map((l,i)=><div key={i} className="grid items-end gap-2 rounded border border-rule p-2 sm:grid-cols-2 lg:grid-cols-[2fr_2fr_1fr_1fr_auto]">
              <label className={label}>Description<input className={input} value={l.description} onChange={ev=>editLine(e.id,i,{description:ev.target.value})}/></label>
              <label className={label}>GL account<RefSelect options={dash.accounts} value={l.accountId} onChange={v=>editLine(e.id,i,{accountId:v})}/></label>
              <label className={label}>Amount<input className={input} inputMode="decimal" value={l.amount} onChange={ev=>editLine(e.id,i,{amount:ev.target.value})}/></label>
              <label className={label}>Class<RefSelect options={dash.classes} optional value={l.classId} onChange={v=>editLine(e.id,i,{classId:v})}/></label>
              <button className={button} disabled={d.lines.length===1} onClick={()=>change({lines:d.lines.filter((_,n)=>n!==i)})}>Remove</button>
            </div>)}
            <button className={button} disabled={d.lines.length>=50} onClick={()=>change({lines:[...d.lines,blankLine()]})}>+ Add category line</button>
          </fieldset>
          <p className="text-sm">Line total: <b>{money(lineTotal/100)}</b> · {cents(d.total)===lineTotal&&lineTotal>0?"Total matches":"Total does not match — correct before posting"}</p>
          {!e.result&&!e.source.blocked&&<fieldset disabled={busy} className="space-y-2">
            {d.lines.length===1&&<label className="flex gap-2 text-xs"><input type="checkbox" checked={d.saveRule} onChange={ev=>change({saveRule:ev.target.checked})}/>Remember this approved vendor GL suggestion for this company only</label>}
            <label className="flex gap-2 text-sm font-medium"><input type="checkbox" checked={d.confirmed} onChange={ev=>{
              if(ev.target.checked){try{validateBillDraft({...d,confirmed:true});}catch(err){setEntries(xs=>xs.map(x=>x.id===e.id?{...x,error:(err as Error).message}:x));return;}}
              update(e.id,old=>({...old,confirmed:ev.target.checked}));
            }}/>I checked the original PDF, correct company and related entity, vendor, dates, USD total and GL coding.</label>
          </fieldset>}
        </section>;
      })}
      <section className="rounded-lg border border-rule bg-paper p-4">
        <h2 className="font-semibold">PDF import history — {dash.companyName}</h2><p className="mt-1 text-xs text-ink-3">Only complete means the bill and PDF attachment were both verified. Resume incomplete records here; never create another bill to fix an attachment.</p>
        <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-xs"><thead><tr className="border-b border-rule">{["PDF / Bill no.","Vendor","Amount","Status","Bill / attachment","Action"].map(x=><th key={x} className="p-2">{x}</th>)}</tr></thead>
          <tbody>{dash.history.map(h=><tr key={h.id} className="border-b border-rule align-top">
            <td className="p-2 break-all">{h.name}<br/>{h.billNumber}<br/><span className="text-ink-3">{h.user} · {new Date(h.updatedAt).toLocaleString()}</span></td>
            <td className="p-2">{h.vendor}</td><td className="p-2 whitespace-nowrap">{money(Number(h.total))}</td>
            <td className="p-2"><b>{statusLabel(h)}</b>{h.error&&<p className="mt-1 text-red">{h.error}</p>}</td>
            <td className="p-2">{h.link?<a className="text-green underline" href={h.link} target="_blank" rel="noreferrer">{h.billId}</a>:h.billId||"—"}<br/>{h.attachmentId||"—"}</td>
            <td className="p-2">{resumable(h)&&<button className={button} disabled={busy||!!dash.blocked} onClick={()=>resume(h)}>Resume</button>}</td>
          </tr>)}</tbody></table>{!dash.history.length&&<p className="py-4 text-sm text-ink-3">No PDF imports yet.</p>}</div>
      </section>
    </>}
  </div>;
}
