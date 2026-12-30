import { createHash } from "node:crypto";

import type { ChannelRoute } from "../shared/platform/channel-routing";
import { whatsappNumberRouteReleaseTarget, type WhatsAppNumberRouteReleaseTarget } from "../shared/whatsapp-routing";

export const HOMES_DEPLOYMENT_QUALIFICATION_VERSION = "neo-homes-deployment-qualification-v2" as const;

export type HomesDeploymentQualificationTarget = {
  schemaVersion: typeof HOMES_DEPLOYMENT_QUALIFICATION_VERSION;
  applicationRelease: string;
  applicationCommit: string;
  applicationImageDigest: string;
  callbackUrl: string;
  route: WhatsAppNumberRouteReleaseTarget;
  featureFlags: {
    homes: true;
    supply: true;
    demand: true;
    matching: true;
    urgencyAccess: boolean;
    closedBeta: true;
    openBeta: boolean;
  };
  betaAccessMode: "allowlist" | "open";
  closedBetaAllowlistCount: number;
  closedBetaAllowlistSha256: string;
  candidateSha256: string;
  certified: false;
  protectedEvidence: readonly [];
};

export function homesDeploymentQualificationTarget(input: {
  homesRoute: ChannelRoute;
  commerceRoute: ChannelRoute;
  applicationRelease: string;
  applicationCommit: string;
  applicationImageDigest: string;
  callbackUrl: string;
  closedBetaPhoneNumbers: readonly string[];
  openBetaEnabled: boolean;
  urgencyAccessEnabled: boolean;
}): HomesDeploymentQualificationTarget {
  if (input.homesRoute.domain !== "homes" || input.commerceRoute.domain !== "commerce") {
    throw new Error("Homes qualification requires exact Homes and Commerce routes.");
  }
  if (!input.homesRoute.enabled || !input.commerceRoute.enabled) {
    throw new Error("Homes qualification requires enabled candidate routes.");
  }
  if (input.homesRoute.addressId === input.commerceRoute.addressId
    || input.homesRoute.operationalProfile.displayAddress === input.commerceRoute.operationalProfile.displayAddress) {
    throw new Error("Homes qualification requires a display number and Meta phone_number_id entirely separate from Commerce.");
  }
  if (input.homesRoute.environment !== input.commerceRoute.environment) {
    throw new Error("Homes and Commerce qualification routes must bind the same exact environment.");
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.applicationCommit)) {
    throw new Error("Homes qualification requires a full lowercase immutable application commit.");
  }
  const allowlist = [...new Set(input.closedBetaPhoneNumbers)].sort();
  if (allowlist.some((phone) => !/^\+(?:234[789]\d{9}|(?!234)[1-9]\d{7,14})$/.test(phone))) {
    throw new Error("Homes qualification requires canonical Homes-only beta phone numbers.");
  }
  if (input.openBetaEnabled ? allowlist.length > 0 : allowlist.length === 0) {
    throw new Error(input.openBetaEnabled
      ? "Homes open-beta qualification requires an empty allowlist."
      : "Homes allowlist qualification requires at least one beta phone number.");
  }
  const route = whatsappNumberRouteReleaseTarget(input.homesRoute, {
    applicationRelease: input.applicationRelease,
    applicationImageDigest: input.applicationImageDigest,
    callbackUrl: input.callbackUrl,
  });
  const stableCandidate = {
    applicationRelease: route.applicationRelease,
    applicationCommit: input.applicationCommit,
    applicationImageDigest: route.applicationImageDigest,
    callbackUrl: route.callbackUrl,
    route,
    urgencyAccessEnabled: input.urgencyAccessEnabled,
    betaAccessMode: input.openBetaEnabled ? "open" as const : "allowlist" as const,
    closedBetaAllowlistSha256: sha256(allowlist.join("\n")),
  };
  return Object.freeze({
    schemaVersion: HOMES_DEPLOYMENT_QUALIFICATION_VERSION,
    applicationRelease: route.applicationRelease,
    applicationCommit: input.applicationCommit,
    applicationImageDigest: route.applicationImageDigest,
    callbackUrl: route.callbackUrl,
    route,
    featureFlags: {
      homes: true as const,
      supply: true as const,
      demand: true as const,
      matching: true as const,
      urgencyAccess: input.urgencyAccessEnabled,
      closedBeta: true as const,
      openBeta: input.openBetaEnabled,
    },
    betaAccessMode: stableCandidate.betaAccessMode,
    closedBetaAllowlistCount: allowlist.length,
    closedBetaAllowlistSha256: stableCandidate.closedBetaAllowlistSha256,
    candidateSha256: sha256(JSON.stringify(stableCandidate)),
    certified: false as const,
    protectedEvidence: [] as const,
  });
}

export function homesRollbackPlan(target: HomesDeploymentQualificationTarget) {
  return Object.freeze({
    schemaVersion: "neo-homes-rollback-plan-v1" as const,
    candidateSha256: target.candidateSha256,
    steps: [
      "Set HOMES_ENABLED=false and every HOMES_*_ENABLED capability flag to false.",
      `Disable route ${target.route.routeId}; never redirect it to a Commerce route or credential.`,
      "Stop Homes domain-notification delivery and reconcile pending commands without sending them from Commerce.",
      "Preserve Homes-owned durable records for audit, privacy fulfilment, and a reviewed recovery.",
    ] as const,
    preservesCommerce: true,
    redirectsHomesToCommerce: false,
  });
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
