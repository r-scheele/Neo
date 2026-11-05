import { emptyIntent, intentFromParsed } from "@/lib/search/intent";
import { parseQuery, placeValueSet } from "@/lib/search/parse";
import { checkMutationOrigin, readJson } from "@/lib/server/request";
import { requireHomesUser } from "@/lib/server/homes-session";
import { errorResponse, HttpError } from "@/lib/server/http";
import { localPlaces, searchLocal } from "@/lib/server/local-search";
import { searchRequestSchema } from "@/lib/server/search-request";

export async function POST(request: Request) {
  try {
    checkMutationOrigin(request);
    await requireHomesUser(request);
    const body = searchRequestSchema.safeParse(await readJson(request));
    if (!body.success) throw new HttpError(400, "bad_request");
    const places = localPlaces();
    const intent = "q" in body.data
      ? body.data.q.trim() ? intentFromParsed(parseQuery(body.data.q, places), body.data.q.trim()) : emptyIntent()
      : body.data.intent;
    const validPlaces = placeValueSet(places);
    if (intent.place && !intent.place.values.every((value) => validPlaces.has(value))) throw new HttpError(400, "bad_request");
    return Response.json({ intent, ...searchLocal(intent, body.data.sort) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
