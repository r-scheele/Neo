import type { IncomingMessage } from "node:http";
import { isIP, SocketAddress } from "node:net";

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
  if (!forwarded || !Number.isSafeInteger(trustedProxyHops) || trustedProxyHops < 1) return peer;

  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded).split(",").map((entry) => entry.trim());
  const suffix = chain.slice(-trustedProxyHops);
  if (suffix.length !== trustedProxyHops || suffix.some((entry) => entry.includes("%") || !isIP(entry))) return peer;

  const client = suffix[0]!;
  return isIP(client) === 6 ? new SocketAddress({ address: client, family: "ipv6" }).address : client;
}
