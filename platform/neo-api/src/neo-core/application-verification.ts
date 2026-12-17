import type { AppDatabase } from "../shared/db";
import {
  createNeoVerificationService, NEO_VERIFICATION_CHECK_KINDS, NeoVerificationError,
  type NeoApplicationVerificationScope, type NeoVerificationEvidenceContext, type NeoVerificationEvidenceResult,
  type NeoVerificationOptions, type NeoVerificationRequestDetails,
} from "./identity-verification";

type ApplicationScope = NeoApplicationVerificationScope & { workspaceId: string };
type ApplicationRequest = ApplicationScope & { requestId: string };
type ReviewContext = Omit<NeoVerificationEvidenceContext, "attemptId">;
type Evidence<Result> = { workspaceId: string; requestId: string; result: Result };
type ApplicationVerificationOptions = {
  clock?: () => Date;
  checkEvidence?: (context: NeoVerificationEvidenceContext, reference: string) => Promise<Evidence<NeoVerificationEvidenceResult> | undefined>;
  reviewEvidence?: (db: AppDatabase, context: ReviewContext, reference: string) => Promise<Evidence<"verified" | "rejected"> | undefined>;
};

function requestRef({ workspaceId, instanceId, submissionId, requestId }: ApplicationRequest) {
  return { workspaceId, requestId, application: { instanceId, submissionId } };
}

function evidenceReference(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) {
    throw new NeoVerificationError("invalid_input", "Select a secure evidence reference.");
  }
  return value;
}

function resultForRequest<Result>(context: ReviewContext, evidence: Evidence<Result> | undefined): Result | undefined {
  if (evidence?.workspaceId === context.workspaceId && evidence.requestId === context.requestId) return evidence.result;
}

// The authenticated entry point supplies actorUserId. Trusted readers resolve evidence references.
export function createNeoApplicationVerificationService(db: AppDatabase, { clock, checkEvidence, reviewEvidence }: ApplicationVerificationOptions = {}) {
  const adapters: NeoVerificationOptions["adapters"] = {};
  if (checkEvidence) {
    for (const kind of NEO_VERIFICATION_CHECK_KINDS) {
      adapters[kind] = async (context, reference) =>
        resultForRequest(context, await checkEvidence(context, evidenceReference(reference))) ?? "review";
    }
  }
  const verification = createNeoVerificationService(db, {
    clock, adapters,
    reviewEvidence: reviewEvidence && (async (tx, context, reference) =>
      resultForRequest(context, await reviewEvidence(tx, context, evidenceReference(reference)))),
  });
  return {
    // Generate a UUID for each new verification and reuse it for retries until the request is erased.
    open(
      { workspaceId, instanceId, submissionId }: ApplicationScope, actorUserId: string,
      input: NeoVerificationRequestDetails & { idempotencyKey: string },
    ) {
      return verification.open({
        workspaceId, actorUserId, application: { instanceId, submissionId },
        kind: input.kind, purpose: input.purpose, policyVersion: input.policyVersion, idempotencyKey: input.idempotencyKey,
      });
    },
    read(ref: ApplicationRequest, actorUserId: string) {
      return verification.read(requestRef(ref), actorUserId);
    },
    consent(ref: ApplicationRequest, actorUserId: string, decision: "grant" | "withdraw", policyVersion: string) {
      return verification.consent(requestRef(ref), actorUserId, decision, policyVersion);
    },
    async verify(ref: ApplicationRequest, actorUserId: string, evidenceRef: unknown) {
      return await verification.verify(requestRef(ref), actorUserId, evidenceReference(evidenceRef));
    },
    async review(ref: ApplicationRequest, actorUserId: string, evidenceRef: unknown) {
      return await verification.review(requestRef(ref), actorUserId, evidenceReference(evidenceRef));
    },
    reject(ref: ApplicationRequest, actorUserId: string) {
      return verification.reject(requestRef(ref), actorUserId);
    },
    erase(ref: ApplicationRequest, actorUserId: string) {
      return verification.erase(requestRef(ref), actorUserId);
    },
  };
}
