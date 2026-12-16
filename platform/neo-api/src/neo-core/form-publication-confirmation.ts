import { createHash } from "node:crypto";

import { defineDomainConfirmationRegistration, DOMAIN_CONFIRMATION_REGISTRATION_VERSION } from "../shared/platform/domain-confirmation";

type PublicationFacts = { digest: string; latestVersionId: string | null };

export const formPublicationRegistration = defineDomainConfirmationRegistration<"neo-form", "publish", PublicationFacts>({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  domain: "neo-form",
  actionContractVersion: "neo-form-publication-v1",
  codecs: {
    publish: {
      payloadSchemaVersion: "neo-form-publication-payload-v1",
      validate(facts) {
        if (!/^[a-f0-9]{64}$/.test(facts.digest)
          || (facts.latestVersionId !== null && (typeof facts.latestVersionId !== "string" || !facts.latestVersionId))) {
          throw new Error("Form publication facts are invalid.");
        }
      },
    },
  },
});

export function formPublicationSession(userId: string, sessionId: string, definitionId: string): string {
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("An authenticated editing session is required.");
  return createHash("sha256").update(JSON.stringify([userId, sessionId, definitionId])).digest("hex");
}
