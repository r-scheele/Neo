import type { AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import {
  providerCertificationTargetsFromEnv, recordProviderCertification, requiredCertificationChecks,
} from "../src/shared/provider-certification";
import { whatsappNumberRouteCertificationTarget } from "../src/shared/whatsapp-routing";

/** The target the server builds for this route and provider. */
export function propertyCertificationTarget(env: RuntimeEnv, route: ChannelRoute, provider: string) {
  return whatsappNumberRouteCertificationTarget(route, { ...providerCertificationTargetsFromEnv(env,
    { whatsapp: provider, payment: "mock", logistics: "mock", payout: "mock" }).whatsapp, provider });
}

/** A synthetic passed certification, valid for 30 days from `at`. It proves nothing about a real account. */
export async function certifyPropertyRoute(db: AppDatabase, env: RuntimeEnv, route: ChannelRoute, provider: string, at: string) {
  return await recordProviderCertification(db, {
    actor: { actorType: "admin", actorId: "fixture" }, idempotencyKey: `property-${provider}-${at}`,
    target: propertyCertificationTarget(env, route, provider),
    checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed" as const, observedAt: at, evidence: { drill: name } })),
    startedAt: at, completedAt: at, expiresAt: new Date(Date.parse(at) + 30 * 86_400_000).toISOString(),
  });
}
