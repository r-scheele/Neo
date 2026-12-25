import { createHash } from "node:crypto";
import { decodeHTML } from "entities";
import { createGuardedFetch, GuardedHttpsError } from "../shared/guarded-https";

export type PublicReadPolicy = {
  allowedHosts: readonly string[];
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  maxResponseBytes: number;
  maxTextChars: number;
  maxLinks: number;
  maxFeedEntries: number;
  maxJsonLdBlocks: number;
  maxJsonLdChars: number;
};

export type PublicReadRequest = {
  url: string;
  etag?: string;
  lastModified?: string;
};

export type PublicPage = {
  canonicalUrl: string | null;
  title: string | null;
  description: string | null;
  text: string;
  links: readonly string[];
  jsonLd: readonly unknown[];
  contentHash: string;
};

export type PublicFeedEntry = {
  id: string | null;
  url: string | null;
  title: string | null;
  summary: string | null;
  publishedAt: string | null;
  updatedAt: string | null;
  contentHash: string;
};

export type PublicFeed = {
  format: "rss" | "atom" | "jsonfeed";
  title: string | null;
  siteUrl: string | null;
  entries: readonly PublicFeedEntry[];
  contentHash: string;
};

export type PublicReadFailureCode =
  | Exclude<GuardedHttpsError["code"], "idle_timeout" | "total_timeout">
  | "timeout" | "content_type" | "http_error" | "malformed" | "limit";

export type PublicReadSuccess<T> = {
  status: "ok";
  url: string;
  fetchedAt: string;
  etag?: string;
  lastModified?: string;
  contentHash: string;
  /** Response body size, for usage counters. */
  bytes: number;
  value: T;
};

export type PublicReadNotModified = {
  status: "not_modified";
  url: string;
  fetchedAt: string;
  etag?: string;
  lastModified?: string;
};

export type PublicReadDenied = { status: "denied"; url: string; httpStatus: 401 | 403 };
export type PublicReadRateLimited = { status: "rate_limited"; url: string; httpStatus: 429; retryAfterMs?: number };

export type PublicReadFailure = {
  status: "failed";
  url: string;
  code: PublicReadFailureCode;
  sendState: "not_sent" | "may_have_been_sent";
  httpStatus?: number;
};

export type PublicReadResult<T> =
  | PublicReadSuccess<T>
  | PublicReadNotModified
  | PublicReadDenied
  | PublicReadRateLimited
  | PublicReadFailure;

type Clock = () => number | string | Date;
type Dependencies = { now?: Clock };

const MAX_JSON_LD_NODES = 5_000;
const MAX_JSON_LD_DEPTH = 32;
const MAX_JSON_NODES = 100_000;
const RETRY_AFTER_CAP_MS = 86_400_000;
const MAX_URL_LENGTH = 2_048;
const MAX_ETAG_LENGTH = 512;
const MAX_LAST_MODIFIED_LENGTH = 128;
const JSON_TYPES = new Set(["application/json"]);
const PAGE_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const FEED_TYPES = new Set([
  "application/feed+json", "application/json", "application/rss+xml", "application/atom+xml",
  "application/xml", "text/xml",
]);

class PublicParseError extends Error {
  constructor(readonly code: "malformed" | "limit") {
    super(`Public read parsing failed (${code}).`);
    this.name = "PublicParseError";
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function stableValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_LD_DEPTH + 8) throw new PublicParseError("malformed");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => stableValue(item, depth + 1));
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      Object.defineProperty(result, key, {
        value: stableValue((value as Record<string, unknown>)[key], depth + 1),
        enumerable: true, configurable: true, writable: true,
      });
    }
    return result;
  }
  return null;
}

function contentHash(value: unknown): string {
  return sha256(JSON.stringify(stableValue(value)));
}

function boundedJson(value: unknown, state = { nodes: 0, limit: MAX_JSON_LD_NODES }, depth = 0): unknown {
  state.nodes += 1;
  if (state.nodes > state.limit || depth > MAX_JSON_LD_DEPTH) throw new PublicParseError("limit");
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map((item) => boundedJson(item, state, depth + 1));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(result, key, {
        value: boundedJson(item, state, depth + 1),
        enumerable: true, configurable: true, writable: true,
      });
    }
    return result;
  }
  throw new PublicParseError("malformed");
}

function truncateChars(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  let count = 0;
  let end = 0;
  for (const char of value) {
    if (count >= maximum) break;
    count += 1;
    end += char.length;
  }
  return value.slice(0, end);
}

function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function optionalText(value: string, maximum: number): string | null {
  const cleaned = cleanText(value);
  return cleaned ? truncateChars(cleaned, maximum) : null;
}

function validatePolicy(input: PublicReadPolicy): { allowedHosts: Set<string>; guarded: typeof fetch; policy: PublicReadPolicy } {
  const positive = (value: number, minimum: number, maximum: number) =>
    Number.isSafeInteger(value) && value >= minimum && value <= maximum;
  if (!input || !Array.isArray(input.allowedHosts) || input.allowedHosts.length === 0
    || input.allowedHosts.length > 100
    || !positive(input.idleTimeoutMs, 100, 30_000)
    || !positive(input.totalTimeoutMs, input.idleTimeoutMs, 120_000)
    || !positive(input.maxResponseBytes, 128, 2_000_000)
    || !positive(input.maxTextChars, 128, 200_000)
    || !positive(input.maxLinks, 1, 500)
    || !positive(input.maxFeedEntries, 1, 500)
    || !positive(input.maxJsonLdBlocks, 0, 20)
    || !positive(input.maxJsonLdChars, 0, 100_000)) {
    throw new Error("Invalid public read policy.");
  }
  const allowedHosts = new Set<string>();
  for (const host of input.allowedHosts) {
    if (typeof host !== "string" || host.length > 253 || host !== host.trim().toLowerCase()
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
      || host.includes("..") || URL.parse(`https://${host}`)?.hostname !== host) {
      throw new Error("Invalid public read policy.");
    }
    allowedHosts.add(host);
  }
  const snapshot = {
    allowedHosts: Object.freeze([...allowedHosts]),
    idleTimeoutMs: input.idleTimeoutMs,
    totalTimeoutMs: input.totalTimeoutMs,
    maxResponseBytes: input.maxResponseBytes,
    maxTextChars: input.maxTextChars,
    maxLinks: input.maxLinks,
    maxFeedEntries: input.maxFeedEntries,
    maxJsonLdBlocks: input.maxJsonLdBlocks,
    maxJsonLdChars: input.maxJsonLdChars,
  } satisfies PublicReadPolicy;
  Object.freeze(snapshot);
  return {
    allowedHosts,
    guarded: createGuardedFetch({
      allowedHosts: [...allowedHosts],
      idleTimeoutMs: snapshot.idleTimeoutMs,
      totalTimeoutMs: snapshot.totalTimeoutMs,
      maxResponseBytes: snapshot.maxResponseBytes,
    }),
    policy: snapshot,
  };
}

function normaliseRequestUrl(value: unknown, allowedHosts: Set<string>): URL | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port
    || !allowedHosts.has(url.hostname)) return undefined;
  url.hash = "";
  return url;
}

function resolveAllowedUrl(value: unknown, base: string, allowedHosts: Set<string>): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(trimmed, base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port
    || !allowedHosts.has(url.hostname)) return null;
  url.hash = "";
  return url.href;
}

function validValidator(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && /^[\x20-\x7E]+$/.test(value);
}

function headerValidator(response: Response, name: "etag" | "last-modified", maximum: number): string | undefined {
  const value = response.headers.get(name);
  return validValidator(value, maximum) ? value : undefined;
}

function mimeType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0]!.trim().toLowerCase();
}

function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const charset = /(?:^|;)\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? "")?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8", { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The response is already closing; there is nothing safer to do than continue.
  }
}

function mapGuardedError(error: unknown, url: string): PublicReadFailure {
  if (error instanceof GuardedHttpsError) {
    const code: PublicReadFailureCode = error.code === "idle_timeout" || error.code === "total_timeout"
      ? "timeout" : error.code;
    return { status: "failed", url, code, sendState: error.sendState };
  }
  return { status: "failed", url, code: "transport", sendState: "may_have_been_sent" };
}

function retryAfterMs(value: string | null, currentMs: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.min(seconds * 1000, RETRY_AFTER_CAP_MS) : RETRY_AFTER_CAP_MS;
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(Math.max(0, at - currentMs), RETRY_AFTER_CAP_MS);
}

const HTML_BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "aside", "li", "ul", "ol",
  "tr", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "figure", "figcaption", "table",
]);
const HTML_SKIP_TEXT_TAGS = new Set([
  "script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed",
  "form", "button", "select", "textarea", "title", "head",
]);
const HTML_INERT_EXTRACT_TAGS = new Set([
  "script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed",
  "form", "button", "select", "textarea",
]);
const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);
const HTML_RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);
const HTML_HEAD_CONTENT_TAGS = new Set(["base", "basefont", "bgsound", "link", "meta", "title", "noscript", "noframes", "style", "script", "template", "head"]);
const HTML_FOREIGN_TAGS = new Set(["svg", "math"]);
const MAX_HTML_ELEMENTS = 20_000;
const MAX_HTML_DEPTH = 256;
const MAX_HTML_ATTRIBUTES = 20_000;
const MAX_HTML_ATTRIBUTES_PER_ELEMENT = 64;

type ScannedHtml = {
  text: string;
  title: string | null;
  description: string | null;
  canonicalHref: string | null;
  links: string[];
  jsonLd: unknown[];
};

type HtmlScanOptions = {
  collectPage: boolean;
  maxTextChars: number;
  maxLinks: number;
  maxJsonLdBlocks: number;
  maxJsonLdChars: number;
  base: string;
  allowedHosts: Set<string>;
  xhtml?: boolean;
};

function startsWithAsciiInsensitive(html: string, at: number, needle: string): boolean {
  if (at + needle.length > html.length) return false;
  for (let i = 0; i < needle.length; i += 1) {
    const code = html.charCodeAt(at + i);
    const lower = code >= 65 && code <= 90 ? code + 32 : code;
    if (lower !== needle.charCodeAt(i)) return false;
  }
  return true;
}

function findRawHtmlEnd(html: string, tag: string, from: number): number {
  let at = html.indexOf("</", from);
  while (at >= 0) {
    let offset = 0;
    while (offset < tag.length) {
      const code = html.charCodeAt(at + 2 + offset);
      const lower = code >= 65 && code <= 90 ? code + 32 : code;
      if (lower !== tag.charCodeAt(offset)) break;
      offset += 1;
    }
    const delimiter = html.charAt(at + 2 + tag.length);
    if (offset === tag.length && (delimiter === "/" || delimiter === ">" || /\s/.test(delimiter))) return at;
    at = html.indexOf("</", at + 2);
  }
  return -1;
}

function closeOptionalHtmlElements(stack: string[], tag: string, popStackFrom: (start: number) => void, boundary: number): void {
  const closeFrom = (names: readonly string[], boundaries: readonly string[]): void => {
    let limit = boundary;
    for (let index = stack.length - 1; index > limit; index -= 1) {
      if (boundaries.includes(stack[index]!)) { limit = index; break; }
    }
    for (let index = stack.length - 1; index > limit; index -= 1) {
      if (names.includes(stack[index]!)) {
        popStackFrom(index);
        return;
      }
    }
  };
  if (HTML_BLOCK_TAGS.has(tag) || tag === "p" || tag === "table" || tag === "form") {
    const pIndex = stack.lastIndexOf("p");
    if (pIndex > boundary && (tag === "p" || tag === "table" || tag === "form" || HTML_BLOCK_TAGS.has(tag))) popStackFrom(pIndex);
  }
  if (tag === "li") closeFrom(["li"], ["ul", "ol", "menu"]);
  else if (tag === "dt" || tag === "dd") closeFrom(["dt", "dd"], ["dl"]);
  else if (tag === "option") closeFrom(["option"], ["select", "datalist", "optgroup"]);
  else if (tag === "optgroup") {
    let limit = boundary;
    for (let index = stack.length - 1; index > limit; index -= 1) {
      if (stack[index] === "select" || stack[index] === "datalist") { limit = index; break; }
    }
    for (let index = limit + 1; index < stack.length; index += 1) {
      if (stack[index] === "optgroup" || stack[index] === "option") {
        popStackFrom(index);
        return;
      }
    }
  }
  else if (tag === "td" || tag === "th") closeFrom(["td", "th"], ["tr", "table"]);
  else if (tag === "tr") closeFrom(["tr"], ["table", "thead", "tbody", "tfoot"]);
  else if (tag === "thead" || tag === "tbody" || tag === "tfoot" || tag === "colgroup") {
    let limit = boundary;
    for (let index = stack.length - 1; index > limit; index -= 1) {
      if (stack[index] === "table") { limit = index; break; }
    }
    for (let index = limit + 1; index < stack.length; index += 1) {
      if (["thead", "tbody", "tfoot", "colgroup", "tr", "td", "th"].includes(stack[index]!)) {
        popStackFrom(index);
        return;
      }
    }
  }
}

function scanHtml(html: string, options: HtmlScanOptions): ScannedHtml {
  const textParts: string[] = [];
  let textBufferParts: string[] = [];
  let textBufferLength = 0;
  let textStored = 0;
  const textCap = Math.min(1_000_000, Math.max(options.maxTextChars * 8, 16_384));
  const appendTextChunk = (chunk: string, charge = true): void => {
    if (!chunk) return;
    let value = chunk;
    const whitespaceOnly = /^\s+$/.test(value);
    if (whitespaceOnly) value = value.includes("\n") ? "\n" : " ";
    const charged = charge && !whitespaceOnly;
    if (charged) {
      if (textStored >= textCap) return;
      const remaining = textCap - textStored;
      if (value.length > remaining) value = value.slice(0, remaining);
      if (!value) return;
      textStored += value.length;
    }
    textBufferParts.push(value);
    textBufferLength += value.length;
    if (textBufferLength >= 8_192) {
      textParts.push(textBufferParts.join(""));
      textBufferParts = [];
      textBufferLength = 0;
    }
  };
  const readText = (): string => {
    if (textBufferParts.length) textParts.push(textBufferParts.join(""));
    return textParts.join("");
  };
  const links: string[] = [];
  const seenLinks = new Set<string>();
  const jsonLdRaws: string[] = [];
  const stack: string[] = [];
  const openCounts = new Map<string, number>();
  let skipTextCount = 0;
  let inertCount = 0;
  let elements = 0;
  let closingTags = 0;
  let attributes = 0;
  let title: string | null = null;
  let metaDescription: string | null = null;
  let metaOgDescription: string | null = null;
  let metaTwitterDescription: string | null = null;
  let metaOgTitle: string | null = null;
  let metaTwitterTitle: string | null = null;
  let canonicalHref: string | null = null;
  let jsonLdChars = 0;
  let i = 0;
  const length = html.length;
  const need = (message: string): never => { throw new PublicParseError(message as "malformed" | "limit"); };
  const popStackFrom = (start: number): void => {
    for (let index = start; index < stack.length; index += 1) {
      const popped = stack[index]!;
      const remaining = (openCounts.get(popped) ?? 1) - 1;
      if (remaining <= 0) openCounts.delete(popped); else openCounts.set(popped, remaining);
      if (HTML_SKIP_TEXT_TAGS.has(popped)) skipTextCount -= 1;
      if (HTML_INERT_EXTRACT_TAGS.has(popped)) inertCount -= 1;
    }
    stack.length = start;
  };
  const scopeBoundaryIndex = (): number => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      if (HTML_INERT_EXTRACT_TAGS.has(stack[index]!)) return index;
    }
    return -1;
  };

  while (i < length) {
    if (html[i] === "<") {
      const open = i;
      if (html.startsWith("<!--", i)) {
        const afterOpen = i + 4;
        if (html[afterOpen] === ">") { i = afterOpen + 1; continue; }
        if (html[afterOpen] === "-" && html[afterOpen + 1] === ">") { i = afterOpen + 2; continue; }
        let j = afterOpen;
        let closed = false;
        while (j < length) {
          if (html[j] === "-" && html[j + 1] === "-") {
            if (html[j + 2] === ">") { i = j + 3; closed = true; break; }
            if (html[j + 2] === "!" && html[j + 3] === ">") { i = j + 4; closed = true; break; }
            j += 1;
            continue;
          }
          j += 1;
        }
        if (!closed) need("malformed");
        continue;
      }
      if (startsWithAsciiInsensitive(html, i, "<!doctype")) {
        let j = i + 9;
        while (j < length && html[j] !== ">") {
          if (html[j] === "<") need("malformed");
          j += 1;
        }
        if (j >= length) need("malformed");
        i = j + 1;
        continue;
      }
      if (html.startsWith("<?", i)) {
        let j = i + 2;
        while (j < length && !(html[j] === "?" && html[j + 1] === ">")) {
          if (html[j] === "<") need("malformed");
          j += 1;
        }
        if (j >= length) need("malformed");
        i = j + 2;
        continue;
      }
      if (html.startsWith("<!", i)) need("malformed");
      const closing = html[i + 1] === "/";
      let cursor = i + (closing ? 2 : 1);
      if (!/[A-Za-z]/.test(html[cursor] ?? "")) {
        if (closing) need("malformed");
        if (skipTextCount === 0) appendTextChunk("<");
        i = open + 1;
        continue;
      }
      const tagStart = cursor;
      cursor += 1;
      while (cursor < length && /[A-Za-z0-9_.:@-]/.test(html[cursor]!)) cursor += 1;
      if (cursor - tagStart > 64) need("malformed");
      const tag = html.slice(tagStart, cursor).toLowerCase();
      if (cursor < length && !/[\s/>]/.test(html[cursor]!)) need("malformed");
      if (closing) {
        while (cursor < length && /\s/.test(html[cursor]!)) cursor += 1;
        if (html[cursor] !== ">") need("malformed");
        cursor += 1;
        closingTags += 1;
        if (closingTags > 40_000) need("limit");
        if ((openCounts.get(tag) ?? 0) > 0) {
          const match = stack.lastIndexOf(tag);
          const boundary = scopeBoundaryIndex();
          if (match >= 0 && (boundary < 0 || match >= boundary || tag === stack[boundary] || tag === "template")) {
            if (HTML_BLOCK_TAGS.has(tag) && skipTextCount === 0) appendTextChunk("\n", false);
            popStackFrom(match);
          }
        }
        i = cursor;
        continue;
      }
      const attrs = new Map<string, string>();
      let selfClosing = false;
      let elementAttributes = 0;
      for (;;) {
        while (cursor < length && /\s/.test(html[cursor]!)) cursor += 1;
        if (cursor >= length) need("malformed");
        const ch = html[cursor]!;
        if (ch === ">") { cursor += 1; break; }
        if (ch === "/") {
          if (html[cursor + 1] !== ">") need("malformed");
          selfClosing = true;
          cursor += 2;
          break;
        }
        if (/[\s"'>\/=<`]/.test(ch)) need("malformed");
        const attrStart = cursor;
        while (cursor < length && !/[\s"'>\/=<`]/.test(html[cursor]!)) cursor += 1;
        if (cursor === attrStart || cursor - attrStart > 64) need("malformed");
        const attrName = html.slice(attrStart, cursor).toLowerCase();
        while (cursor < length && /\s/.test(html[cursor]!)) cursor += 1;
        let attrValue = "";
        if (html[cursor] === "=") {
          cursor += 1;
          while (cursor < length && /\s/.test(html[cursor]!)) cursor += 1;
          const quote = html[cursor];
          if (quote === '"' || quote === "'") {
            cursor += 1;
            const valueStart = cursor;
            while (cursor < length && html[cursor] !== quote) {
              if (html[cursor] === "<") need("malformed");
              cursor += 1;
            }
            if (cursor >= length) need("malformed");
            attrValue = html.slice(valueStart, Math.min(cursor, valueStart + 4096));
            cursor += 1;
          } else {
            const valueStart = cursor;
            while (cursor < length && !/[\s>]/.test(html[cursor]!)) {
              if (/["'`<=]/.test(html[cursor]!)) need("malformed");
              cursor += 1;
            }
            if (cursor === valueStart) need("malformed");
            attrValue = html.slice(valueStart, Math.min(cursor, valueStart + 4096));
          }
        }
        if (cursor < length && !/[\s/>]/.test(html[cursor]!)) need("malformed");
        attributes += 1;
        elementAttributes += 1;
        if (attributes > MAX_HTML_ATTRIBUTES || elementAttributes > MAX_HTML_ATTRIBUTES_PER_ELEMENT) need("limit");
        if (!attrs.has(attrName)) attrs.set(attrName, decodeHTML(attrValue));
      }
      elements += 1;
      if (elements > MAX_HTML_ELEMENTS) need("limit");
      const inForeign = stack.includes("svg") || stack.includes("math");
      const honorSelfClosing = options.xhtml === true || inForeign || HTML_FOREIGN_TAGS.has(tag);
      if (!HTML_HEAD_CONTENT_TAGS.has(tag) && stack[stack.length - 1] === "head") {
        popStackFrom(stack.length - 1);
      }
      if (!options.xhtml && !inForeign) closeOptionalHtmlElements(stack, tag, popStackFrom, scopeBoundaryIndex());
      const hidden = inertCount > 0;
      const textHidden = skipTextCount > 0;
      if (options.collectPage && !hidden) {
        if (tag === "meta") {
          const name = (attrs.get("name") ?? attrs.get("property") ?? "").trim().toLowerCase();
          const content = attrs.get("content");
          if (content) {
            if (name === "description" && metaDescription === null) metaDescription = content;
            else if (name === "og:description" && metaOgDescription === null) metaOgDescription = content;
            else if (name === "twitter:description" && metaTwitterDescription === null) metaTwitterDescription = content;
            else if (name === "og:title" && metaOgTitle === null) metaOgTitle = content;
            else if (name === "twitter:title" && metaTwitterTitle === null) metaTwitterTitle = content;
          }
        } else if (tag === "link") {
          const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
          if (canonicalHref === null && rel.includes("canonical")) canonicalHref = attrs.get("href") ?? null;
        } else if (tag === "a") {
          if (links.length < options.maxLinks) {
            const resolved = resolveAllowedUrl(attrs.get("href"), options.base, options.allowedHosts);
            if (resolved && !seenLinks.has(resolved)) {
              seenLinks.add(resolved);
              links.push(resolved);
            }
          }
        }
      }
      if (HTML_BLOCK_TAGS.has(tag) && !textHidden) appendTextChunk("\n", false);
      const isVoid = HTML_VOID_TAGS.has(tag);
      const closesSelf = selfClosing && honorSelfClosing;
      if (!isVoid && !closesSelf) {
        stack.push(tag);
        openCounts.set(tag, (openCounts.get(tag) ?? 0) + 1);
        if (stack.length > MAX_HTML_DEPTH) need("limit");
        if (HTML_SKIP_TEXT_TAGS.has(tag)) skipTextCount += 1;
        if (HTML_INERT_EXTRACT_TAGS.has(tag)) inertCount += 1;
        if (HTML_RAW_TEXT_TAGS.has(tag)) {
          const end = findRawHtmlEnd(html, tag, cursor);
          if (end < 0) need("malformed");
          const rawContent = html.slice(cursor, end);
          if (options.collectPage && !hidden) {
            if (tag === "title" && title === null) {
              title = decodeHTML(rawContent);
            } else if (tag === "script" && (attrs.get("type") ?? "").trim().toLowerCase() === "application/ld+json") {
              if (jsonLdRaws.length < options.maxJsonLdBlocks && rawContent.length <= options.maxJsonLdChars
                && jsonLdChars + rawContent.length <= options.maxJsonLdChars) {
                jsonLdRaws.push(rawContent.trim());
                jsonLdChars += rawContent.length;
              }
            }
          }
          cursor = end;
        }
      }
      i = cursor;
      continue;
    }
    const next = html.indexOf("<", i);
    const segment = next < 0 ? html.slice(i) : html.slice(i, next);
    if (segment && stack[stack.length - 1] === "head" && /\S/.test(segment)) {
      popStackFrom(stack.length - 1);
    }
    if (segment && skipTextCount === 0) appendTextChunk(decodeHTML(segment));
    i = next < 0 ? length : next;
  }
  const jsonLd: unknown[] = [];
  for (const raw of jsonLdRaws) {
    if (!raw) continue;
    try {
      jsonLd.push(boundedJson(JSON.parse(raw)));
    } catch {
      // A malformed or oversized JSON-LD block is ignored; the page text remains bounded untrusted data.
    }
  }
  const titleValue = title !== null ? title : (metaOgTitle ?? metaTwitterTitle);
  return {
    text: truncateChars(cleanText(readText()), options.maxTextChars),
    title: titleValue !== null ? optionalText(titleValue, 300) : null,
    description: metaDescription ?? metaOgDescription ?? metaTwitterDescription,
    canonicalHref,
    links,
    jsonLd,
  };
}

export function htmlToText(html: string, maximum: number): string {
  return scanHtml(html, {
    collectPage: false, maxTextChars: maximum, maxLinks: 0, maxJsonLdBlocks: 0, maxJsonLdChars: 0,
    base: "https://invalid.invalid/", allowedHosts: new Set(),
  }).text;
}

function parsePage(body: string, url: string, policy: PublicReadPolicy, allowedHosts: Set<string>, xhtml = false): PublicPage {
  const scanned = scanHtml(body, {
    collectPage: true,
    maxTextChars: policy.maxTextChars,
    maxLinks: policy.maxLinks,
    maxJsonLdBlocks: policy.maxJsonLdBlocks,
    maxJsonLdChars: policy.maxJsonLdChars,
    base: url,
    allowedHosts,
    xhtml,
  });
  const description = scanned.description ? optionalText(scanned.description, 1_000) : null;
  const page = {
    canonicalUrl: resolveAllowedUrl(scanned.canonicalHref, url, allowedHosts),
    title: scanned.title,
    description,
    text: scanned.text,
    links: scanned.links,
    jsonLd: scanned.jsonLd,
  };
  return { ...page, contentHash: contentHash(page) };
}

function optionalString(value: unknown, maximum: number): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  return optionalText(String(value), maximum);
}

function normaliseDate(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  if (!raw || raw.length > 64) return null;
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  try {
    return new Date(at).toISOString();
  } catch {
    return null;
  }
}

function feedEntry(
  input: { id: unknown; url: unknown; title: unknown; summary: unknown; publishedAt: unknown; updatedAt: unknown },
  base: string, allowedHosts: Set<string>, policy: PublicReadPolicy,
): PublicFeedEntry {
  const entry = {
    id: optionalString(input.id, 500),
    url: resolveAllowedUrl(input.url, base, allowedHosts),
    title: optionalString(input.title, 300),
    summary: typeof input.summary === "string" ? truncateChars(cleanText(input.summary), Math.min(policy.maxTextChars, 4_000)) : null,
    publishedAt: normaliseDate(input.publishedAt),
    updatedAt: normaliseDate(input.updatedAt),
  };
  if (entry.summary === "") entry.summary = null;
  return { ...entry, contentHash: contentHash(entry) };
}

function parseJsonFeed(body: string, base: string, allowedHosts: Set<string>, policy: PublicReadPolicy): PublicFeed {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new PublicParseError("malformed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new PublicParseError("malformed");
  const feed = parsed as Record<string, unknown>;
  if (typeof feed.version !== "string" || !/^https:\/\/jsonfeed\.org\/version\/1(?:\.1)?$/.test(feed.version)) {
    throw new PublicParseError("malformed");
  }
  if (!Array.isArray(feed.items)) throw new PublicParseError("malformed");
  if (feed.items.length > policy.maxFeedEntries) throw new PublicParseError("limit");
  const entries = feed.items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new PublicParseError("malformed");
    const record = item as Record<string, unknown>;
    const summary = record.summary ?? record.content_text
      ?? (typeof record.content_html === "string" ? htmlToText(record.content_html, Math.min(policy.maxTextChars, 4_000)) : null);
    return feedEntry({
      id: record.id ?? record.url,
      url: record.url ?? record.external_url,
      title: record.title,
      summary,
      publishedAt: record.date_published,
      updatedAt: record.date_modified,
    }, base, allowedHosts, policy);
  });
  const value = {
    format: "jsonfeed" as const,
    title: optionalString(feed.title, 300),
    siteUrl: resolveAllowedUrl(feed.home_page_url, base, allowedHosts),
    entries,
  };
  return { ...value, contentHash: contentHash(value) };
}

type XmlNode = { name: string; attrs: Record<string, string>; children: Array<XmlNode | string> };
const MAX_XML_ELEMENTS = 10_000;
const MAX_XML_ATTRIBUTES = 10_000;
const MAX_XML_ATTRIBUTES_PER_ELEMENT = 64;

function decodeXmlEntities(value: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z_:][A-Za-z0-9_.:-]*);/g, (full, body: string) => {
    if (body.startsWith("#x")) {
      const codePoint = Number.parseInt(body.slice(2), 16);
      return codePoint > 0 && codePoint <= 0x10FFFF && !(codePoint >= 0xD800 && codePoint <= 0xDFFF)
        ? String.fromCodePoint(codePoint) : full;
    }
    if (body.startsWith("#")) {
      const codePoint = Number.parseInt(body.slice(1), 10);
      return codePoint > 0 && codePoint <= 0x10FFFF && !(codePoint >= 0xD800 && codePoint <= 0xDFFF)
        ? String.fromCodePoint(codePoint) : full;
    }
    return Object.hasOwn(named, body) ? named[body]! : full;
  });
}

function validateXmlFeed(body: string): XmlNode {
  if (!body || body.length > 2_000_000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(body)) {
    throw new PublicParseError("malformed");
  }
  const nameStart = /[A-Za-z_:]/;
  const nameChar = /[A-Za-z0-9_.:-]/;
  const checkEntities = (text: string): void => {
    let at = text.indexOf("&");
    while (at >= 0) {
      let cursor = at + 1;
      const next = text[cursor] ?? "";
      if (next === "#") {
        cursor += 1;
        if (text[cursor] === "x") {
          cursor += 1;
          const start = cursor;
          while (cursor < text.length && /[0-9a-fA-F]/.test(text[cursor]!)) cursor += 1;
          if (cursor === start) throw new PublicParseError("malformed");
        } else {
          const start = cursor;
          while (cursor < text.length && /[0-9]/.test(text[cursor]!)) cursor += 1;
          if (cursor === start) throw new PublicParseError("malformed");
        }
      } else if (/[A-Za-z_:]/.test(next)) {
        cursor += 1;
        while (cursor < text.length && /[A-Za-z0-9_.:-]/.test(text[cursor]!)) cursor += 1;
      } else {
        throw new PublicParseError("malformed");
      }
      if (text[cursor] !== ";") throw new PublicParseError("malformed");
      at = text.indexOf("&", cursor + 1);
    }
  };
  let i = body.charCodeAt(0) === 0xFEFF ? 1 : 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let elementCount = 0;
  let attributeCount = 0;
  const appendText = (text: string): void => {
    if (!stack.length) {
      if (text.trim()) throw new PublicParseError("malformed");
      return;
    }
    if (text) stack[stack.length - 1]!.children.push(text);
  };
  const skipWhitespace = () => { while (i < body.length && /\s/.test(body[i]!)) i += 1; };
  const readName = (): string | null => {
    if (i >= body.length || !nameStart.test(body[i]!)) return null;
    const start = i;
    i += 1;
    while (i < body.length && nameChar.test(body[i]!)) i += 1;
    return body.slice(start, i);
  };
  while (i < body.length) {
    if (body[i] === "<") {
      if (body.startsWith("<!--", i)) {
        const end = body.indexOf("-->", i + 4);
        if (end < 0) throw new PublicParseError("malformed");
        i = end + 3;
      } else if (body.startsWith("<?", i)) {
        const end = body.indexOf("?>", i + 2);
        if (end < 0) throw new PublicParseError("malformed");
        i = end + 2;
      } else if (body.startsWith("<![CDATA[", i)) {
        if (!stack.length) throw new PublicParseError("malformed");
        const end = body.indexOf("]]>", i + 9);
        if (end < 0) throw new PublicParseError("malformed");
        appendText(body.slice(i + 9, end));
        i = end + 3;
      } else if (body.startsWith("<!", i)) {
        throw new PublicParseError("malformed");
      } else if (body.startsWith("</", i)) {
        i += 2;
        const name = readName();
        if (!name) throw new PublicParseError("malformed");
        skipWhitespace();
        if (body[i] !== ">" || stack.pop()?.name !== name) throw new PublicParseError("malformed");
        i += 1;
      } else {
        i += 1;
        const name = readName();
        if (!name) throw new PublicParseError("malformed");
        elementCount += 1;
        if (elementCount > MAX_XML_ELEMENTS) throw new PublicParseError("limit");
        const node: XmlNode = { name, attrs: {}, children: [] };
        let nodeAttributes = 0;
        if (!stack.length) {
          if (root !== null) throw new PublicParseError("malformed");
          root = node;
        } else if (stack.length >= 128) {
          throw new PublicParseError("limit");
        }
        let selfClosing = false;
        for (;;) {
          const before = i;
          skipWhitespace();
          if (body.startsWith("/>", i)) { i += 2; selfClosing = true; break; }
          if (body[i] === ">") { i += 1; break; }
          if (i === before) throw new PublicParseError("malformed");
          const attribute = readName();
          if (!attribute) throw new PublicParseError("malformed");
          nodeAttributes += 1;
          attributeCount += 1;
          if (nodeAttributes > MAX_XML_ATTRIBUTES_PER_ELEMENT || attributeCount > MAX_XML_ATTRIBUTES) {
            throw new PublicParseError("limit");
          }
          skipWhitespace();
          if (body[i] !== "=") throw new PublicParseError("malformed");
          i += 1;
          skipWhitespace();
          const quote = body[i];
          if (quote !== '"' && quote !== "'") throw new PublicParseError("malformed");
          const end = body.indexOf(quote, i + 1);
          if (end < 0) throw new PublicParseError("malformed");
          const value = body.slice(i + 1, Math.min(end, i + 1 + 4096));
          if (value.includes("<")) throw new PublicParseError("malformed");
          checkEntities(value);
          if (!Object.hasOwn(node.attrs, attribute)) node.attrs[attribute] = decodeXmlEntities(value);
          i = end + 1;
        }
        if (stack.length) stack[stack.length - 1]!.children.push(node);
        if (!selfClosing) stack.push(node);
      }
    } else {
      const next = body.indexOf("<", i);
      const text = next === -1 ? body.slice(i) : body.slice(i, next);
      if (text.includes("]]>")) throw new PublicParseError("malformed");
      checkEntities(text);
      appendText(text);
      i = next === -1 ? body.length : next;
    }
  }
  if (stack.length || root === null) throw new PublicParseError("malformed");
  return root;
}

function xmlLocalName(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function xmlElementChildren(node: XmlNode, name: string): XmlNode[] {
  const target = xmlLocalName(name);
  return node.children.filter((child): child is XmlNode => typeof child !== "string" && xmlLocalName(child.name) === target);
}

function xmlFirst(node: XmlNode, name: string): XmlNode | undefined {
  return xmlElementChildren(node, name)[0];
}

const XML_SKIP_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);
const XML_BLOCK_TEXT_TAGS = new Set([
  "p", "div", "section", "article", "li", "ul", "ol", "tr", "td", "th",
  "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "br",
]);

function xmlNodeText(node: XmlNode | undefined, limit = 32_768, skip?: ReadonlySet<string>): string {
  if (!node) return "";
  const parts: string[] = [];
  let size = 0;
  const visit = (current: XmlNode): void => {
    if (size >= limit) return;
    if (skip?.has(current.name)) return;
    const block = XML_BLOCK_TEXT_TAGS.has(current.name);
    if (block) { parts.push("\n"); size += 1; }
    for (const child of current.children) {
      if (size >= limit) break;
      if (typeof child === "string") {
        const remaining = limit - size;
        const raw = child.length > remaining ? child.slice(0, remaining) : child;
        const decoded = decodeXmlEntities(raw);
        const clipped = decoded.length > remaining ? decoded.slice(0, remaining) : decoded;
        parts.push(clipped);
        size += clipped.length;
      } else {
        visit(child);
      }
    }
    if (block) { parts.push("\n"); size += 1; }
  };
  for (const child of node.children) {
    if (size >= limit) break;
    if (typeof child === "string") {
      const remaining = limit - size;
      const raw = child.length > remaining ? child.slice(0, remaining) : child;
      const decoded = decodeXmlEntities(raw);
      const clipped = decoded.length > remaining ? decoded.slice(0, remaining) : decoded;
      parts.push(clipped);
      size += clipped.length;
    } else visit(child);
  }
  return parts.join("");
}

function atomTextType(type: string | undefined): "text" | "html" | "xhtml" {
  const mime = (type ?? "text").split(";")[0]!.trim().toLowerCase();
  if (mime === "html" || mime === "text/html") return "html";
  if (mime === "xhtml" || mime === "application/xhtml+xml") return "xhtml";
  return "text";
}

function atomText(node: XmlNode | undefined, maximum: number): string {
  if (!node) return "";
  const kind = atomTextType(node.attrs.type);
  if (kind === "text") return cleanText(xmlNodeText(node, maximum * 4));
  if (kind === "xhtml") return cleanText(xmlNodeText(node, maximum * 4, XML_SKIP_TEXT_TAGS));
  const raw = xmlNodeText(node, maximum * 4);
  try { return htmlToText(raw, maximum); } catch { return ""; }
}

function parseXmlFeed(body: string, base: string, allowedHosts: Set<string>, policy: PublicReadPolicy): PublicFeed {
  const root = validateXmlFeed(body);
  if (xmlLocalName(root.name) === "rss") {
    if ((root.attrs.version ?? "").trim() !== "2.0") throw new PublicParseError("malformed");
    const channel = xmlFirst(root, "channel");
    if (!channel) throw new PublicParseError("malformed");
    const items = xmlElementChildren(channel, "item");
    if (items.length > policy.maxFeedEntries) throw new PublicParseError("limit");
    const entries = items.map((item) => {
      const description = xmlNodeText(xmlFirst(item, "description"));
      return feedEntry({
        id: xmlNodeText(xmlFirst(item, "guid")) || xmlNodeText(xmlFirst(item, "link")),
        url: xmlNodeText(xmlFirst(item, "link")),
        title: xmlNodeText(xmlFirst(item, "title")),
        summary: description ? htmlToText(description, Math.min(policy.maxTextChars, 4_000)) : null,
        publishedAt: xmlNodeText(xmlFirst(item, "pubDate")) || xmlNodeText(xmlFirst(item, "dc:date")),
        updatedAt: "",
      }, base, allowedHosts, policy);
    });
    const value = {
      format: "rss" as const,
      title: optionalString(xmlNodeText(xmlFirst(channel, "title")), 300),
      siteUrl: resolveAllowedUrl(xmlNodeText(xmlFirst(channel, "link")), base, allowedHosts),
      entries,
    };
    return { ...value, contentHash: contentHash(value) };
  }
  const atomNamespace = "http://www.w3.org/2005/Atom";
  const hasAtomNamespace = Object.entries(root.attrs).some(([name, value]) =>
    (name === "xmlns" || name.startsWith("xmlns:")) && value.trim() === atomNamespace);
  if (xmlLocalName(root.name) !== "feed" || !hasAtomNamespace) {
    throw new PublicParseError("malformed");
  }
  const entryElements = xmlElementChildren(root, "entry");
  if (entryElements.length > policy.maxFeedEntries) throw new PublicParseError("limit");
  const entries = entryElements.map((entry) => {
    const links = xmlElementChildren(entry, "link");
    const alternate = links.find((link) => {
      const rel = link.attrs.rel;
      return !rel || rel === "alternate";
    }) ?? links[0];
    const href = alternate ? (alternate.attrs.href ?? xmlNodeText(alternate)) : "";
    const summaryText = atomText(xmlFirst(entry, "summary"), Math.min(policy.maxTextChars, 4_000));
    const contentText = atomText(xmlFirst(entry, "content"), Math.min(policy.maxTextChars, 4_000));
    const summary = summaryText || contentText;
    return feedEntry({
      id: xmlNodeText(xmlFirst(entry, "id")) || href,
      url: href,
      title: atomText(xmlFirst(entry, "title"), 300),
      summary: summary || null,
      publishedAt: xmlNodeText(xmlFirst(entry, "published")),
      updatedAt: xmlNodeText(xmlFirst(entry, "updated")),
    }, base, allowedHosts, policy);
  });
  const feedLink = xmlElementChildren(root, "link").find((link) => {
    const rel = link.attrs.rel;
    return !rel || rel === "alternate";
  });
  const siteUrl = feedLink ? feedLink.attrs.href : undefined;
  const value = {
    format: "atom" as const,
    title: atomText(xmlFirst(root, "title"), 300) || null,
    siteUrl: resolveAllowedUrl(siteUrl, base, allowedHosts),
    entries,
  };
  return { ...value, contentHash: contentHash(value) };
}

export function createPublicReader(inputPolicy: PublicReadPolicy, deps: Dependencies = {}) {
  const validated = validatePolicy(inputPolicy);
  const { allowedHosts, guarded, policy } = validated;
  const clock: Clock = deps.now ?? (() => Date.now());
  const currentMs = () => {
    const value = clock();
    const at = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
    return Number.isFinite(at) ? at : Date.now();
  };
  const fetchedAt = () => new Date(currentMs()).toISOString();

  async function fetchResource(
    request: PublicReadRequest, accept: string, allowedTypes: Set<string>,
  ): Promise<
    | { status: "ok"; url: string; response: Response; body: string; bytes: number; etag?: string; lastModified?: string; fetchedAt: string }
    | PublicReadNotModified | PublicReadDenied | PublicReadRateLimited | PublicReadFailure
  > {
    const url = normaliseRequestUrl(request?.url, allowedHosts);
    if (!url) return { status: "failed", url: "", code: "policy", sendState: "not_sent" };
    if (request.etag !== undefined && !validValidator(request.etag, MAX_ETAG_LENGTH)) {
      return { status: "failed", url: url.href, code: "policy", sendState: "not_sent" };
    }
    if (request.lastModified !== undefined && !validValidator(request.lastModified, MAX_LAST_MODIFIED_LENGTH)) {
      return { status: "failed", url: url.href, code: "policy", sendState: "not_sent" };
    }
    const headers = new Headers({ accept });
    if (request.etag) headers.set("if-none-match", request.etag);
    if (request.lastModified) headers.set("if-modified-since", request.lastModified);
    let response: Response;
    try {
      response = await guarded(url.href, { method: "GET", headers, redirect: "error" });
    } catch (error) {
      return mapGuardedError(error, url.href);
    }
    const now = fetchedAt();
    const etag = headerValidator(response, "etag", MAX_ETAG_LENGTH);
    const lastModified = headerValidator(response, "last-modified", MAX_LAST_MODIFIED_LENGTH);
    if (response.status === 304) {
      await discard(response);
      return {
        status: "not_modified", url: url.href, fetchedAt: now,
        ...(etag ?? request.etag ? { etag: etag ?? request.etag } : {}),
        ...(lastModified ?? request.lastModified ? { lastModified: lastModified ?? request.lastModified } : {}),
      };
    }
    if (response.status === 401 || response.status === 403) {
      await discard(response);
      return { status: "denied", url: url.href, httpStatus: response.status };
    }
    if (response.status === 429) {
      const retry = retryAfterMs(response.headers.get("retry-after"), currentMs());
      await discard(response);
      return {
        status: "rate_limited", url: url.href, httpStatus: 429,
        ...(retry === undefined ? {} : { retryAfterMs: retry }),
      };
    }
    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      return { status: "failed", url: url.href, code: "redirect", sendState: "may_have_been_sent" };
    }
    if (response.status !== 200) {
      await discard(response);
      return { status: "failed", url: url.href, code: "http_error", sendState: "may_have_been_sent", httpStatus: response.status };
    }
    const mime = mimeType(response.headers.get("content-type"));
    if (!allowedTypes.has(mime)) {
      await discard(response);
      return { status: "failed", url: url.href, code: "content_type", sendState: "may_have_been_sent" };
    }
    let text: string;
    let size: number;
    try {
      const bytes = new Uint8Array(await response.arrayBuffer());
      size = bytes.byteLength;
      text = decodeBody(bytes, response.headers.get("content-type"));
    } catch (error) {
      return mapGuardedError(error, url.href);
    }
    return {
      status: "ok", url: url.href, response, body: text, bytes: size, fetchedAt: now,
      ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}),
    };
  }

  async function readPage(request: PublicReadRequest): Promise<PublicReadResult<PublicPage>> {
    const fetched = await fetchResource(request, "text/html, application/xhtml+xml;q=0.9", PAGE_TYPES);
    if (fetched.status !== "ok") return fetched;
    try {
      const page = parsePage(fetched.body, fetched.url, policy, allowedHosts,
        mimeType(fetched.response.headers.get("content-type")) === "application/xhtml+xml");
      return {
        status: "ok", url: fetched.url, fetchedAt: fetched.fetchedAt, contentHash: page.contentHash, bytes: fetched.bytes, value: page,
        ...(fetched.etag ? { etag: fetched.etag } : {}), ...(fetched.lastModified ? { lastModified: fetched.lastModified } : {}),
      };
    } catch (error) {
      return {
        status: "failed", url: fetched.url, code: error instanceof PublicParseError ? error.code : "malformed",
        sendState: "may_have_been_sent",
      };
    }
  }

  async function readFeed(request: PublicReadRequest): Promise<PublicReadResult<PublicFeed>> {
    const fetched = await fetchResource(
      request,
      "application/feed+json, application/json;q=0.9, application/rss+xml, application/atom+xml;q=0.9, application/xml;q=0.8, text/xml;q=0.7",
      FEED_TYPES,
    );
    if (fetched.status !== "ok") return fetched;
    try {
      const mime = mimeType(fetched.response.headers.get("content-type"));
      const feed = mime === "application/feed+json" || mime === "application/json"
        ? parseJsonFeed(fetched.body, fetched.url, allowedHosts, policy)
        : parseXmlFeed(fetched.body, fetched.url, allowedHosts, policy);
      return {
        status: "ok", url: fetched.url, fetchedAt: fetched.fetchedAt, contentHash: feed.contentHash, bytes: fetched.bytes, value: feed,
        ...(fetched.etag ? { etag: fetched.etag } : {}), ...(fetched.lastModified ? { lastModified: fetched.lastModified } : {}),
      };
    } catch (error) {
      return {
        status: "failed", url: fetched.url, code: error instanceof PublicParseError ? error.code : "malformed",
        sendState: "may_have_been_sent",
      };
    }
  }

  /** Bounded plain JSON from an official API. The caller validates the shape; the value is untrusted. */
  async function readJson(request: PublicReadRequest): Promise<PublicReadResult<unknown>> {
    const fetched = await fetchResource(request, "application/json", JSON_TYPES);
    if (fetched.status !== "ok") return fetched;
    try {
      const value = boundedJson(JSON.parse(fetched.body), { nodes: 0, limit: MAX_JSON_NODES });
      return {
        status: "ok", url: fetched.url, fetchedAt: fetched.fetchedAt, contentHash: contentHash(value), bytes: fetched.bytes, value,
        ...(fetched.etag ? { etag: fetched.etag } : {}), ...(fetched.lastModified ? { lastModified: fetched.lastModified } : {}),
      };
    } catch (error) {
      return {
        status: "failed", url: fetched.url, code: error instanceof PublicParseError ? error.code : "malformed",
        sendState: "may_have_been_sent",
      };
    }
  }

  return { readPage, readFeed, readJson };
}
