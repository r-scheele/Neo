import { readFile } from "node:fs/promises";

import { configuredWhatsAppCertificationTarget } from "../src/shared/whatsapp-routing";
import { openDatabase, runMigrations } from "../src/shared/db";
import { isRemoteDeployedEnv, readEnv } from "../src/shared/env";
import {
  PROVIDER_CAPABILITIES,
  assertProviderCertificationEvidenceTarget,
  providerCertificationOperationsPage,
  providerCertificationTargetsFromEnv,
  recordProviderCertification,
  requiredCertificationChecks,
  revokeProviderCertification,
  type ProviderCapability,
  type ProviderCertificationCheck,
} from "../src/shared/provider-certification";

const env = readEnv();
const [command = "plan", positional] = process.argv.slice(2).filter((value) => !value.startsWith("--"));
const args = new Map(process.argv.slice(2).filter((value) => value.startsWith("--")).map((value) => {
  const index = value.indexOf("=");
  return index === -1 ? [value.slice(2), "true"] : [value.slice(2, index), value.slice(index + 1)];
}));
const actor = { actorType: "admin" as const, actorId: args.get("actor")?.trim() || "provider-certification-operator" };
const targets = providerCertificationTargetsFromEnv(env, {
  whatsapp: env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta",
  payment: env.MOCK_PAYMENT_PROVIDER ? "mock" : env.PAYMENT_PROVIDER ?? "paystack",
  logistics: env.MOCK_LOGISTICS_PROVIDER ? "mock" : env.LOGISTICS_PROVIDER ?? "kwik",
  payout: isRemoteDeployedEnv(env) ? "disabled" : "mock-hosted",
});

targets.whatsapp = configuredWhatsAppCertificationTarget(env, targets.whatsapp);

if (command === "plan") {
  console.log(JSON.stringify(PROVIDER_CAPABILITIES.map((capability) => ({
    target: targets[capability],
    enabled: !["mock", "mock-hosted", "manual", "disabled"].includes(targets[capability].provider),
    requiredChecks: requiredCertificationChecks(capability),
  })), null, 2));
} else {
  const db = openDatabase(env.DATABASE_URL);
  await runMigrations(db);
  try {
    if (command === "status") {
      console.log(JSON.stringify(await providerCertificationOperationsPage(db, positional || env.PROVIDER_CERTIFICATION_ENVIRONMENT), null, 2));
    } else if (command === "record") {
      const capability = requireCapability(positional);
      const target = targets[capability];
      const confirmedEnvironment = requiredArg(args, "confirm-environment");
      if (confirmedEnvironment !== target.environment) throw new Error(`--confirm-environment must exactly match ${target.environment}.`);
      const evidencePath = requiredArg(args, "evidence-file");
      const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as {
        live?: boolean;
        capability?: ProviderCapability;
        target?: unknown;
        startedAt?: string;
        completedAt?: string;
        checks?: ProviderCertificationCheck[];
      };
      if (evidence.live !== true) throw new Error("Certification evidence must explicitly declare live=true; deterministic CI evidence cannot enable a deployed provider.");
      assertProviderCertificationEvidenceTarget(evidence, target);
      const completedAt = requiredValue(evidence.completedAt, "evidence.completedAt");
      const expiresDays = parseExpiresDays(args.get("expires-days"));
      const expiresAt = new Date(Date.parse(completedAt) + expiresDays * 24 * 60 * 60_000).toISOString();
      const run = await recordProviderCertification(db, {
        actor,
        idempotencyKey: requiredArg(args, "idempotency-key"),
        target,
        checks: evidence.checks ?? [],
        startedAt: requiredValue(evidence.startedAt, "evidence.startedAt"),
        completedAt,
        expiresAt,
      });
      console.log(JSON.stringify(run, null, 2));
    } else if (command === "revoke") {
      const certificationRunId = requiredValue(positional, "certification run id");
      console.log(JSON.stringify(await revokeProviderCertification(db, {
        actor,
        certificationRunId,
        reason: requiredArg(args, "reason"),
      }), null, 2));
    } else {
      throw new Error(usage());
    }
  } finally {
    await db.close();
  }
}

function requireCapability(value: string | undefined): ProviderCapability {
  if (!value || !PROVIDER_CAPABILITIES.includes(value as ProviderCapability)) throw new Error(`Capability must be one of: ${PROVIDER_CAPABILITIES.join(", ")}.`);
  return value as ProviderCapability;
}

function requiredArg(argsMap: Map<string, string>, name: string): string {
  return requiredValue(argsMap.get(name), `--${name}`);
}

function requiredValue(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${label} is required.\n${usage()}`);
  return normalized;
}

function parseExpiresDays(value: string | undefined): number {
  const days = value ? Number(value) : 30;
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("--expires-days must be an integer from 1 to 90.");
  return days;
}

function usage(): string {
  return [
    "Usage:",
    "  npm run providers:certify -- plan",
    "  npm run providers:certify -- status [environment]",
    "  npm run providers:certify -- record <capability> --evidence-file=<path> --idempotency-key=<key> --confirm-environment=<environment> [--expires-days=30] [--actor=<admin-id>]",
    "  npm run providers:certify -- revoke <run-id> --reason=<reason> [--actor=<admin-id>]",
  ].join("\n");
}
