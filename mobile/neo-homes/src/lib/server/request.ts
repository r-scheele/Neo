import { HttpError } from "./http";

export function checkMutationOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) throw new HttpError(403, "forbidden_origin");
  if (request.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "forbidden_origin");
}

export async function readJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length") || 0) > 4096) throw new HttpError(413, "body_too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "bad_request");
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    if (chunks.reduce((total, chunk) => total + chunk.length, 0) > 4096) throw new HttpError(413, "body_too_large");
  }
  const raw = new TextDecoder().decode(concat(chunks)).trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "bad_request");
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}
