import { activeRealm } from "@/lib/http";
import PdfBills from "@/components/import/PdfBills";
export const dynamic="force-dynamic";
export default async function PdfBillsPage(){
  const realm=await activeRealm();
  return <PdfBills key={realm||"none"} expectedRealm={realm||""}/>;
}
