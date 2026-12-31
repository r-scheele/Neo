/**
 * Scoped web handoff storage on the existing confirmation records: one row per handoff, keyed by the
 * token's digest, claimed once. A newer handoff for the same purpose and subject cancels the open one.
 */
import type { AppDatabase } from "../db";
import type { ScopedWebHandoffClaims, ScopedWebHandoffStore } from "../presentation/web-handoff";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation, defineDomainConfirmationRegistration,
  DOMAIN_CONFIRMATION_REGISTRATION_VERSION, domainConfirmationToken, getDomainConfirmation,
  PlatformDomainConfirmationError, verifyDomainConfirmationDigests,
} from "./domain-confirmation";

const DOMAIN = "web-handoff";

const registration = defineDomainConfirmationRegistration({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  domain: DOMAIN,
  actionContractVersion: "neo-scoped-web-handoff-v1",
  codecs: {
    prepare: {
      payloadSchemaVersion: "neo-scoped-web-handoff-claims-v1",
      validate(claims: ScopedWebHandoffClaims) {
        if (Object.values(claims).some((value) => typeof value !== "string" || !value)) {
          throw new PlatformDomainConfirmationError("binding_mismatch", "Web handoff claims are invalid.");
        }
      },
    },
  },
});

export function confirmationWebHandoffStore(db: AppDatabase, tenantId: string): ScopedWebHandoffStore {
  /** The stored row, or undefined when it is unknown or no longer matches what was issued. */
  async function find(database: AppDatabase, digest: string) {
    const row = await database.queryOne<{ id: string }>(
      "SELECT id FROM platform_pending_confirmations WHERE tenant_id = $1 AND domain = $2 AND idempotency_key = $3",
      [tenantId, DOMAIN, digest],
    );
    if (!row) return undefined;
    const saved = await getDomainConfirmation(database, registration, { tenantId, id: row.id });
    const claims = saved.payload;
    return verifyDomainConfirmationDigests(saved) && claims.actorId === saved.actorId
      && claims.subjectId === saved.subjectId && claims.expiresAt === saved.expiresAt ? saved : undefined;
  }

  return {
    async insert(digest, claims) {
      await createDomainConfirmation(db, registration, {
        tenantId, actionType: "prepare", actorId: claims.actorId, subjectType: "web_handoff", subjectId: claims.subjectId,
        sessionId: `${claims.route}:${claims.purpose}:${claims.subjectId}`, payload: claims, displayedSummary: claims.purpose,
        expiresAt: claims.expiresAt, idempotencyKey: digest, now: claims.issuedAt,
      });
    },
    async read(digest) {
      const saved = await find(db, digest);
      return saved?.status === "awaiting_confirmation" || saved?.status === "completed" ? saved.payload : undefined;
    },
    async isConsumed(digest) {
      return (await find(db, digest))?.status === "completed";
    },
    async consume(digest) {
      return await db.transaction(async (tx) => {
        const saved = await find(tx, digest);
        if (saved?.status !== "awaiting_confirmation") return false;
        try {
          await claimDomainConfirmation(tx, registration, {
            tenantId, token: domainConfirmationToken(saved), actorId: saved.actorId, subjectId: saved.subjectId,
            sessionId: saved.sessionId, confirmationEventId: digest,
          });
        } catch (error) {
          // A concurrent submit claimed it first.
          if (error instanceof PlatformDomainConfirmationError) return false;
          throw error;
        }
        await completeDomainConfirmation(tx, registration, { tenantId, id: saved.id, result: { effect: "prepare" } });
        return true;
      });
    },
  };
}
