import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { get } from "node:https";
import { isIP } from "node:net";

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
  const url = new URL(source);
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("Flow product images must use approved HTTPS origins.");
  const hosts = new Set(allowedHosts.map((host) => host.trim().toLowerCase()).filter(Boolean));
  if (!hosts.has(url.hostname.toLowerCase())) throw new Error("Flow product image host is not approved.");
  if (isIP(url.hostname)) throw new Error("Flow product image IP literals are not allowed.");
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) throw new Error("Flow product image host resolved to a private address.");
  const selectedAddress = addresses[0]!;
  return await new Promise<Buffer>((resolve, reject) => {
    const request = get(url, {
      headers: { accept: "image/png,image/jpeg", "user-agent": "Neo-WhatsApp-Flow/1" },
      lookup: (_hostname, _options, callback) => callback(null, selectedAddress.address, selectedAddress.family),
    }, (response) => {
      if (response.statusCode !== 200 || response.headers.location) {
        response.resume();
        reject(new Error("Flow product image request failed."));
        return;
      }
      const contentType = String(response.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (!/^(?:image\/png|image\/jpeg)$/.test(contentType)) {
        response.resume();
        reject(new Error("Flow product image type is unsupported."));
        return;
      }
      const declaredLength = Number(response.headers["content-length"] ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_FLOW_IMAGE_BYTES) {
        response.resume();
        reject(new Error("Flow product image exceeds 300 KB."));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_FLOW_IMAGE_BYTES) {
          request.destroy(new Error("Flow product image exceeds 300 KB."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          const bytes = Buffer.concat(chunks);
          assertImage(bytes, contentType);
          resolve(bytes);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.setTimeout(FLOW_IMAGE_TIMEOUT_MS, () => request.destroy(new Error("Flow product image timed out.")));
    request.on("error", reject);
  });
}

function assertImage(bytes: Buffer, contentType: string): void {
  if (bytes.length === 0 || bytes.length > MAX_FLOW_IMAGE_BYTES) throw new Error("Flow product image size is invalid.");
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if ((contentType === "image/png" && !png) || (contentType === "image/jpeg" && !jpeg)) throw new Error("Flow product image content did not match its type.");
}

function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "::" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80:")) return true;
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
  const parts = ipv4.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false;
  return parts[0] === 10
    || parts[0] === 127
    || parts[0] === 0
    || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && (parts[1] ?? 0) >= 16 && (parts[1] ?? 0) <= 31)
    || (parts[0] === 192 && parts[1] === 168);
}
