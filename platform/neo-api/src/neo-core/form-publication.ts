import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { createDomainConfirmation } from "../shared/platform/domain-confirmation";
import { previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "./application-lifecycle";
import { NeoFormEditError } from "./form-editing";
import { formPublicationRegistration, formPublicationSession } from "./form-publication-confirmation";

type Actor = { userId: string; sessionId: string };
type FormPublication = { workspaceId: string; definitionId: string };

export async function previewNeoFormPublication(db: AppDatabase, actor: Actor, input: FormPublication) {
  const preview = await previewNeoApplicationDefinition(db, {
    actorUserId: actor.userId, workspaceId: input.workspaceId, definitionId: input.definitionId,
  });
  if (!preview.compatibility.compatible) {
    throw new NeoFormEditError("invalid_edit", "This form change needs an explicit version migration before publishing.");
  }
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const { token } = await createDomainConfirmation(db, formPublicationRegistration, {
    tenantId: input.workspaceId,
    actionType: "publish",
    actorId: actor.userId,
    subjectType: "neo_application_definition",
    subjectId: preview.definitionId,
    sessionId: formPublicationSession(actor.userId, actor.sessionId, preview.definitionId),
    payload: { digest: preview.digestSha256, latestVersionId: preview.latestVersionId ?? null },
    expiresAt,
    displayedSummary: `Publish form changes for ${preview.name}`,
    idempotencyKey: randomUUID(),
  });
  return { token, expiresAt, digest: preview.digestSha256, compatibility: preview.compatibility };
}

export async function confirmNeoFormPublication(
  db: AppDatabase, actor: Actor, input: FormPublication & { token: string },
) {
  return await publishNeoApplicationDefinition(db, {
    actorUserId: actor.userId, workspaceId: input.workspaceId, definitionId: input.definitionId,
    formConfirmation: { token: input.token, sessionId: actor.sessionId },
  });
}
