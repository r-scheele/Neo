import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { createUser } from "../src/commerce/commerce";
import {
  confirmNeoApplicationCreation, previewNeoApplicationCreation, type NeoApplicationCreationPlanner,
} from "../src/neo-core/application-creation";
import type { NeoApplicationDefinition } from "../src/neo-core/application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { replayNeoApplicationDefinitionVersion } from "../src/neo-core/application-lifecycle";
import { listNeoWorkspaceRoles, updateNeoWorkspaceRole } from "../src/neo-core/membership";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";

const SECRET = "test-application-creation-signing-key";
const FOOTBALL = "Create a football competition in Abuja for 32 teams, 18 players, ₦100,000, organiser approval.";
const ACADEMY = "Create an academy for 200 students, owner approval. Charge ₦150,000 per student in three ₦50,000 instalments due on days 0, 30 and 60.";
const TRAVEL = "Create group travel registration for 24 travellers. Collect each traveller's name and phone number. Charge NGN 75,000 per traveller. No approval required.";

async function owner(db: AppDatabase, phoneNumber: string) {
  const user = await createUser(db, { phoneNumber, name: "Application owner", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Registration workspace", environment: "test" });
  return { actorUserId: user.id, workspaceId: workspace.id, sessionId: "authenticated-session" };
}

function proposal(fixture: NeoApplicationDefinition, reviewer = "owner"): NeoApplicationCreationPlanner {
  return {
    name: "mock",
    async execute({ roles }) {
      const definition = structuredClone(fixture);
      const role = roles.find(({ key }) => key === reviewer)!;
      definition.roles = [role];
      definition.scheduledActions = [];
      definition.workflow.approvals = [{
        recordKey: definition.capacity.recordKey,
        steps: [{ key: "review", label: "Review application", reviewers: [{ roleKey: reviewer }], requiredApprovals: 1 }],
      }];
      if (definition.identity.slug === "football-competition") definition.identity.description = "Football competition in Abuja";
      return { kind: "draft", definition };
    },
  };
}

const travel: NeoApplicationDefinition = {
  contractVersion: 1,
  identity: { name: "Group travel", type: "group_travel", slug: "group-travel" },
  records: [{ key: "traveller", label: "Traveller", fields: [
    { key: "name", label: "Traveller name", type: "text", required: true },
    { key: "phone", label: "Phone number", type: "phone", required: true },
  ] }],
  forms: [{ key: "registration", title: "Registration", recordKey: "traveller", sections: [{ key: "details", fields: ["name", "phone"] }] }],
  roles: [{ key: "owner", name: "Owner", permissions: ["programme.read"] }],
  workflow: { initialStage: "draft", stages: [
    { key: "draft", label: "Draft", kind: "draft", transitions: [{ key: "submit", to: "submitted" }] },
    { key: "submitted", label: "Submitted", kind: "submitted", transitions: [] },
  ] },
  capacity: { maxRecords: 24, recordKey: "traveller", participantLimits: [] },
  payments: { currency: "NGN", rules: [{ key: "travel_fee", label: "Travel fee", schedule: "one_off", amountMinorUnits: 7_500_000 }] },
  capabilities: [{ key: "web", kind: "web", required: true }],
  pages: [{ key: "register", title: "Register", components: [
    { key: "registration_form", type: "form", capability: "web", binding: { formKey: "registration" } },
  ] }],
  scheduledActions: [],
};

const mock = (output: unknown): NeoApplicationCreationPlanner => ({ name: "mock", execute: async () => output });

async function counts(db: AppDatabase) {
  return await db.queryOne(`SELECT
    (SELECT COUNT(*)::int FROM neo_application_definitions) AS drafts,
    (SELECT COUNT(*)::int FROM neo_application_definition_versions) AS versions,
    (SELECT COUNT(*)::int FROM neo_workspace_audit_events) AS audit,
    (SELECT COUNT(*)::int FROM audit_logs) AS legacy_audit,
    (SELECT COUNT(*)::int FROM platform_pending_confirmations) AS confirmations`);
}

const db = openTestDatabase();
before(() => runMigrations(db));
after(() => db.close());

test("mock football, academy and group travel previews are deterministic and write nothing", async () => {
  const actor = await owner(db, "+2348015000001");
  const before = await counts(db);
  const footballPlanner = proposal(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  const football = await previewNeoApplicationCreation(db, actor, FOOTBALL, footballPlanner, SECRET);
  const repeat = await previewNeoApplicationCreation(db, actor, FOOTBALL, footballPlanner, SECRET);
  assert.equal(football.kind, "preview");
  assert.equal(repeat.kind, "preview");
  assert.deepEqual(football.preview, repeat.preview);
  assert.equal(football.preview.summary.maxRegistrations, 32);
  assert.equal(football.preview.summary.participantLimits[0]?.minPerRecord, 18);
  assert.equal(football.preview.summary.participantLimits[0]?.maxPerRecord, 18);
  assert.deepEqual(football.preview.definition.forms[0]?.sections.find((section) => section.key === "players")?.repeatable, { min: 18, max: 18 });
  assert.equal(football.preview.summary.payment.currency, "NGN");
  assert.equal(football.preview.summary.payment.rules[0]?.amountMinorUnits, 10_000_000);
  assert.equal(football.preview.summary.approvalRequired, true);
  assert.match(football.preview.summary.description ?? "", /Abuja/);
  assert.equal(football.publish.action, "publish_application");

  const academy = await previewNeoApplicationCreation(db, actor, ACADEMY, proposal(NEO_TRAINING_ACADEMY_EXAMPLE), SECRET);
  assert.equal(academy.kind, "preview");
  assert.equal(academy.preview.summary.maxRegistrations, 200);
  assert.deepEqual(academy.preview.summary.payment.rules[0]?.instalments?.map((item) => ({ amount: item.amountMinorUnits, day: item.dueOffsetDays })), [
    { amount: 5_000_000, day: 0 }, { amount: 5_000_000, day: 30 }, { amount: 5_000_000, day: 60 },
  ]);
  const trip = await previewNeoApplicationCreation(db, actor, TRAVEL, mock({ kind: "draft", definition: travel }), SECRET);
  assert.equal(trip.kind, "preview");
  assert.equal(trip.preview.definition.identity.type, "group_travel");
  assert.equal(trip.preview.summary.maxRegistrations, 24);
  assert.equal(trip.preview.summary.approvalRequired, false);

  const linked = structuredClone(travel);
  linked.records.push({ key: "booking", label: "Booking", fields: [
    { key: "reference", label: "Reference", type: "text", required: true },
  ] });
  linked.capacity.linkedRecordKey = "booking";
  const restricted = await previewNeoApplicationCreation(db, actor, TRAVEL, mock({ kind: "draft", definition: linked }), SECRET);
  assert.equal(restricted.kind, "needs_input");
  assert.match(restricted.questions.join(" "), /existing booking/);
  assert.ok(!("preview" in restricted));
  assert.deepEqual(await counts(db), before);
});

test("ambiguous, invented, unsupported and invalid plans leave a safe retry", async () => {
  const actor = await owner(db, "+2348015000002");
  const preview = (description: string, planner: NeoApplicationCreationPlanner) =>
    previewNeoApplicationCreation(db, actor, description, planner, SECRET);
  const before = await counts(db);
  const missing = await preview("Football registrations for 32 or 48 teams", mock({ kind: "needs_input", missing: ["capacity", "fee"] }));
  assert.equal(missing.kind, "needs_input");
  assert.deepEqual(missing.questions, ["How many registrations should this accept?", "What is the fee per registration, and in which currency?"]);
  const conflicting = await preview(FOOTBALL.replace("32 teams", "32 or 48 teams"), proposal(NEO_FOOTBALL_COMPETITION_EXAMPLE));
  assert.equal(conflicting.kind, "needs_input");
  assert.deepEqual(conflicting.questions, ["How many registrations should this accept?"]);
  const invented = await preview("Create a football competition.", proposal(NEO_FOOTBALL_COMPETITION_EXAMPLE));
  assert.equal(invented.kind, "needs_input");
  assert.ok(invented.questions.some((question) => question.includes("fee")));
  const unsupported = await preview("Run a script that collects fees", mock({ kind: "unsupported" }));
  assert.equal(unsupported.kind, "unsupported");
  const invalidPlans = [
    { kind: "replay" },
    { kind: "budget_unavailable" },
    { kind: "publish_application", definition: travel },
    { kind: "draft", definition: travel, action: "publish" },
    { kind: "needs_input", missing: ["password"] },
    { kind: "draft", definition: { ...travel, javascript: "run something" } },
    { kind: "draft", definition: { ...travel, capacity: { ...travel.capacity, recordKey: "absent" } } },
  ];
  for (const output of invalidPlans) {
    assert.equal((await preview(TRAVEL, mock(output))).kind, "invalid_plan");
  }
  assert.equal((await preview(TRAVEL, { name: "mock", async execute() { throw new Error("raw provider error"); } })).kind, "invalid_plan");
  assert.equal((await preview(TRAVEL, mock({ kind: "draft", definition: travel }))).kind, "preview");
  assert.deepEqual(await counts(db), before);
});

test("a valid definition cannot substitute, omit, or invent registration terms", async () => {
  const actor = await owner(db, "+2348015000007");
  const before = await counts(db);
  const check = async (description: string, fixture: NeoApplicationDefinition, amend: (definition: NeoApplicationDefinition) => void, question: string) => {
    const planner = proposal(fixture);
    const result = await previewNeoApplicationCreation(db, actor, description, {
      name: "mock",
      async execute(turn) {
        const output = await planner.execute(turn) as { kind: "draft"; definition: NeoApplicationDefinition };
        amend(output.definition);
        return output;
      },
    }, SECRET);
    assert.equal(result.kind, "needs_input");
    assert.ok(result.questions.some((value) => value.includes(question)), JSON.stringify(result));
  };
  await check(FOOTBALL, NEO_FOOTBALL_COMPETITION_EXAMPLE, (draft) => {
    draft.capacity.maxRecords = 18;
    delete draft.capacity.maxAmountMinorUnits;
    draft.capacity.participantLimits[0]!.minPerRecord = 32;
    draft.capacity.participantLimits[0]!.maxPerRecord = 32;
    draft.forms[0]!.sections[1]!.repeatable = { min: 32, max: 32 };
  }, "registrations");
  await check(FOOTBALL, NEO_FOOTBALL_COMPETITION_EXAMPLE, (draft) => {
    draft.capacity.participantLimits = [];
    delete draft.forms[0]!.sections[1]!.repeatable;
  }, "participants");
  await check(ACADEMY, NEO_TRAINING_ACADEMY_EXAMPLE, (draft) => {
    delete draft.capacity.maxAmountMinorUnits;
    draft.payments.rules[0] = { key: "tuition", label: "Tuition", schedule: "one_off", amountMinorUnits: 5_000_000 };
  }, "fee");
  await check(ACADEMY, NEO_TRAINING_ACADEMY_EXAMPLE, (draft) => {
    draft.payments.rules[0]!.instalments![1]!.dueOffsetDays = 20;
  }, "instalment");
  await check(FOOTBALL.replace("organiser approval", "reviewer approval"), NEO_FOOTBALL_COMPETITION_EXAMPLE, () => {}, "who should approve");
  await check(FOOTBALL, NEO_FOOTBALL_COMPETITION_EXAMPLE, (draft) => {
    draft.payments.rules[0]!.refundable = true;
  }, "refundable");
  for (const description of [FOOTBALL, FOOTBALL + " Do not close registration when full."]) {
    await check(description, NEO_FOOTBALL_COMPETITION_EXAMPLE, (draft) => {
      draft.scheduledActions = [{ key: "close_at_capacity", trigger: { type: "on_capacity_reached" }, action: { type: "close_registration" } }];
    }, "schedule");
  }
  await check(FOOTBALL, NEO_FOOTBALL_COMPETITION_EXAMPLE, (draft) => {
    draft.capacity.registrationClosesAt = "2027-01-10T17:00:00.000Z";
  }, "registration close");
  assert.deepEqual(await counts(db), before);
});

test("maximum, exact and ranged roster sizes retain their meaning before signing", async () => {
  const actor = await owner(db, "+2348015000008");
  const before = await counts(db);
  const preview = (term: string, min: number, max: number, formMin = min) => {
    const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    Object.assign(definition.capacity.participantLimits[0]!, { minPerRecord: min, maxPerRecord: max });
    definition.forms[0]!.sections.find(({ key }) => key === "players")!.repeatable = { min: formMin, max };
    return previewNeoApplicationCreation(db, actor,
      "Create a football competition for 32 teams. " + term + " Charge NGN 100,000 per team. Owner approval.",
      proposal(definition), SECRET);
  };
  for (const [term, min, max] of [
    ["Allow up to 18 players per team.", 0, 18],
    ["Allow at most 18 players per team.", 0, 18],
    ["Require exactly 18 players per team.", 18, 18],
    ["Allow between 12 and 18 players per team.", 12, 18],
    ["Allow 12 to 18 players per team.", 12, 18],
  ] as const) {
    const result = await preview(term, min, max);
    assert.equal(result.kind, "preview", JSON.stringify(result));
    const [limit] = result.preview.summary.participantLimits;
    assert.deepEqual([limit?.minPerRecord, limit?.maxPerRecord], [min, max]);
    assert.deepEqual(result.preview.definition.forms[0]?.sections.find(({ key }) => key === "players")?.repeatable, { min, max });
  }
  for (const [term, min, max, formMin] of [
    ["Allow up to 18 players per team.", 18, 18, 18],
    ["Allow up to 18 players per team.", 0, 18, 1],
    ["Require exactly 18 players per team.", 0, 18, 0],
    ["Allow 12 to 18 players per team.", 0, 18, 0],
    ["Require at least 18 players per team.", 18, 100, 18],
    ["Allow up to 101 players per team.", 0, 100, 0],
    ["Allow up to 18 players per team. Require at least 12 players per team.", 0, 18, 0],
    ["Allow 18 players per team at most.", 18, 18, 18],
  ] as const) {
    const result = await preview(term, min, max, formMin);
    assert.deepEqual(result, { kind: "needs_input", questions: ["How many participants should each registration include?"] });
  }
  assert.deepEqual(await counts(db), before);
});

test("explicit fields must be present, usable and required in the registration form before signing", async () => {
  const actor = await owner(db, "+2348015000009");
  const before = await counts(db);
  const preview = (description: string, definition: NeoApplicationDefinition) =>
    previewNeoApplicationCreation(db, actor, description, mock({ kind: "draft", definition }), SECRET);
  const ready = await preview(TRAVEL, travel);
  assert.equal(ready.kind, "preview");
  assert.deepEqual(ready.preview.definition.forms[0]?.sections[0]?.fields, ["name", "phone"]);
  assert.deepEqual(ready.preview.definition.records[0]?.fields.find(({ key }) => key === "phone"),
    { key: "phone", label: "Phone number", type: "phone", required: true });

  for (const amend of [
    (draft: NeoApplicationDefinition) => {
      draft.records[0]!.fields.pop();
      draft.forms[0]!.sections[0]!.fields.pop();
    },
    (draft: NeoApplicationDefinition) => { draft.forms[0]!.sections[0]!.fields.pop(); },
    (draft: NeoApplicationDefinition) => { draft.records[0]!.fields[1]!.required = false; },
    (draft: NeoApplicationDefinition) => { draft.records[0]!.fields[1]!.type = "text"; },
    (draft: NeoApplicationDefinition) => { draft.records[0]!.fields[0]!.type = "boolean"; },
    (draft: NeoApplicationDefinition) => { draft.records[0]!.fields[1]!.visibleWhen = { field: "name", op: "equals", value: "Only one traveller" }; },
  ]) {
    const definition = structuredClone(travel);
    amend(definition);
    assert.deepEqual(await preview(TRAVEL, definition),
      { kind: "needs_input", questions: ["What information must each applicant provide?"] });
  }
  for (const request of ["name and emergency contact number", "name and optionally phone number", "name and phone number or email address"]) {
    assert.deepEqual(await preview(TRAVEL.replace("name and phone number", request), travel),
      { kind: "needs_input", questions: ["What information must each applicant provide?"] });
  }
  assert.deepEqual(await preview(TRAVEL + " The form needs a passport number.", travel),
    { kind: "needs_input", questions: ["What information must each applicant provide?"] });
  assert.deepEqual(await counts(db), before);
});

test("ordinary field requirements either match the registration or ask before signing", async () => {
  const actor = await owner(db, "+2348015000010");
  const before = await counts(db);
  const base = TRAVEL.replace("Collect each traveller's name and phone number. ", "");
  const preview = (request: string, definition = travel) =>
    previewNeoApplicationCreation(db, actor, base + " " + request, mock({ kind: "draft", definition }), SECRET);
  const omitPhone = structuredClone(travel);
  omitPhone.records[0]!.fields.pop();
  omitPhone.forms[0]!.sections[0]!.fields.pop();
  const clarification = { kind: "needs_input", questions: ["What information must each applicant provide?"] };

  for (const request of [
    "Name and phone number will be required for registration.",
    "Each traveller must give their name and phone number.",
    "Every traveller has to enter a name and phone number.",
    "Each traveler shall give their name and phone number.",
    "Name and phone number must be provided by each traveller.",
    "We need a name and phone number from each traveller.",
    "For each traveller, collect a name and phone number.",
    "A name and a phone number are required for each traveller.",
    "For registration, each traveller must give their name and phone number.",
    "At registration, each traveller must give their name and phone number.",
    "Before joining the trip, every traveller shall provide their name and phone number.",
    "When registering each traveller must give their name and phone number.",
    "Collect each traveller's name and each traveller must give their phone number.",
    "The registration form must collect a name and phone number.",
    "\n- Collect each traveller's name.\n- Require a phone number for each traveller.",
    "Travellers are required to supply their names and phone numbers.",
    "Travellers provide their names and phone numbers.",
    "Ask each traveller for their name and phone number.",
    "Please collect a name and a phone number from every traveller.",
    "Require name and phone number for each traveller.",
    "The registration form needs a name and a phone number.",
    "Each traveller's name and phone number are mandatory.",
    "Required fields: name and phone number.",
    "Make name and phone number mandatory for each traveller.",
    "Please ensure each traveller supplies their name and phone number.",
    "Record a name and phone number for every traveller.",
  ]) {
    assert.deepEqual(await preview(request, omitPhone), clarification, request);
    const ready = await preview(request);
    assert.equal(ready.kind, "preview", request);
    assert.equal(ready.publish.action, "publish_application");
  }

  for (const request of [
    "Each traveller must give their name and something to identify them.",
    "Each traveller must give a phone number if they have one.",
    "Each traveller must complete the contact details.",
    "Collect each guest's name.",
    "For each guest, the registration form must collect a name and phone number.",
    "At registration, for every guest, the form must collect a name and phone number.",
    "Each guide must submit their emergency contact.",
    "The form must ask for a contact preference.",
    "Jersey size is compulsory.",
  ]) {
    assert.deepEqual(await preview(request), clarification, request);
  }

  const attachment = "A passport scan will be required for registration.";
  assert.deepEqual(await preview(attachment), clarification);
  const withScan = structuredClone(travel);
  withScan.forms[0]!.sections[0]!.fields.push("scan");
  withScan.records[0]!.fields.push({ key: "scan", label: "Passport scan", type: "text", required: true });
  assert.deepEqual(await preview(attachment, withScan), clarification);
  withScan.records[0]!.fields.pop();
  withScan.records[0]!.fields.push({
    key: "scan", label: "Passport scan", type: "file_upload", allowedMimeTypes: ["application/pdf"], required: true,
  });
  assert.equal((await preview(attachment, withScan)).kind, "preview");

  for (const context of [
    "Include the itinerary title in the overview. The trip name and help desk phone number appear on the itinerary.",
    "The airport may ask for a passport number. Questions about phone numbers go to the help desk.",
    "We collect phone numbers at the airport. For help, provide the booking reference to our office.",
    "Phone number is optional. The form has a link to our office address.",
  ]) {
    assert.equal((await preview("Collect each traveller's name. " + context, omitPhone)).kind, "preview", context);
  }
  assert.deepEqual(await counts(db), before);
});

test("each player's requirements are checked in the roster fields", async () => {
  const actor = await owner(db, "+2348015000011");
  const before = await counts(db);
  const roster = "Create a football competition for 32 teams. Require exactly 18 players per team. Charge NGN 100,000 per team. Owner approval.";
  const cases = [
    "Each player must provide their name and age.",
    "Collect a name and age for every player.",
    "Ask each player to enter their name and age.",
  ];
  for (const fields of cases) {
    const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    const preview = () => previewNeoApplicationCreation(db, actor, roster + " " + fields, proposal(definition), SECRET);
    assert.equal((await preview()).kind, "preview", fields);
    const [team, players] = definition.forms[0]!.sections;
    players!.fields = players!.fields.filter((key) => key !== "player_age");
    team!.fields.push("player_age");
    assert.deepEqual(await preview(), { kind: "needs_input", questions: ["What information must each applicant provide?"] }, fields);
  }
  const genericLabels = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  genericLabels.records[0]!.fields.find(({ key }) => key === "player_name")!.label = "Name";
  assert.deepEqual(await previewNeoApplicationCreation(db, actor, roster + " Each guest must give their name.", proposal(genericLabels), SECRET),
    { kind: "needs_input", questions: ["What information must each applicant provide?"] });
  assert.deepEqual(await counts(db), before);
});

test("confirmation binds the exact workspace, actor, session and definition, and publication happens once", async () => {
  const actor = await owner(db, "+2348015000003");
  const outsider = await owner(db, "+2348015000004");
  const before = await counts(db);
  const planner = proposal(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  await assert.rejects(previewNeoApplicationCreation(db, { ...actor, actorUserId: outsider.actorUserId }, FOOTBALL, {
    name: "mock", async execute() { assert.fail("Unauthorized request reached the planner"); },
  }, SECRET), { code: "forbidden" });

  const preview = await previewNeoApplicationCreation(db, actor, FOOTBALL, planner, SECRET);
  assert.equal(preview.kind, "preview");
  const input = { ...preview.publish, definition: preview.preview.definition };
  const confirm = (change: { token?: string; definition?: NeoApplicationDefinition } = {}, caller = actor) =>
    confirmNeoApplicationCreation(db, caller, { ...input, ...change }, SECRET);
  await assert.rejects(confirmNeoApplicationCreation(db, actor, { ...input, action: "yes" }, SECRET), { code: "confirmation_required" });
  await assert.rejects(confirm({ token: preview.preview.digest }), { code: "confirmation_required" });
  await assert.rejects(confirm({ definition: { ...input.definition, identity: { ...input.definition.identity, name: "Another name" } } }), { code: "confirmation_required" });
  await assert.rejects(confirm({ token: input.token.replace(/^\d+/, "1000000000000") }), { code: "confirmation_required" });
  await assert.rejects(confirm({}, { ...actor, sessionId: "different-session" }), { code: "confirmation_required" });
  await assert.rejects(confirm({}, { ...actor, actorUserId: outsider.actorUserId }), { code: "confirmation_required" });
  await assert.rejects(confirm({}, { ...actor, workspaceId: outsider.workspaceId }), { code: "confirmation_required" });
  assert.deepEqual(await counts(db), before);

  const outcomes = await Promise.allSettled([confirm(), confirm()]);
  const published = outcomes.filter((result) => result.status === "fulfilled");
  const denied = outcomes.find((result) => result.status === "rejected");
  assert.equal(published.length, 1);
  assert.equal(denied?.reason.code, "conflict");
  const [{ value }] = published;
  assert.ok(value.created);
  assert.equal(value.version.versionNumber, 1);
  assert.equal(value.version.digestSha256, preview.preview.digest);
  assert.deepEqual((await replayNeoApplicationDefinitionVersion(db, {
    actorUserId: actor.actorUserId, workspaceId: actor.workspaceId, versionId: value.version.id,
  })).version.definition, input.definition);
  await assert.rejects(confirm(), { code: "conflict" });
  await assert.rejects(db.execute("UPDATE neo_application_definition_versions SET version_number = 2 WHERE id = $1", [value.version.id]), /immutable/);
  assert.equal((await counts(db))?.versions, 1);
  assert.equal((await counts(db))?.drafts, 1);
  assert.equal((await counts(db))?.audit, Number(before?.audit) + 2);
});

test("publication rolls back creation when an approval role loses its permission after preview", async () => {
  const actor = await owner(db, "+2348015000005");
  const roles = await listNeoWorkspaceRoles(db, { actorUserId: actor.actorUserId, workspaceId: actor.workspaceId });
  const reviewer = roles.find((role) => role.key === "reviewer")!;
  const ready = await previewNeoApplicationCreation(db, actor, FOOTBALL.replace("organiser approval", "reviewer approval"), proposal(NEO_FOOTBALL_COMPETITION_EXAMPLE, "reviewer"), SECRET);
  assert.equal(ready.kind, "preview");
  await updateNeoWorkspaceRole(db, {
    actorUserId: actor.actorUserId, workspaceId: actor.workspaceId, roleId: reviewer.id,
    permissions: reviewer.permissions.filter((permission) => permission !== "submission.approve"),
  });
  const before = await counts(db);
  await assert.rejects(confirmNeoApplicationCreation(db, actor, { ...ready.publish, definition: ready.preview.definition }, SECRET),
    /must exist in the workspace and hold review and approval permissions/);
  assert.deepEqual(await counts(db), before);
});
