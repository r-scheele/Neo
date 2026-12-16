import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { compileNeoApplicationDefinition } from "../src/neo-core/application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import {
  createNeoApplicationDraft, getNeoApplicationDefinitionVersion, loadNeoApplicationDefinitionVersion, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import { previewStoredNeoFormEdit, saveNeoFormEdit } from "../src/neo-core/form-editing";
import { confirmNeoFormPublication, previewNeoFormPublication } from "../src/neo-core/form-publication";
import { projectNeoForm } from "../src/neo-core/form-validation";
import { createProgrammeInstance } from "../src/neo-core/programme-runtime";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("reviewed form edits use an exact draft digest and publish once for the confirmed session", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348014400001", name: "Registration Manager", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Football Office", environment: "test" });
    const manager = { actorUserId: user.id, workspaceId: workspace.id };
    const draft = await createNeoApplicationDraft(db, {
      ...manager, key: "football", name: "Football registration", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE,
    });
    const ref = { workspaceId: workspace.id, definitionId: draft.id };
    const actor = { userId: user.id, sessionId: "workspace-session" };
    const before = await previewNeoApplicationDefinition(db, { ...ref, actorUserId: actor.userId });
    const published = await publishNeoApplicationDefinition(db, {
      ...ref, actorUserId: actor.userId, expectedDigest: before.digestSha256,
    });
    const edit = {
      ...ref, formKey: "team_registration", expectedDigest: before.digestSha256,
      operations: [
        { kind: "add_field", sectionKey: "team_details", field: { key: "accommodation", label: "Accommodation required", type: "boolean", required: false } },
      ],
    };
    const proposed = await previewStoredNeoFormEdit(db, actor.userId, edit);
    await assert.rejects(saveNeoFormEdit(db, actor.userId, { ...edit, confirmedDigest: before.digestSha256 }), { code: "stale_draft" });
    await saveNeoFormEdit(db, actor.userId, { ...edit, confirmedDigest: proposed.digest });
    await assert.rejects(publishNeoApplicationDefinition(db, {
      ...ref, actorUserId: actor.userId, expectedDigest: proposed.digest,
    }), { code: "confirmation_required" });
    await assert.rejects(saveNeoFormEdit(db, actor.userId, { ...edit, confirmedDigest: proposed.digest }), { code: "stale_draft" });

    const review = await previewNeoFormPublication(db, actor, ref);
    assert.equal(review.digest, proposed.digest);
    const confirmation = { ...ref, token: review.token };
    await assert.rejects(confirmNeoFormPublication(db, { ...actor, sessionId: "different-session" }, confirmation), { code: "binding_mismatch" });
    const updated = await confirmNeoFormPublication(db, actor, confirmation);
    assert.equal(updated.version.versionNumber, 2);
    assert.equal(updated.version.digestSha256, proposed.digest);
    await assert.rejects(confirmNeoFormPublication(db, actor, confirmation), { code: "not_open" });

    const original = await getNeoApplicationDefinitionVersion(db, {
      workspaceId: workspace.id, actorUserId: actor.userId, versionId: published.version.id,
    });
    assert.equal(original.digestSha256, published.version.digestSha256);
    assert.equal(original.definition.records[0]?.fields.some((field) => field.key === "accommodation"), false);
  } finally {
    await db.close();
  }
});

test("authored visibility is strict while a definition published by the previous compiler replays unchanged", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014400009", name: "Legacy Registration Manager", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Legacy Football Office", environment: "test" });
    const manager = { actorUserId: owner.id, workspaceId: workspace.id };
    const legacy = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    legacy.records[0]!.fields.find(({ key }) => key === "manager_phone")!.visibleWhen = { field: "team_name", op: "equals", value: true };
    const stored = compileNeoApplicationDefinition(legacy);
    // Golden digest captured from the pinned workflow parent before applying the new authoring checks.
    assert.equal(stored.digestSha256, "f6fbd4d9f8aa0f72fc5f2965105846515ba3b2df705599d0ce14fdcdd1062530");
    await assert.rejects(createNeoApplicationDraft(db, { ...manager, key: "new_invalid", name: "Invalid new form", definition: legacy }), { code: "invalid_input" });

    const draft = await createNeoApplicationDraft(db, {
      ...manager, key: "legacy_football", name: "Legacy football registration", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE,
    });
    const versionId = randomUUID();
    await db.execute(
      `INSERT INTO neo_application_definition_versions
       (id, workspace_id, definition_id, version_number, contract_version, digest_sha256, definition_json, published_by_user_id, published_at)
       VALUES ($1, $2, $3, 1, 1, $4, $5, $6, $7)`,
      [versionId, workspace.id, draft.id, stored.digestSha256, stored.canonicalJson, owner.id, new Date().toISOString()],
    );
    await db.execute(
      "UPDATE neo_application_definitions SET latest_version_id = $1, draft_digest_sha256 = $2, draft_definition_json = $3 WHERE workspace_id = $4 AND id = $5",
      [versionId, stored.digestSha256, stored.canonicalJson, workspace.id, draft.id],
    );
    const replayed = await loadNeoApplicationDefinitionVersion(db, { workspaceId: workspace.id, versionId });
    assert.equal(replayed.compiled.digestSha256, stored.digestSha256);
    assert.equal(replayed.compiled.canonicalJson, stored.canonicalJson);
    assert.equal(projectNeoForm(replayed.compiled.definition, "team_registration").definitionDigest, stored.digestSha256);
    const instance = await createProgrammeInstance(db, { ...manager, definitionId: draft.id, key: "legacy", name: "Legacy tournament" });
    assert.equal(instance.versionId, versionId);

    const repaired = await previewStoredNeoFormEdit(db, owner.id, {
      ...manager, definitionId: draft.id, formKey: "team_registration", expectedDigest: stored.digestSha256,
      operations: [{ kind: "set_visibility", fieldKey: "manager_phone", condition: null }],
    });
    assert.notEqual(repaired.digest, stored.digestSha256);
    assert.ok(repaired.compatibility.incompatiblePaths.some((path) => path.endsWith(".visibleWhen")));
  } finally {
    await db.close();
  }
});
