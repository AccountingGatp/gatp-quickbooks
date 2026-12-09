import {requireCompany,route,HttpError} from "@/lib/http";
import {dashboard,submitPdf,resumePdf} from "@/lib/pdf-bills/server";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=60;
export const GET=route(async(req:Request)=>{
  const {company}=await requireCompany();
  return dashboard(company,new URL(req.url).searchParams.get("fresh")==="1");
});
export const POST=route(async(req:Request)=>{
  const {company,session}=await requireCompany();
  if(req.headers.get("sec-fetch-site")==="cross-site")throw new HttpError(403,"Cross-site requests are not allowed.");
  if(req.headers.get("content-type")?.startsWith("multipart/form-data")){
    const form=await req.formData();
    if(form.get("realmId")!==company._id)throw new HttpError(409,"Your active QuickBooks company changed. Reopen PDF Bills and review again.");
    const file=form.get("pdf"),draft=form.get("draft");
    if(!(file instanceof File)||typeof draft!=="string")throw new Error("Original PDF and reviewed bill details are required.");
    return submitPdf(company,session.name,file,JSON.parse(draft));
  }
  const body=await req.json();
  if(body.realmId!==company._id)throw new HttpError(409,"Your active QuickBooks company changed. Reopen PDF Bills.");
  if(body.action!=="resume")throw new Error("Unknown PDF action.");
  return resumePdf(company,String(body.id||""));
});
