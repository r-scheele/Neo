import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

import type { AppDatabase } from "./db";

export type RateLimitRule = { max: number; name: string; windowMs: number };
export type RateLimitDecision = { allowed: boolean; retryAfterSeconds: number; count: number; resetAt: string };

export async function consumeRateLimit(
  db: AppDatabase,
  bucketKey: string,
  rule: RateLimitRule,
  now = new Date(),
): Promise<RateLimitDecision> {
  const nowIso = now.toISOString();
  const resetAt = new Date(now.getTime() + rule.windowMs).toISOString();
  const row = await db.transaction(async (transaction) => transaction.queryOne<{ request_count: number; reset_at: string }>(
    `INSERT INTO rate_limit_buckets (bucket_key, window_started_at, reset_at, request_count, updated_at)
     VALUES ($1, $2, $3, 1, $2)
     ON CONFLICT (bucket_key) DO UPDATE SET
       window_started_at = CASE WHEN rate_limit_buckets.reset_at <= $2 THEN $2 ELSE rate_limit_buckets.window_started_at END,
       reset_at = CASE WHEN rate_limit_buckets.reset_at <= $2 THEN $3 ELSE rate_limit_buckets.reset_at END,
       request_count = CASE WHEN rate_limit_buckets.reset_at <= $2 THEN 1 ELSE rate_limit_buckets.request_count + 1 END,
       updated_at = $2
     RETURNING request_count, reset_at`,
    [bucketKey, nowIso, resetAt],
  ));
  if (!row) throw new Error("Rate-limit bucket update did not return a row.");
  return {
    allowed: row.request_count <= rule.max,
    retryAfterSeconds: Math.max(1, Math.ceil((Date.parse(row.reset_at) - now.getTime()) / 1000)),
    count: row.request_count,
    resetAt: row.reset_at,
  };
}

/** The operator must ensure every request traverses exactly this many trusted proxies. */
export function rateLimitClientAddress(request: IncomingMessage, trustedProxyHops = 0): string {
  const peer = request.socket.remoteAddress ?? "unknown";
  const forwarded = request.headers["x-forwarded-for"];
  if (!forwarded || !Number.isSafeInteger(trustedProxyHops) || trustedProxyHops < 1) return addressBucket(peer);

  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded).split(",").map((entry) => entry.trim());
  const suffix = chain.slice(-trustedProxyHops);
  if (suffix.length !== trustedProxyHops || suffix.some((entry) => entry.includes("%") || !isIP(entry))) return addressBucket(peer);

  return addressBucket(suffix[0]!);
}

function addressBucket(client: string): string {
  if (isIP(client) !== 6) return client;

  // The URL parser serializes mapped IPv4 addresses as two hexadecimal groups.
  const address = new URL(`http://[${client.split("%")[0]}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped) {
    return mapped.slice(1).flatMap((group) => {
      const value = Number.parseInt(group, 16);
      return [value >> 8, value & 255];
    }).join(".");
  }

  const [left, right] = address.split("::");
  const groups = left ? left.split(":") : [];
  if (right !== undefined) {
    const tail = right ? right.split(":") : [];
    groups.push(...Array<string>(8 - groups.length - tail.length).fill("0"), ...tail);
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
