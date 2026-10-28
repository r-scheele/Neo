import { getStay } from "@/lib/server/local-db";
import { requireHomesUser } from "@/lib/server/homes-session";
import { errorResponse, HttpError } from "@/lib/server/http";

export async function GET(request: Request, { slug }: { slug: string }) {
  try {
    await requireHomesUser(request);
    const stay = getStay(slug);
    if (!stay) throw new HttpError(404, "stay_not_found");
    return Response.json({ stay }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
