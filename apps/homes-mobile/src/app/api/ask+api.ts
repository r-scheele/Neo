import { answerFor, matchTopics } from "@/lib/ask";
import { askRequestSchema } from "@/lib/server/ask-request";
import { getStay } from "@/lib/server/local-db";
import { checkMutationOrigin, readJson } from "@/lib/server/request";
import { requireHomesUser } from "@/lib/server/homes-session";
import { errorResponse, HttpError } from "@/lib/server/http";

export async function POST(request: Request) {
  try {
    checkMutationOrigin(request);
    await requireHomesUser(request);
    const body = askRequestSchema.safeParse(await readJson(request));
    if (!body.success) throw new HttpError(400, "bad_request");
    const stay = getStay(body.data.slug);
    if (!stay) throw new HttpError(404, "stay_not_found");
    const topics = matchTopics(body.data.question);
    return Response.json({ cards: answerFor(stay, topics), topics }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
