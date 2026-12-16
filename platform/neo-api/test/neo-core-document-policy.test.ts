import assert from "node:assert/strict";
import test from "node:test";

import { compileNeoApplicationDraft } from "../src/neo-core/application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { compileNeoDocumentPolicy, NeoDocumentPolicyError, projectNeoDocumentRequirements } from "../src/neo-core/document-policy";

function edition() {
  const source = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  source.records[0]!.fields.push(
    { key: "school_letter", label: "School letter", type: "file_upload", required: true,
      allowedMimeTypes: ["application/pdf"], visibleWhen: { field: "programme", op: "equals", value: "junior" } },
    { key: "portrait", label: "Photo", type: "file_upload", required: false, allowedMimeTypes: ["image/jpeg"], maxFileSizeBytes: 8192 },
  );
  source.forms[0]!.sections[0]!.fields.push("school_letter", "portrait");
  return compileNeoApplicationDraft(source).definition;
}

const letter = { recordKey: "student", fieldKey: "school_letter", validityDays: 90, retentionDays: 120, remindBeforeDays: 7 };
const portrait = { recordKey: "student", fieldKey: "portrait", validityDays: 60, retentionDays: 90 };

test("published questions supply the document formats, limits and conditional checklist", () => {
  const def = edition();
  const policy = compileNeoDocumentPolicy(def, [letter, portrait]);
  assert.deepEqual(policy.map(({ fieldKey }) => fieldKey), ["portrait", "school_letter"]);
  const junior = projectNeoDocumentRequirements(def, policy, "student", { programme: "junior" });
  assert.deepEqual(junior.map(({ fieldKey, applicable, required, allowedMimeTypes }) => [fieldKey, applicable, required, allowedMimeTypes]), [
    ["portrait", true, false, ["image/jpeg"]],
    ["school_letter", true, true, ["application/pdf"]],
  ]);
  assert.equal(junior[0]!.maxFileSizeBytes, 8192);
  assert.equal(projectNeoDocumentRequirements(def, policy, "student", { programme: "senior" })[1]!.applicable, false);
});

test("document policy checks ownership of a field and bounds retention and reminders", () => {
  const def = edition();
  for (const rules of [
    [letter, letter],
    [{ ...letter, fieldKey: "student_name" }],
    [{ ...letter, recordKey: "other" }],
    [{ ...letter, retentionDays: 20 }],
    [{ ...letter, remindBeforeDays: 0 }],
    [{ ...letter, remindBeforeDays: 100 }],
    [{ ...letter, allowedMimeTypes: ["text/html"] }],
  ]) {
    assert.throws(() => compileNeoDocumentPolicy(def, rules), NeoDocumentPolicyError);
  }
  def.records[0]!.fields.find(({ key }) => key === "portrait")!.allowedMimeTypes = ["image/svg+xml"];
  assert.throws(() => compileNeoDocumentPolicy(def, [portrait]), NeoDocumentPolicyError);
});

test("a sealed checklist covers every required upload and rejects unsupported repeating uploads", () => {
  const def = edition();
  def.records[0]!.fields.find(({ key }) => key === "portrait")!.required = true;
  assert.throws(() => compileNeoDocumentPolicy(def, [letter]), /each required upload/);
  assert.equal(compileNeoDocumentPolicy(def, [letter, portrait]).length, 2);
  def.forms[0]!.sections[0]!.fields = def.forms[0]!.sections[0]!.fields.filter((field) => field !== "portrait");
  def.forms[0]!.sections.push({ key: "additional_photos", fields: ["portrait"], repeatable: { min: 1, max: 4 } });
  assert.throws(() => compileNeoDocumentPolicy(def, [letter, portrait]), /outside repeating rows/);
});

test("football and education consultant checklists use the same published configuration", () => {
  const football = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  football.records[0]!.fields.push({
    key: "club_letter", label: "Club letter", type: "file_upload", required: false, allowedMimeTypes: ["application/pdf"],
  });
  football.forms[0]!.sections[0]!.fields.push("club_letter");
  const consultant = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  consultant.identity = { name: "Education Applications", type: "programme", slug: "education-applications", description: "Consultant document intake" };
  consultant.records[0]!.fields.push({
    key: "transcript", label: "Academic transcript", type: "file_upload", required: true, allowedMimeTypes: ["application/pdf"],
  });
  consultant.forms[0]!.sections[0]!.fields.push("transcript");
  for (const [source, recordKey, fieldKey, expected] of [
    [football, "team", "club_letter", ["Club letter", false]],
    [consultant, "student", "transcript", ["Academic transcript", true]],
  ] as const) {
    const definition = compileNeoApplicationDraft(source).definition;
    const policy = compileNeoDocumentPolicy(definition, [{ recordKey, fieldKey, validityDays: 60, retentionDays: 90 }]);
    const [requirement] = projectNeoDocumentRequirements(definition, policy, recordKey, {});
    assert.deepEqual([requirement?.label, requirement?.required], expected);
    assert.equal(requirement?.applicable, true);
  }
});
