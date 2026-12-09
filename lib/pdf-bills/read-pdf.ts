// PDF.js runs in the browser, not in an external AI service. No document bytes are sent to the CDN.
import { MAX_PDF_BYTES } from "./model";
const BASE="https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/";
let loading:Promise<any>|undefined;
async function library(){
  if(!loading) {
    const url=BASE+"pdf.mjs";
    loading=import(/* webpackIgnore: true */ url).then(mod=>{
      mod.GlobalWorkerOptions.workerSrc=BASE+"pdf.worker.mjs";
      return mod;
    }).catch(e=>{loading=undefined;throw e;});
  }
  return loading;
}
export async function pdfText(file:File):Promise<string>{
  if(file.size>MAX_PDF_BYTES) throw new Error("PDF exceeds the 4 MB per-file upload limit.");
  if(!file.name.toLowerCase().endsWith(".pdf")) throw new Error("Select a PDF file.");
  const bytes=new Uint8Array(await file.arrayBuffer());
  if(new TextDecoder().decode(bytes.slice(0,5))!=="%PDF-") throw new Error("Not a valid PDF.");
  const pdfjs=await library();
  const task=pdfjs.getDocument({data:bytes,isEvalSupported:false,disableFontFace:true,useSystemFonts:false});
  try{
    const doc=await task.promise;
    if(doc.numPages>100) throw new Error("PDF has more than 100 pages. Split it into individual invoices.");
    const out:string[]=[];
    for(let page=1;page<=doc.numPages;page++){
      const p=await doc.getPage(page);
      const tc=await p.getTextContent();
      const rows:{y:number;cells:{x:number;text:string}[]}[]=[];
      for(const i of tc.items){
        if(!("str" in i)||!i.str.trim()) continue;
        const x=i.transform[4],y=i.transform[5];
        let row=rows.find(r=>Math.abs(r.y-y)<=3);
        if(!row){row={y,cells:[]};rows.push(row);}
        row.cells.push({x,text:i.str});
      }
      out.push(rows.sort((a,b)=>b.y-a.y).map(r=>r.cells.sort((a,b)=>a.x-b.x).map(c=>c.text).join(" ")).join("\n"));
      p.cleanup();
    }
    return out.join("\n");
  }finally{await task.destroy();}
}
