// Find records in QuickBooks (for Export and Delete). Returns one page at a time.
import { requireCompany, route } from "@/lib/http";
import { flatten, search, summary, type SearchFilter, type SearchCursor } from "@/lib/export";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = route(async (req: Request) => {
  const { company } = await requireCompany();
  const b = (await req.json()) as SearchFilter & { cursor?: SearchCursor; start?: number; mode?: "export" | "delete" };
  const { records: recs, next } = await search(company._id, b, b.cursor || { start: b.start || 1, refOffset: 0 });
  return {
    next,
    count: recs.length,
    rows: b.mode === "delete" ? [] : flatten(b.type, recs),
    items: recs.map((r) => summary(b.type, r)),
    backup: b.mode === "delete" ? recs : undefined,
  };
});
