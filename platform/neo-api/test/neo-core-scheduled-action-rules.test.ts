import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { compileNeoApplicationDefinition } from "../src/neo-core/application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import { assertSupportedScheduledActions } from "../src/neo-core/scheduled-action-rules";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("the schedule validator accepts the published example rules and bound event triggers", () => {
  for (const example of [NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE]) {
    assert.doesNotThrow(() => assertSupportedScheduledActions(compileNeoApplicationDefinition(example).definition));
  }

  const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records[0]!.fields.push({
    key: "release", label: "Consent form", type: "file_upload", required: false, allowedMimeTypes: ["application/pdf"],
  });
  definition.scheduledActions.push(
    { key: "capacity", trigger: { type: "on_capacity_reached" }, action: { type: "close_registration" } },
    {
      key: "document_reminder", trigger: { type: "after_submission", offsetDays: 2 },
      guard: { type: "missing_document_answer", fieldKey: "release" },
      action: { type: "notify", capability: "notifications" },
    },
    { key: "paid", trigger: { type: "on_payment_verified" }, action: { type: "notify", capability: "notifications" } },
  );
  const compiled = compileNeoApplicationDefinition(definition);
  assert.doesNotThrow(() => assertSupportedScheduledActions(compiled.definition));
  assert.equal(compileNeoApplicationDefinition(JSON.parse(compiled.canonicalJson)).digestSha256, compiled.digestSha256);
});

test("the publisher rejects unsupported rules without writing a version", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014600001", name: "Programme Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Tournament Office", environment: "test" });
    const manager = { workspaceId: workspace.id, actorUserId: owner.id };
    const source = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    source.scheduledActions.push({
      key: "unsupported_close", trigger: { type: "after_submission" }, action: { type: "close_registration" },
    });
    const draft = await createNeoApplicationDraft(db, { ...manager, key: "tournament", name: "Tournament", definition: source });
    const ref = { ...manager, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, ref);
    await assert.rejects(publishNeoApplicationDefinition(db, { ...ref, expectedDigest: preview.digestSha256 }), {
      code: "invalid_value",
    });
    assert.deepEqual(await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_application_definition_versions WHERE workspace_id = $1 AND definition_id = $2",
      [workspace.id, draft.id],
    ), { count: 0 });
  } finally {
    await db.close();
  }
});
