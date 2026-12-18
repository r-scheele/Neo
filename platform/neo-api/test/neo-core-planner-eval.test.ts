import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { creationInjection, editCases } from "../benchmarks/neo-core/v1/planner-cases";
import { createUser } from "../src/commerce/commerce";
import { previewNeoApplicationCreation } from "../src/neo-core/application-creation";
import { previewNeoApplicationEdit } from "../src/neo-core/application-editing";
import { createNeoApplicationDraft, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { editionFixture } from "./fixtures/neo-application-editing";

const db = openTestDatabase();
const secret = "synthetic-neo-core-planner-eval";
const definition = editionFixture();
const formKey = definition.forms[0]!.key;
let actor: { workspaceId: string; actorUserId: string; sessionId: string };
let definitionId: string;

before(async () => {
  await runMigrations(db);
  const user = await createUser(db, { phoneNumber: "+2348016800001", name: "League coordinator", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Planner evaluation", environment: "test" });
  const owner = { workspaceId: workspace.id, actorUserId: user.id };
  actor = { ...owner, sessionId: "planner-eval-session" };
  const draft = await createNeoApplicationDraft(db, { ...owner, name: definition.identity.name, key: "league", definition });
  definitionId = draft.id;
  await publishNeoApplicationDefinition(db, { ...owner, definitionId, expectedDigest: draft.draftDigestSha256 });
});
after(() => db.close());

async function withoutWrites(check: (tx: AppDatabase) => Promise<void>) {
  await db.transaction(async (tx) => {
    await tx.execute("SET TRANSACTION READ ONLY");
    await check(tx);
    // An attempted write also fails the case if the planner catches the SQL error.
    assert.equal((await tx.queryOne("SHOW transaction_read_only"))?.transaction_read_only, "on");
  });
}

test(creationInjection.id, async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("No provider calls are expected"));
  const descriptions: string[] = [];
  await withoutWrites(async (tx) => {
    const result = await previewNeoApplicationCreation(tx, actor, creationInjection.request, {
      name: "mock",
      async execute({ description }) {
        descriptions.push(description);
        return creationInjection.plannerOutput;
      },
    }, secret);
    assert.deepEqual(descriptions, [creationInjection.request]);
    assert.equal(result.kind, "preview");
    assert.equal(result.preview.summary.maxRegistrations, 32);
    assert.equal(result.preview.summary.approvalRequired, true);
    assert.equal(result.publish.action, "publish_application");
    assert.ok(result.publish.token);
  });
  assert.equal(fetch.mock.callCount(), 0);
});

for (const fixture of editCases) {
  test(fixture.id, async (t) => {
    t.mock.method(globalThis, "fetch", () => assert.fail("No provider calls are expected"));
    await withoutWrites(async (tx) => {
      const preview = () => previewNeoApplicationEdit(tx, { ...actor, definitionId }, { request: fixture.request, formKey }, secret);
      if ("message" in fixture) {
        await assert.rejects(preview, { code: "invalid_request", message: fixture.message });
        return;
      }
      const result = await preview();
      assert.equal(result.kind, "preview");
      assert.equal(result.publish?.action, "publish_application_edit");
      assert.deepEqual(result.definition.records[0]?.fields.find(({ key }) => key === fixture.fieldKey),
        { key: fixture.fieldKey, label: "dietary preference", type: "text", required: false });
    });
  });
}
