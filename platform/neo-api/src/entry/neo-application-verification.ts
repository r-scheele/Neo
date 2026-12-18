import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createNeoApplicationVerificationService } from "../neo-core/application-verification";
import { assertIndependentVerificationReviewer, NEO_VERIFICATION_CHECK_KINDS, NeoVerificationError } from "../neo-core/identity-verification";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "../neo-core/tenant-isolation";
import type { AppDatabase } from "../shared/db";
import type { Observability } from "../shared/observability";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation,
  defineDomainConfirmationRegistration, DOMAIN_CONFIRMATION_REGISTRATION_VERSION, PlatformDomainConfirmationError,
} from "../shared/platform/domain-confirmation";
import { resolveNeoProgrammeSession } from "./neo-programme-session";
import type { WebResponse } from "./web";

const OPAQUE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const NEO_APPLICATION_VERIFICATION_PATH = /^\/(workspace|seller)\/programmes\/([^/]+)\/applications\/([^/]+)\/verification(?:\/([^/]+))?\/?$/;
const POLICY_VERSION = "v1";
const DECISIONS = ["approve", "reject", "erase"] as const;
type Decision = typeof DECISIONS[number];
type VerificationOptions = NonNullable<Parameters<typeof createNeoApplicationVerificationService>[1]>;
export type NeoApplicationVerificationReaders = VerificationOptions & { checkEvidence: NonNullable<VerificationOptions["checkEvidence"]> };

const confirmationCodec = {
  payloadSchemaVersion: "neo-identity-check-decision-v1" as const,
  validate(payload: { evidenceDigest?: string }) {
    if (Object.keys(payload).some((key) => key !== "evidenceDigest")
      || (payload.evidenceDigest !== undefined && !/^[a-f0-9]{64}$/.test(payload.evidenceDigest))) {
      throw new NeoVerificationError("invalid_input", "Invalid evidence reference.");
    }
  },
};
const confirmationRegistration = defineDomainConfirmationRegistration({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  domain: "neo-verification",
  actionContractVersion: "neo-identity-check-confirmation-v1",
  codecs: { approve: confirmationCodec, reject: confirmationCodec, erase: confirmationCodec },
});
const decisionSummary: Record<Decision, string> = {
  approve: "Approve this verification using the selected evidence.",
  reject: "Reject this verification.",
  erase: "Erase this verification and its attempts.",
};

type VerificationRequest = {
  seller: boolean; instanceId: string; submissionId: string; requestId?: string; method?: string;
  cookie?: string; secret?: string; contentType?: string; readBody: () => Promise<string | undefined>; traceId: string;
};

export function createNeoApplicationVerificationRoute(
  db: AppDatabase, readers: NeoApplicationVerificationReaders, observability: Pick<Observability, "log">,
) {
  const service = createNeoApplicationVerificationService(db, readers);

  async function respond(input: VerificationRequest): Promise<WebResponse> {
    const { instanceId, submissionId, requestId, method, secret } = input;
    if (method !== "GET" && method !== "POST") return json(405, { error: "Method not allowed." }, { Allow: "GET, POST" });
    if (!secret || !OPAQUE_ID.test(instanceId) || !OPAQUE_ID.test(submissionId)
      || (requestId !== undefined && !OPAQUE_ID.test(requestId))) return unavailable();
    const session = await resolveNeoProgrammeSession(db, input.seller, input.cookie, secret);
    if (!session) return json(401, { error: "Sign in to use verification." });
    const { actorUserId, sessionId } = session;
    const target = await db.queryOne<{ workspace_id: string; definition_id: string }>(
      `SELECT s.workspace_id, i.definition_id FROM neo_programme_submissions s
       JOIN neo_programme_instances i ON i.id = s.instance_id AND i.workspace_id = s.workspace_id
       WHERE s.id = $1 AND i.id = $2 AND s.kind = 'application'`,
      [submissionId, instanceId],
    );
    if (!target) return unavailable();
    const scope = { workspaceId: target.workspace_id, instanceId, submissionId };
    const csrf = createHmac("sha256", secret).update(JSON.stringify(["neo-verification", sessionId, scope, requestId ?? null])).digest("base64url");
    const authorize = async (permission: "verification.request" | "verification.review" | "verification.erase") =>
      await resolveNeoCoreTenantContext(db, {
        actorUserId, workspaceId: scope.workspaceId, permission, scope: { type: "application", ref: target.definition_id },
      });

    try {
      if (method === "GET") {
        if (requestId) return json(200, { ...await service.read({ ...scope, requestId }, actorUserId), csrf });
        await authorize("verification.request");
        return json(200, { csrf, policyVersion: POLICY_VERSION, kinds: NEO_VERIFICATION_CHECK_KINDS });
      }
      if (input.contentType?.split(";", 1)[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return invalid();
      const body = await input.readBody();
      if (body === undefined) return json(413, { error: "Verification request body is too large." });
      const form = new URLSearchParams(body);
      if (!matchesToken(form.get("csrf"), csrf)) return json(403, { error: "Refresh the verification request and try again." });
      const action = form.get("action");

      if (!requestId && action === "open" && onlyFields(form, "kind", "idempotencyKey")) {
        const kind = NEO_VERIFICATION_CHECK_KINDS.find((candidate) => candidate === form.get("kind"));
        if (!kind) return invalid();
        return json(201, await service.open(scope, actorUserId, {
          kind, purpose: "application-verification", policyVersion: POLICY_VERSION, idempotencyKey: form.get("idempotencyKey") ?? "",
        }));
      }
      if (!requestId) return invalid();
      const ref = { ...scope, requestId };
      if (action === "consent" && onlyFields(form, "decision", "policyVersion")) {
        const decision = form.get("decision");
        if (decision !== "grant" && decision !== "withdraw") return invalid();
        return json(200, await service.consent(ref, actorUserId, decision, form.get("policyVersion") ?? ""));
      }
      if (action === "check" && onlyFields(form, "evidenceRef")) {
        return json(200, await service.verify(ref, actorUserId, form.get("evidenceRef")));
      }

      const evidenceRef = form.get("evidenceRef");
      if (evidenceRef !== null && !OPAQUE_ID.test(evidenceRef)) return invalid();
      const evidenceDigest = evidenceRef ? createHash("sha256").update(evidenceRef).digest("hex") : undefined;
      if (action === "preview" && onlyFields(form, "decision", "evidenceRef")) {
        const decision = DECISIONS.find((candidate) => candidate === form.get("decision"));
        if (!decision || (decision === "approve") !== Boolean(evidenceRef)) return invalid();
        await authorize(decision === "erase" ? "verification.erase" : "verification.review");
        const request = await db.queryOne<{ subject_user_id: string }>(
          `SELECT subject_user_id FROM neo_verification_requests WHERE workspace_id = $1 AND application_instance_id = $2
           AND application_submission_id = $3 AND id = $4`, [scope.workspaceId, instanceId, submissionId, requestId],
        );
        if (!request) return unavailable();
        if (decision !== "erase") assertIndependentVerificationReviewer(request.subject_user_id, actorUserId);
        const summary = decisionSummary[decision];
        const { token } = await createDomainConfirmation(db, confirmationRegistration, {
          tenantId: scope.workspaceId, actionType: decision, actorId: actorUserId, subjectId: requestId, sessionId,
          subjectType: "neo_verification_request", payload: { evidenceDigest }, displayedSummary: summary,
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(), idempotencyKey: randomUUID(), supersedeScope: "session_action",
        });
        return json(200, { decision, requestId, summary, confirmation: token });
      }
      if (action === "confirm" && onlyFields(form, "confirmation", "evidenceRef")) {
        const result = await db.transaction(async (tx) => {
          const claimed = await claimDomainConfirmation(tx, confirmationRegistration, {
            tenantId: scope.workspaceId, token: form.get("confirmation") ?? "", actorId: actorUserId,
            subjectId: requestId, sessionId, confirmationEventId: randomUUID(),
          });
          if (claimed.payload.evidenceDigest !== evidenceDigest) {
            throw new NeoVerificationError("invalid_input", "The selected evidence changed.");
          }
          const decisions = createNeoApplicationVerificationService(tx, readers);
          const result = claimed.actionType === "approve" ? await decisions.review(ref, actorUserId, evidenceRef)
            : claimed.actionType === "reject" ? await decisions.reject(ref, actorUserId)
            : await decisions.erase(ref, actorUserId).then(() => ({ status: "erased" }));
          if (claimed.actionType === "approve" && result.status !== "verified") {
            throw new NeoVerificationError("blocked", "The evidence cannot approve this verification.");
          }
          await completeDomainConfirmation(tx, confirmationRegistration, {
            tenantId: scope.workspaceId, id: claimed.id, result,
          });
          return result;
        });
        return json(200, result);
      }
      return invalid();
    } catch (error) {
      if (error instanceof NeoVerificationError) {
        if (error.code === "invalid_input") return invalid();
        if (error.code === "forbidden") return json(403, { error: error.message });
        if (error.code === "blocked") return json(409, { error: "The verification cannot proceed." });
        return unavailable();
      }
      if (error instanceof NeoTenantIsolationError) return unavailable();
      if (error instanceof PlatformDomainConfirmationError) return json(409, { error: "Open a fresh confirmation and try again." });
      throw error;
    }
  }

  return async (input: VerificationRequest) => {
    try {
      return await respond(input);
    } catch {
      // An unexpected storage or provider error can contain private request data.
      observability.log({ event: "neo.verification.error", level: "error", requestId: input.traceId, errorCode: "verification_request_failed" });
      return json(500, { error: "Verification request failed." });
    }
  };
}

function onlyFields(form: URLSearchParams, ...fields: string[]) {
  const keys = [...form.keys()];
  return new Set(keys).size === keys.length && keys.every((key) => key === "action" || key === "csrf" || fields.includes(key));
}

function matchesToken(value: string | null, expected: string) {
  const actual = Buffer.from(value ?? "");
  const token = Buffer.from(expected);
  return actual.length === token.length && timingSafeEqual(actual, token);
}

function json(status: number, body: unknown, headers?: Record<string, string>): WebResponse {
  return {
    status, contentType: "application/json", body: JSON.stringify(body),
    headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", ...headers },
  };
}

const unavailable = () => json(404, { error: "Verification unavailable." });
const invalid = () => json(400, { error: "Invalid verification request." });
