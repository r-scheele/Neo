import { allPolicies } from "@/lib/server/local-db";
import { requireHomesUser } from "@/lib/server/homes-session";
import { errorResponse } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    await requireHomesUser(request);
    return Response.json({ policies: allPolicies() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
