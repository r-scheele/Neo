import { readFileSync } from "node:fs";

import { createGuardedFetch } from "../../../platform/neo-api/src/shared/guarded-https";

const MAX_FLOW_IMAGE_BYTES = 300_000;
const FLOW_IMAGE_TIMEOUT_MS = 2_000;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 100;
const PLACEHOLDER = readFileSync(new URL("../../../platform/neo-api/assets/brand/neo/neo-mark.png", import.meta.url)).toString("base64");
const cache = new Map<string, { expiresAt: number; value: string }>();

export async function buyerCheckoutFlowImage(source: string | undefined, allowedHosts: string[] = []): Promise<string> {
  if (!source) return PLACEHOLDER;
  const cacheKey = `${allowedHosts.map((host) => host.trim().toLowerCase()).sort().join(",")}|${source}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  try {
    const bytes = source.startsWith("data:") ? dataImage(source) : await remoteImage(source, allowedHosts);
    const value = bytes.toString("base64");
    cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, value });
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return value;
  } catch {
    return PLACEHOLDER;
  }
}

function dataImage(source: string): Buffer {
  if (source.length > Math.ceil(MAX_FLOW_IMAGE_BYTES * 4 / 3) + 64) throw new Error("Flow image data URI is too large.");
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/i.exec(source);
  if (!match?.[2]) throw new Error("Unsupported Flow image data URI.");
  const bytes = Buffer.from(match[2], "base64");
  assertImage(bytes, match[1]!.toLowerCase() === "png" ? "image/png" : "image/jpeg");
  return bytes;
}

async function remoteImage(source: string, allowedHosts: string[]): Promise<Buffer> {
  const fetchImage = createGuardedFetch({
    allowedHosts,
    maxResponseBytes: MAX_FLOW_IMAGE_BYTES,
    idleTimeoutMs: FLOW_IMAGE_TIMEOUT_MS,
    totalTimeoutMs: FLOW_IMAGE_TIMEOUT_MS,
  });
  const response = await fetchImage(source, {
    headers: { accept: "image/png,image/jpeg", "user-agent": "Neo-WhatsApp-Flow/1" },
  });
  const contentType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (response.status !== 200 || response.headers.has("location") || !/^(?:image\/png|image\/jpeg)$/.test(contentType)) {
    await response.body?.cancel();
    throw new Error("Flow product image response is unsupported.");
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  assertImage(bytes, contentType);
  return bytes;
}

function assertImage(bytes: Buffer, contentType: string): void {
  if (bytes.length === 0 || bytes.length > MAX_FLOW_IMAGE_BYTES) throw new Error("Flow product image size is invalid.");
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if ((contentType === "image/png" && !png) || (contentType === "image/jpeg" && !jpeg)) throw new Error("Flow product image content did not match its type.");
}
