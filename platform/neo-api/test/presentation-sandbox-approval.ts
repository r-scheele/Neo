import { isCapabilityAction } from "../src/shared/platform/domain-capability-contract";
import type { CapabilityEffect, ProviderCapabilityContract } from "../src/shared/platform/domain-capability-contract";
import {
  claimDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
  readBoundDomainConfirmation,
} from "../src/shared/platform/domain-confirmation";
import type { AppDatabase } from "../src/shared/db";
import type { InteractionAction } from "../src/shared/presentation/interaction";
import type { RenderPresentationResult } from "../src/shared/presentation/renderer";

/**
 * Test-only approval boundary shared by the acceptance fixtures, over the platform confirmation
 * flow: an approval is created for the exact reviewed values and the text actually shown, then
 * claimed once by the same actor and session. Only the stored payload is handed to the writer.
 */
export type ApprovalScope = Readonly<{ actorId: string; sessionId: string; subjectId: string; now: string }>;
export type ApprovalRequest = ApprovalScope & Readonly<{ action: InteractionAction; rendered: RenderPresentationResult; expiresAt: string; offerId: string }>;
export type ApprovalExecution = ApprovalScope & Readonly<{ token: string; eventId: string; action: InteractionAction; effect: CapabilityEffect }>;

function shownText(rendered: RenderPresentationResult): string {
  if (rendered.status !== "rendered") throw new Error("nothing_shown");
  return [rendered.payload, ...rendered.continuationPayloads]
    .map((payload) => payload.interactive?.body ?? payload.body ?? "")
    .join("\n");
}

const sorted = (value: Readonly<Record<string, unknown>>) => JSON.stringify(Object.keys(value).sort().map((key) => [key, value[key]]));

export function createSandboxApprovals<TAction extends string>(
  db: AppDatabase,
  domain: string,
  contracts: Readonly<Record<TAction, ProviderCapabilityContract<unknown, unknown>>>,
) {
  const types = Object.keys(contracts) as TAction[];
  const registration = defineDomainConfirmationRegistration({
    schemaVersion: "neo-domain-confirmation-registration-v1",
    domain,
    actionContractVersion: `${domain}-actions-v1`,
    codecs: Object.fromEntries(types.map((type) => [type, {
      payloadSchemaVersion: `${domain}-${type}-payload-v1` as const,
      validate: (payload: Record<string, unknown>) => { contracts[type].input(payload); },
    }])) as Record<TAction, { payloadSchemaVersion: `${string}-v1`; validate: (payload: Record<string, unknown>) => void }>,
  });

  function actionType(action: InteractionAction): TAction {
    const found = types.find((type) => contracts[type].id === action.id);
    if (!found) throw new Error("unapproved_action");
    return found;
  }

  return {
    /** Called once the review has been sent; the token stays in server-side conversation state. */
    async request(input: ApprovalRequest): Promise<string> {
      const { token } = await createDomainConfirmation(db, registration, {
        tenantId: "sandbox", actionType: actionType(input.action), actorId: input.actorId, subjectId: input.subjectId,
        sessionId: input.sessionId, payload: { ...input.action.args }, displayedSummary: shownText(input.rendered),
        expiresAt: input.expiresAt, idempotencyKey: input.offerId, now: input.now,
      });
      return token;
    },

    /**
     * Runs `assertCurrent` before claiming, so a stale request leaves the confirmation unclaimed, and
     * again after, so a race lost in between is completed as rejected instead of left executing.
     */
    async execute<TResult>(
      input: ApprovalExecution,
      assertCurrent: (type: TAction, payload: Record<string, unknown>) => void,
      write: (type: TAction, payload: Record<string, unknown>) => TResult,
    ): Promise<TResult> {
      if (!isCapabilityAction(input.effect)) throw new Error("unapproved_action");
      const scope = { tenantId: "sandbox", token: input.token, actorId: input.actorId, subjectId: input.subjectId, sessionId: input.sessionId };
      const type = actionType(input.action);
      const stored = await readBoundDomainConfirmation(db, registration, scope);
      if (stored.actionType !== type || sorted(stored.payload) !== sorted(input.action.args)) throw new Error("unapproved_action");
      if (stored.status === "awaiting_confirmation") assertCurrent(type, stored.payload);
      const claimed = await claimDomainConfirmation(db, registration, { ...scope, confirmationEventId: input.eventId, now: input.now });
      const finish = (result: unknown) => completeDomainConfirmation(db, registration, { tenantId: "sandbox", id: claimed.id, result, now: input.now });
      let written: TResult;
      try {
        assertCurrent(type, claimed.payload);
        written = write(type, claimed.payload);
      } catch (error) {
        await finish({ rejected: (error as Error).message });
        throw error;
      }
      await finish(written);
      return written;
    },
  };
}
