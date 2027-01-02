import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipBody = promisify(gzip);
const MIN_GZIP_BYTES = 512;
/** Images, video and woff2 fonts are already compressed. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|xml|wasm)\b)/;

/**
 * Pages and files that hold no session, form token or private link, so their compressed size gives
 * nothing away (BREACH). A new path belongs here only if that is true for every visitor.
 */
const PUBLIC_PATH = /^\/(?:(?:privacy|terms|data-deletion|robots\.txt|sitemap\.xml|stores\/[^/]+(?:\/products\/[^/]+)?|docs(?:\/[^/]+)?)\/?|assets\/.+)?$/;

/** Server files are one Buffer for the life of the process, so each is hashed and compressed once. */
const etags = new WeakMap<Buffer, string>();
const gzipped = new WeakMap<Buffer, Promise<Buffer | undefined>>();

type Encoded = { body: Buffer; headers: Record<string, string> };

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATH.test(pathname);
}

function acceptsGzip(header?: string): boolean {
  const codings = new Map(header?.split(",").map((coding) => {
    const [name, weight] = coding.trim().toLowerCase().split(";");
    const quality = weight === undefined ? 1 : Number(/^q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/.exec(weight.trim())?.[1]);
    return [name?.trim(), quality] as const;
  }));
  return (codings.get("gzip") ?? codings.get("*") ?? 0) > 0;
}

/** Compresses off the main thread. Without `acceptEncoding`, or when gzip does not help, the text stays as it is. */
export async function encodeText(text: string | Buffer, acceptEncoding: string | undefined): Promise<Encoded> {
  const body = Buffer.isBuffer(text) ? text : Buffer.from(text);
  let compressed: Buffer | undefined;
  if (body.length >= MIN_GZIP_BYTES && acceptsGzip(acceptEncoding)) {
    let pending = gzipped.get(body);
    if (!pending) gzipped.set(body, pending = gzipBody(body).catch(() => {
      gzipped.delete(body);
      return undefined;
    }));
    compressed = await pending;
  }
  return compressed && compressed.length < body.length
    ? { body: compressed, headers: { Vary: "Accept-Encoding", "Content-Encoding": "gzip", "Content-Length": String(compressed.length) } }
    : { body, headers: { Vary: "Accept-Encoding", "Content-Length": String(body.length) } };
}

/** A successful public page or file: gzip for text, and 304 without a body when the visitor already has it. */
export async function publicReply(
  request: { acceptEncoding?: string; ifNoneMatch?: string },
  contentType: string,
  content: string | Buffer,
  headers: Record<string, string> = {},
): Promise<Encoded & { status: 200 | 304 }> {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  let etag = etags.get(body);
  // Weak, because a proxy may compress the same page itself.
  if (!etag) etags.set(body, etag = `W/"${createHash("sha256").update(body).digest("base64url")}"`);
  const text = COMPRESSIBLE.test(contentType);
  const shared = { ...headers, ETag: etag, ...(text && { Vary: "Accept-Encoding" }) };
  const known = request.ifNoneMatch?.split(",").map((tag) => tag.trim().replace(/^W\//, ""));
  if (known?.some((tag) => tag === "*" || tag === etag.slice(2))) return { status: 304, body: Buffer.alloc(0), headers: shared };
  if (!text) return { status: 200, body, headers: { ...shared, "Content-Length": String(body.length) } };
  const encoded = await encodeText(body, request.acceptEncoding);
  return { status: 200, body: encoded.body, headers: { ...shared, ...encoded.headers } };
}
