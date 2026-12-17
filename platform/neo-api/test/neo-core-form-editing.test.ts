import assert from "node:assert/strict";
import test from "node:test";

import { compileNeoApplicationDefinition } from "../src/neo-core/application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { previewNeoFormEdit } from "../src/neo-core/form-editing";

const definition = NEO_FOOTBALL_COMPETITION_EXAMPLE;
const formKey = "team_registration";

test("form edit preview is deterministic, immutable and tied to the source digest", () => {
  const before = compileNeoApplicationDefinition(definition);
  const input = {
    definition, expectedDigest: before.digestSha256, formKey,
    operations: [
      { kind: "add_field", sectionKey: "team_details", field: { key: "accommodation", label: "Needs accommodation", type: "boolean", required: false } },
      { kind: "set_required", fieldKey: "manager_phone", required: false },
      { kind: "set_visibility", fieldKey: "manager_phone", condition: { field: "accommodation", op: "equals", value: true } },
    ],
  };
  const preview = previewNeoFormEdit(input);
  assert.deepEqual(previewNeoFormEdit(input), preview);
  assert.notEqual(preview.digest, before.digestSha256);
  assert.equal(preview.baseDigest, before.digestSha256);
  assert.equal(preview.definition.forms[0]?.sections[0]?.fields.at(-1), "accommodation");
  const phone = preview.definition.records[0]?.fields.find((field) => field.key === "manager_phone");
  assert.equal(phone?.required, false);
  assert.deepEqual(phone?.visibleWhen, { field: "accommodation", op: "equals", value: true });
  assert.deepEqual(preview.definition.forms[0]?.sections[1]?.repeatable, { min: 18, max: 18 });
  assert.equal(compileNeoApplicationDefinition(definition).digestSha256, before.digestSha256);
  assert.throws(() => previewNeoFormEdit({ ...input, expectedDigest: preview.digest }), { code: "stale_draft" });
});

test("removing a question from a form retains the field and surfaces compatibility", () => {
  const original = compileNeoApplicationDefinition(definition);
  const preview = previewNeoFormEdit({
    definition, expectedDigest: original.digestSha256, formKey,
    operations: [{ kind: "remove_field", sectionKey: "team_details", fieldKey: "manager_phone" }],
  });
  assert.deepEqual(preview.definition.forms[0]?.sections[0]?.fields, ["team_name"]);
  assert.ok(preview.definition.records[0]?.fields.some((field) => field.key === "manager_phone"));
  assert.ok(preview.compatibility.changes.some((change) => change.path.includes("manager_phone")));
});

test("form edits refuse unknown properties, broken conditions and shared-field mutation", () => {
  const candidate = structuredClone(definition);
  candidate.forms.push({ ...structuredClone(candidate.forms[0]!), key: "other_registration" });
  const original = compileNeoApplicationDefinition(candidate);
  const input = { definition: candidate, expectedDigest: original.digestSha256, formKey };
  assert.throws(() => previewNeoFormEdit({
    ...input, operations: [{ kind: "set_required", fieldKey: "manager_phone", required: false }],
  }), { code: "shared_field" });
  assert.throws(() => previewNeoFormEdit({
    ...input, operations: [{ kind: "remove_field", sectionKey: "team_details", fieldKey: "manager_phone", publish: true }],
  }), { code: "invalid_edit" });
  assert.throws(() => previewNeoFormEdit({
    ...input, operations: [
      { kind: "add_field", sectionKey: "team_details", field: { key: "followup", label: "Follow-up", type: "boolean", required: false } },
      { kind: "set_visibility", fieldKey: "followup", condition: { field: "missing", op: "equals", value: true } },
    ],
  }), { code: "dead_reference" });
});

test("deadline and capacity edits compile against the selected form version", () => {
  const input = { definition, expectedDigest: compileNeoApplicationDefinition(definition).digestSha256, formKey };
  const deadline = (closesAt: string) => previewNeoFormEdit({ ...input, operations: [{ kind: "set_deadline", closesAt }] });
  const draft = deadline("2027-01-15T18:00:00Z");
  assert.equal(draft.definition.capacity.registrationClosesAt, "2027-01-15T18:00:00.000Z");
  assert.equal(draft.compatibility.compatible, true);
  assert.ok(draft.compatibility.changes.some((change) => change.path === "capacity.registrationClosesAt"));
  assert.throws(() => deadline("2027-02-30T18:00:00Z"), { code: "invalid_value" });

  const capacity = previewNeoFormEdit({ ...input, operations: [{ kind: "set_capacity", maxApplications: 48 }] });
  assert.equal(capacity.definition.capacity.maxRecords, 48);
  assert.deepEqual(capacity.compatibility.incompatiblePaths, ["capacity"]);
});

test("form editing rejects a condition whose source was removed from the form", () => {
  const input = { definition, expectedDigest: compileNeoApplicationDefinition(definition).digestSha256, formKey };
  assert.throws(() => previewNeoFormEdit({
    ...input, operations: [
      { kind: "set_visibility", fieldKey: "team_name", condition: { field: "manager_phone", op: "exists" } },
      { kind: "remove_field", sectionKey: "team_details", fieldKey: "manager_phone" },
    ],
  }), { code: "invalid_value", path: "$.forms[0].sections.team_details.fields.team_name.visibleWhen" });
});

test("the compiler rejects visibility operators and operands that do not match their source question", () => {
  const input = { definition, expectedDigest: compileNeoApplicationDefinition(definition).digestSha256, formKey };
  for (const condition of [
    { field: "player_age", op: "equals", value: "18" },
    { field: "player_age", op: "in", value: [17, "18"] },
    { field: "player_name", op: "gt", value: 18 },
  ]) {
    assert.throws(() => previewNeoFormEdit({
      ...input, operations: [{ kind: "set_visibility", fieldKey: "player_identifier", condition }],
    }), { code: "invalid_value" });
  }
});
