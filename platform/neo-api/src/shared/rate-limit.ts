import type { IncomingMessage } from "node:http";
import { createHmac } from "node:crypto";
import { BlockList, isIP } from "node:net";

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
       request_count = CASE WHEN rate_limit_buckets.reset_at <= $2 THEN 1 ELSE LEAST(rate_limit_buckets.request_count + 1, $4) END,
       updated_at = $2
     RETURNING request_count, reset_at`,
    [bucketKey, nowIso, resetAt, rule.max + 1],
  ));
  if (!row) throw new Error("Rate-limit bucket update did not return a row.");
  return {
    allowed: row.request_count <= rule.max,
    retryAfterSeconds: Math.max(1, Math.ceil((Date.parse(row.reset_at) - now.getTime()) / 1000)),
    count: row.request_count,
    resetAt: row.reset_at,
  };
}

export function rateLimitDigest(secret: string | Buffer, ...identity: string[]): string {
  return createHmac("sha256", secret).update(JSON.stringify(identity)).digest("hex");
}

export async function sweepExpiredRateLimits(db: AppDatabase, now: Date): Promise<void> {
  const deadline = performance.now() + 1000;
  const decisionsBefore = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  let anotherBatch = true;
  while (anotherBatch && performance.now() < deadline) {
    anotherBatch = await db.transaction(async (tx) => {
      const setBudget = () => tx.queryOne("SELECT set_config('statement_timeout', $1, true)",
        [`${Math.max(1, Math.ceil(deadline - performance.now()))}ms`]);
      await setBudget();
      const buckets = await tx.execute(`DELETE FROM rate_limit_buckets WHERE bucket_key IN (
        SELECT bucket_key FROM rate_limit_buckets WHERE reset_at <= $1
        ORDER BY reset_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      )`, [now.toISOString()]);
      await setBudget();
      const decisions = await tx.execute(`UPDATE inbox_events SET paid_ai_allowed = NULL, paid_speech_allowed = NULL WHERE id IN (
        SELECT id FROM inbox_events WHERE status = 'completed' AND completed_at <= $1
          AND (paid_ai_allowed IS NOT NULL OR paid_speech_allowed IS NOT NULL)
        ORDER BY completed_at, id LIMIT 1000 FOR UPDATE SKIP LOCKED
      )`, [decisionsBefore]);
      return Number(buckets.changes) === 1000 || Number(decisions.changes) === 1000;
    });
  }
}

export function proxyRanges(setting = "127.0.0.0/8,::1/128"): BlockList {
  const ranges = new BlockList();
  if (!setting) return ranges;
  for (const entry of setting.split(",")) {
    const [ip, prefix, ...extra] = entry.trim().split("/");
    const address = ip && normalizeAddress(ip);
    const family = address && isIP(address);
    if (!address || !family || !prefix || !/^\d{1,3}$/.test(prefix) || extra.length) throw new Error("Invalid proxy CIDR");
    const bits = Number(prefix) - (family === 4 && isIP(ip!) === 6 ? 96 : 0);
    if (bits < 1 || bits > (family === 4 ? 32 : 128)) throw new Error("Invalid proxy CIDR");
    ranges.addSubnet(address, bits, family === 4 ? "ipv4" : "ipv6");
  }
  return ranges;
}

const localProxies = proxyRanges();
const legacyProxyPeers = proxyRanges("127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1/128,fc00::/7");

function trustedAddress(address: string, ranges: BlockList): boolean {
  const family = isIP(address);
  return family !== 0 && ranges.check(address, family === 4 ? "ipv4" : "ipv6");
}

function forwardedChain(request: IncomingMessage): string[] {
  const fields = request.headersDistinct["x-forwarded-for"];
  const forwarded = request.headers["x-forwarded-for"];
  return (!fields || fields.length === 1) && typeof forwarded === "string" ? forwarded.split(",") : [];
}

export function socketAddress(request: IncomingMessage): string {
  return normalizeAddress(request.socket.remoteAddress?.split("%")[0] ?? "") ?? "unknown";
}

export function resolveClientIp(request: IncomingMessage, ranges = localProxies): string {
  const peer = socketAddress(request);
  if (!trustedAddress(peer, ranges)) return peer;
  const chain = forwardedChain(request);
  for (let i = chain.length - 1; i >= 0; i--) {
    const address = normalizeAddress(chain[i]!.trim());
    if (!address) return peer;
    if (!trustedAddress(address, ranges)) return address;
  }
  return peer;
}

/** Compatibility for existing Neo Core operators with a fixed private proxy chain. */
export function legacyProxyClientIp(request: IncomingMessage, hops: number): string {
  const peer = socketAddress(request);
  if (!trustedAddress(peer, legacyProxyPeers) || !Number.isSafeInteger(hops) || hops < 1) return peer;
  const chain = forwardedChain(request).slice(-hops).map((address) => normalizeAddress(address.trim()));
  return chain.length === hops && chain.every(Boolean) ? chain[0]! : peer;
}

function normalizeAddress(client: string): string | undefined {
  if (client.includes("%")) return undefined;
  const family = isIP(client);
  if (!family) return undefined;
  if (family === 4) return client;
  const address = new URL(`http://[${client}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped) {
    return mapped.slice(1).flatMap((group) => {
      const value = Number.parseInt(group, 16);
      return [value >> 8, value & 255];
    }).join(".");
  }

  return address;
}

export function addressBucket(client: string): string {
  if (isIP(client) !== 6) return client;
  const [left, right] = client.split("::");
  const groups = left ? left.split(":") : [];
  if (right !== undefined) {
    const tail = right ? right.split(":") : [];
    groups.push(...Array<string>(8 - groups.length - tail.length).fill("0"), ...tail);
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
