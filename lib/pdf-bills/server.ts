import { createHash,randomUUID } from "node:crypto";
import { db } from "../db";
import { encrypt,decrypt } from "../crypto";
import { api,queryAll,escapeQ,uploadBillPdf,MOCK,ENV,QboError,qboLink } from "../qbo/client";
import { getList } from "../qbo/lists";
import { lockCompany,unlockCompany } from "../import/post";
import { logActivity } from "../audit";
import type { CompanyDoc } from "../types";
import { ACCOUNT_TYPES,MAX_PDF_BYTES,billBody,matchesBill,validateBillDraft,type PdfDraft,type NamedRef } from "./model";

type Status="creating"|"bill_created"|"attachment_pending"|"complete"|"review"|"rejected";
type RecordDoc={
  _id:string;realmId:string;companyName:string;environment:string;user:string;sourceHash:string;name:string;attachmentName:string;size:number;documentKey:string;
  draft:PdfDraft;vendorName:string;body:ReturnType<typeof billBody>;marker:string;billRequest:string;attachmentRequest:string;
  pdfEncrypted?:string;status:Status;billId?:string;attachmentId?:string;error?:string;createdAt:Date;updatedAt:Date;
};
type Rule={_id:string;realmId:string;vendorId:string;accountId:string;updatedAt:Date;user:string};
const imports=async()=>(await db()).collection<RecordDoc>("pdf_bill_imports");
const rules=async()=>(await db()).collection<Rule>("pdf_bill_rules");
const hash=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
const message=(e:unknown)=>e instanceof Error?e.message:String(e);
export function postingAllowed(c:CompanyDoc):string{
  if(MOCK||c.environment==="demo") return "PDF posting requires an Intuit sandbox; demo mode does not create bills or attachments.";
  if(c.status!=="connected") return "Reconnect this company before posting.";
  if(c.environment!==ENV) return "The selected company belongs to a different QuickBooks environment.";
  if(ENV==="production"&&process.env.PDF_BILLS_PRODUCTION_ENABLED!=="1") return "Production PDF posting is disabled until the sandbox acceptance test is approved.";
  return "";
}
function publicRecord(r:RecordDoc){
  return {id:r._id,realmId:r.realmId,name:r.name,companyName:r.companyName,billNumber:r.draft.billNumber,vendor:r.vendorName,total:r.draft.total,status:r.status,billId:r.billId,attachmentId:r.attachmentId,error:r.error,createdAt:r.createdAt.toISOString(),updatedAt:r.updatedAt.toISOString(),user:r.user,link:r.billId?qboLink("Bill",r.billId):""};
}
export async function dashboard(company:CompanyDoc,fresh:boolean){
  const realm=company._id;
  const [vendors,accounts,classes,locations,history,saved]=await Promise.all([
    getList(realm,"Vendor",fresh),getList(realm,"Account",fresh),getList(realm,"Class",fresh),getList(realm,"Department",fresh),
    (await imports()).find({realmId:realm},{projection:{pdfEncrypted:0,body:0}}).sort({updatedAt:-1}).limit(100).toArray(),
    (await rules()).find({realmId:realm}).limit(2000).toArray()
  ]);
  const refs=(items:typeof vendors):NamedRef[]=>items.filter(i=>i.active!==false).map(i=>({id:i.id,name:i.full||i.name,type:i.type,number:i.number})).sort((a,b)=>a.name.localeCompare(b.name));
  return {realmId:realm,companyName:company.name,environment:company.environment,blocked:postingAllowed(company),
    vendors:refs(vendors),accounts:refs(accounts.filter(a=>ACCOUNT_TYPES.includes(a.type||""))),apAccounts:refs(accounts.filter(a=>a.type==="Accounts Payable")),
    classes:refs(classes),locations:refs(locations),history:history.map(publicRecord),rules:Object.fromEntries(saved.map(r=>[r.vendorId,r.accountId]))};
}
async function assertRefs(company:CompanyDoc,d:PdfDraft){
  const realm=company._id;
  const [vendors,accounts,classes,locations,prefs]=await Promise.all([
    getList(realm,"Vendor",true),getList(realm,"Account",true),d.lines.some(l=>l.classId)?getList(realm,"Class",true):Promise.resolve([]),
    d.locationId?getList(realm,"Department",true):Promise.resolve([]),api(realm,"preferences")
  ]);
  const vendor=vendors.find(v=>v.id===d.vendorId&&v.active!==false);
  if(!vendor) throw new Error("Selected vendor is missing or inactive in this company.");
  if(!accounts.some(a=>a.id===d.apId&&a.type==="Accounts Payable"&&a.active!==false)) throw new Error("Choose an active Accounts Payable account in this company.");
  for(const [i,l] of d.lines.entries()){
    if(!accounts.some(a=>a.id===l.accountId&&a.active!==false&&ACCOUNT_TYPES.includes(a.type||""))) throw new Error("Invalid or inactive category on line "+(i+1));
    if(l.classId&&!classes.some(c=>c.id===l.classId&&c.active!==false)) throw new Error("Invalid class on line "+(i+1));
  }
  if(d.locationId&&!locations.some(l=>l.id===d.locationId&&l.active!==false)) throw new Error("Invalid or inactive location.");
  const currency=prefs.Preferences?.CurrencyPrefs;
  if(!currency) throw new Error("Could not verify QuickBooks currency settings. Posting is blocked.");
  const home=currency.HomeCurrency?.value||company.homeCurrency;
  if(home&&home!=="USD") throw new Error("Only USD companies are supported by this initial PDF importer.");
  const multi=currency.MultiCurrencyEnabled===true;
  if(multi){
    const detail=(await api(realm,"vendor/"+encodeURIComponent(d.vendorId))).Vendor;
    if(home!=="USD"||detail?.CurrencyRef?.value!=="USD") throw new Error("Only USD vendors in a USD home-currency company are supported.");
  }
  return {vendorName:vendor.name,multi};
}
async function sameNumber(realm:string,d:PdfDraft){
  const rows=await queryAll(realm,"Bill","where DocNumber = '"+escapeQ(d.billNumber)+"'",10000);
  return rows.filter(b=>String(b.VendorRef?.value)===d.vendorId);
}
async function saveStatus(r:RecordDoc,changes:Partial<RecordDoc>,clearPdf=false):Promise<RecordDoc>{
  const update={...changes,updatedAt:new Date()};
  const result=await (await imports()).findOneAndUpdate({_id:r._id,realmId:r.realmId},{$set:update,...(clearPdf?{$unset:{pdfEncrypted:""}}:{})},{returnDocument:"after"});
  if(!result) throw new Error("Import record could not be saved. Stop and open PDF history.");
  return result;
}
async function advanceCreate(r:RecordDoc,recovery:boolean):Promise<RecordDoc>{
  // An uncertain create is never replaced by a fresh request. Match our unique private-note marker or replay the exact request.
  if(recovery){
    const existing=await sameNumber(r.realmId,r.draft);
    if(existing.length){
      if(existing.length===1&&matchesBill(existing[0],r.draft,r.marker)){
        return saveStatus(r,{status:"bill_created",billId:String(existing[0].Id),error:""});
      }
      return saveStatus(r,{status:"review",error:"A bill with this vendor and number already exists, but ownership or details cannot be verified. Review it in QuickBooks; no new bill was sent."});
    }
  }
  let bill:any;
  try{
    bill=(await api(r.realmId,"bill",{body:r.body,requestId:r.billRequest})).Bill;
  }catch(e){
    // Only a definite QBO 400 business fault is eligible for correction; request-ID conflicts remain uncertain.
    if(e instanceof QboError&&e.status===400&&e.code&&String(e.code)!=="600"){
      try{if(!(await sameNumber(r.realmId,r.draft)).length)return saveStatus(r,{status:"rejected",error:"QuickBooks rejected this bill: "+message(e)+". Correct it and submit the original PDF again."});}catch{}
    }
    return saveStatus(r,{status:"creating",error:"Bill creation not confirmed. Use Resume in PDF history; do not submit a second bill. "+message(e)});
  }
  if(!matchesBill(bill,r.draft,r.marker)) return saveStatus(r,{status:"review",...(bill?.Id?{billId:String(bill.Id)}:{}),error:"QuickBooks response did not match the approved bill (vendor, dates, amount, categories or recovery marker). Verify the bill before attaching; do not repost."});
  const saved=await saveStatus(r,{status:"bill_created",billId:String(bill.Id),error:""});
  await logActivity({user:r.user,realmId:r.realmId,companyName:r.companyName,action:"PDF bill created",detail:r.draft.billNumber+" · Bill ID "+saved.billId});
  return saved;
}
function linked(a:any,r:RecordDoc){
  return !!a?.Id&&a.FileName===r.attachmentName&&Number(a.Size)===r.size&&String(a.ContentType).toLowerCase()==="application/pdf"&&Array.isArray(a.AttachableRef)&&a.AttachableRef.some((ref:any)=>String(ref.EntityRef?.type).toLowerCase()==="bill"&&String(ref.EntityRef?.value)===r.billId);
}
async function advanceAttach(r:RecordDoc):Promise<RecordDoc>{
  if(!r.billId||!r.pdfEncrypted) return saveStatus(r,{status:"review",error:"The original PDF or Bill ID is missing. Review in QuickBooks; no new bill will be created."});
  try{
    const live=(await api(r.realmId,"bill/"+encodeURIComponent(r.billId))).Bill;
    if(!matchesBill(live,r.draft,r.marker)) return saveStatus(r,{status:"review",error:"The created bill was changed or deleted. Attachment is blocked until it is reviewed."});
    const attachments=await queryAll(r.realmId,"Attachable","where AttachableRef.EntityRef.Type = 'Bill' and AttachableRef.EntityRef.value = '"+escapeQ(r.billId)+"'",10000);
    const hits=attachments.filter(a=>linked(a,r));
    const conflicts=attachments.filter(a=>a.FileName===r.attachmentName&&!linked(a,r));
    if(hits.length>1||conflicts.length) return saveStatus(r,{status:"review",error:"Attachment metadata is ambiguous. Check the bill in QuickBooks; no additional attachment was uploaded."});
    let id=hits[0]?.Id;
    if(!id){
      const bytes=Buffer.from(decrypt(r.pdfEncrypted),"base64");
      if(bytes.length!==r.size||hash(bytes)!==r.sourceHash) return saveStatus(r,{status:"review",error:"Stored PDF integrity check failed. No attachment was uploaded."});
      // Upload attempts always reuse this request ID and check QuickBooks first.
      const a=await uploadBillPdf(r.realmId,r.billId,r.attachmentName,bytes,r.attachmentRequest);
      const verified=linked(a,r)?a:(await api(r.realmId,"attachable/"+encodeURIComponent(String(a.Id)))).Attachable;
      if(!linked(verified,r)) throw new Error("QuickBooks returned an attachment but the file/link could not be verified.");
      id=verified.Id;
    }
    const saved=await saveStatus(r,{status:"complete",attachmentId:String(id),error:""},true);
    if(r.draft.saveRule&&r.draft.lines.length===1){
      try{await (await rules()).updateOne({_id:hash(r.realmId+"|"+r.draft.vendorId)},{$set:{realmId:r.realmId,vendorId:r.draft.vendorId,accountId:r.draft.lines[0].accountId,updatedAt:new Date(),user:r.user}},{upsert:true});}catch(e){console.error("PDF bill mapping could not be saved",message(e));}
    }
    await logActivity({user:r.user,realmId:r.realmId,companyName:r.companyName,action:"PDF attachment verified",detail:r.draft.billNumber+" · Bill ID "+r.billId+" · attachment "+id});
    return saved;
  }catch(e){return saveStatus(r,{status:"attachment_pending",error:"Bill "+r.billId+" already exists. Retry attachment only. "+message(e)});}
}
export async function submitPdf(company:CompanyDoc,user:string,file:File,raw:unknown){
  const blocked=postingAllowed(company);if(blocked)throw new Error(blocked);
  const d=validateBillDraft(raw);
  if(!file.name.toLowerCase().endsWith(".pdf")||!file.size||file.size>MAX_PDF_BYTES) throw new Error("Upload one PDF of up to 4 MB.");
  const bytes=Buffer.from(await file.arrayBuffer());
  if(bytes.subarray(0,5).toString("ascii")!=="%PDF-") throw new Error("The uploaded file is not a PDF.");
  const sourceHash=hash(bytes),realmId=company._id,id=hash(realmId+"|"+sourceHash);
  const documentKey=hash(realmId+"|"+d.vendorId+"|"+d.billNumber.toLowerCase().trim());
  const lock=await lockCompany(realmId);
  try{
    const col=await imports();
    const previous=await col.findOne({_id:id,realmId});
    if(previous&&previous.status!=="rejected") return publicRecord(previous);
    const other=await col.findOne({realmId,documentKey,_id:{$ne:id},status:{$ne:"rejected"}},{projection:{pdfEncrypted:0}});
    if(other) throw new Error("A PDF import for this vendor and bill number is already in history. Resume or review it; do not create another.");
    const {vendorName,multi}=await assertRefs(company,d);
    if((await sameNumber(realmId,d)).length) throw new Error("Duplicate blocked: this vendor and bill number already exist in QuickBooks. No bill or attachment was created.");
    const marker="[GATP PDF "+id.slice(0,24)+"]";
    const name=file.name.slice(0,200);
    const safe=name.replace(/[^A-Za-z0-9._-]/g,"_").replace(/\.pdf$/i,"").slice(0,110)||"invoice";
    const record:RecordDoc={_id:id,realmId,companyName:company.name,environment:company.environment,user,sourceHash,name,attachmentName:"GATP-"+sourceHash.slice(0,16)+"-"+safe+".pdf",size:bytes.length,documentKey,draft:d,vendorName,body:billBody(d,marker,multi),marker,billRequest:randomUUID(),attachmentRequest:randomUUID(),pdfEncrypted:encrypt(bytes.toString("base64")),status:"creating",createdAt:previous?.createdAt||new Date(),updatedAt:new Date()};
    // Store the immutable approved payload AND encrypted original before any QBO write.
    if(previous) await col.replaceOne({_id:id,realmId,status:"rejected"},record);
    else await col.insertOne(record);
    return publicRecord(await advanceCreate(record,false));
  }finally{await unlockCompany(realmId,lock);}
}
export async function resumePdf(company:CompanyDoc,id:string){
  const blocked=postingAllowed(company);if(blocked)throw new Error(blocked);
  if(!/^[a-f0-9]{64}$/.test(id))throw new Error("Invalid PDF import ID.");
  const lock=await lockCompany(company._id);
  try{
    const r=await (await imports()).findOne({_id:id,realmId:company._id,environment:company.environment});
    if(!r)throw new Error("PDF import does not belong to the selected company.");
    if(r.status==="creating")return publicRecord(await advanceCreate(r,true));
    if(r.status==="bill_created"||r.status==="attachment_pending")return publicRecord(await advanceAttach(r));
    return publicRecord(r);
  }finally{await unlockCompany(company._id,lock);}
}
