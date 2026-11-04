import { allStays, homeCard } from "@/lib/server/local-db";
import { requireHomesUser } from "@/lib/server/homes-session";
import { errorResponse, HttpError } from "@/lib/server/http";
import { PROPERTY_TYPES } from "@/lib/search/intent";

export async function GET(request: Request) {
  try {
    await requireHomesUser(request);
    const type = new URL(request.url).searchParams.get("type") || "all";
    if (type !== "all" && !(PROPERTY_TYPES as readonly string[]).includes(type)) throw new HttpError(400, "bad_request");
    const stays = allStays().filter((stay) => type === "all" || stay.type === type).map(homeCard);
    return Response.json({ stays }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
