import assert from "node:assert/strict";
import test from "node:test";

import {
  compileNeoApplicationDefinition,
  NeoApplicationDefinitionError,
} from "../src/neo-core/application-definition";
import {
  NEO_FOOTBALL_COMPETITION_EXAMPLE,
  NEO_TRAINING_ACADEMY_EXAMPLE,
} from "../src/neo-core/application-examples";
import { analyzeNeoApplicationDefinitionCompatibility } from "../src/neo-core/application-lifecycle";

function expectError(code: string, pathIncludes?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof NeoApplicationDefinitionError, `expected NeoApplicationDefinitionError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (pathIncludes) assert.ok(error.path.includes(pathIncludes), `expected error path to include ${pathIncludes}, got ${error.path}`);
    return true;
  };
}

test("a record name must bind to a required text field on the same record", () => {
  const academy = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
  const record = academy.records[0]!;
  for (const key of ["missing", "guardian_phone", "student_identifier"]) {
    record.nameFieldKey = key;
    assert.throws(() => compileNeoApplicationDefinition(academy), expectError("dead_reference", "nameFieldKey"));
  }
  record.nameFieldKey = "student_name";
  record.fields[0]!.required = false;
  assert.throws(() => compileNeoApplicationDefinition(academy), expectError("dead_reference", "nameFieldKey"));
});

for (const mode of ["conditional", "omitted", "repeating"]) {
  test(`academy registration rejects a bound name that is ${mode}`, () => {
    const academy = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    const record = academy.records[0]!;
    const section = academy.forms[0]!.sections[0]!;
    if (mode === "conditional") {
      record.fields[0]!.visibleWhen = { field: "programme", op: "equals", value: "junior" };
    } else {
      section.fields.shift();
      if (mode === "repeating") {
        academy.forms[0]!.sections.push({ key: "people", repeatable: { min: 1, max: 2 }, fields: [record.nameFieldKey!] });
      }
    }
    assert.throws(() => compileNeoApplicationDefinition(academy), expectError("invalid_value", "nameFieldKey"));
    delete record.nameFieldKey;
    assert.doesNotThrow(() => compileNeoApplicationDefinition(academy));
  });
}

function reorderKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reorderKeys);
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(object).reverse()) result[key] = reorderKeys(object[key]);
    return result;
  }
  return value;
}

function cloneFixture<T>(fixture: T): T {
  return JSON.parse(JSON.stringify(fixture)) as T;
}

test("built-in football and academy definitions compile deterministically with generic capacities and payments", () => {
  const football = compileNeoApplicationDefinition(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  const academy = compileNeoApplicationDefinition(NEO_TRAINING_ACADEMY_EXAMPLE);
  assert.equal(football.digestSha256.length, 64);
  assert.equal(academy.digestSha256.length, 64);
  assert.notEqual(football.digestSha256, academy.digestSha256);
  assert.equal(football.definition.capacity.maxRecords, 32);
  assert.deepEqual(football.definition.capacity.participantLimits, [{ key: "players_per_team", recordKey: "team", minPerRecord: 18, maxPerRecord: 18 }]);
  assert.equal(football.definition.capacity.maxAmountMinorUnits, 320_000_000);
  assert.equal(football.definition.payments.rules[0]?.amountMinorUnits, 10_000_000);
  assert.equal(academy.definition.capacity.maxRecords, 200);
  assert.equal(academy.definition.capacity.maxAmountMinorUnits, 3_000_000_000);
  assert.equal(academy.definition.payments.rules[0]?.amountMinorUnits, 15_000_000);
  assert.equal(academy.definition.payments.rules[0]?.instalments?.length, 3);
  assert.ok(academy.definition.payments.rules[0]?.instalments?.every((instalment) => instalment.amountMinorUnits === 5_000_000));

  const reordered = compileNeoApplicationDefinition(reorderKeys(NEO_FOOTBALL_COMPETITION_EXAMPLE));
  assert.equal(reordered.digestSha256, football.digestSha256);
  assert.equal(reordered.canonicalJson, football.canonicalJson);
  const swappedRecords = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
  swappedRecords.roles.reverse();
  assert.equal(compileNeoApplicationDefinition(swappedRecords).digestSha256, academy.digestSha256);
  const underscoreKeys = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  underscoreKeys.records.push(
    { key: "ab", label: "AB", fields: [{ key: "value", label: "Value", type: "text", required: false }] },
    { key: "a_b", label: "A_B", fields: [{ key: "value", label: "Value", type: "text", required: false }] },
  );
  const forward = compileNeoApplicationDefinition(underscoreKeys);
  underscoreKeys.records.reverse();
  const reversed = compileNeoApplicationDefinition(underscoreKeys);
  assert.equal(reversed.digestSha256, forward.digestSha256);
});

test("payment closure compiles only when explicitly configured as a boolean", () => {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  const previous = compileNeoApplicationDefinition(definition);
  assert.ok(!Object.hasOwn(previous.definition.payments, "closeWithRegistration"));
  for (const closeWithRegistration of [true, false]) {
    definition.payments.closeWithRegistration = closeWithRegistration;
    const configured = compileNeoApplicationDefinition(definition);
    assert.equal(configured.definition.payments.closeWithRegistration, closeWithRegistration);
    assert.notEqual(configured.digestSha256, previous.digestSha256);
  }
  assert.throws(() => compileNeoApplicationDefinition({
    ...definition, payments: { ...definition.payments, closeWithRegistration: "true" },
  }), expectError("invalid_type", "payments.closeWithRegistration"));
  delete definition.payments.closeWithRegistration;
  const omitted = compileNeoApplicationDefinition(definition);
  assert.equal(omitted.canonicalJson, previous.canonicalJson);
  assert.equal(omitted.digestSha256, previous.digestSha256);
});

test("participant duplicate policy requires a visible identifier in a programme roster", () => {
  const previous = compileNeoApplicationDefinition(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  const input = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  const form = input.forms[0]!;
  const invalid = expectError("invalid_value", "$.forms[0].duplicateParticipantField");
  for (const key of ["missing", "team_name", "player_name"]) {
    form.duplicateParticipantField = key;
    assert.throws(() => compileNeoApplicationDefinition(input), invalid);
  }
  form.duplicateParticipantField = "player_identifier";
  const compiled = compileNeoApplicationDefinition(input);
  assert.equal(previous.definition.forms[0]?.duplicateParticipantField, undefined);
  assert.equal(compiled.definition.forms[0]?.duplicateParticipantField, "player_identifier");
  assert.deepEqual(analyzeNeoApplicationDefinitionCompatibility(previous.definition, compiled.definition).incompatiblePaths,
    ["forms.team_registration.duplicateParticipantField"]);

  const playerId = input.records[0]!.fields.find(({ key }) => key === "player_identifier")!;
  playerId.required = false;
  assert.throws(() => compileNeoApplicationDefinition(input), invalid);
  playerId.required = true;
  input.capacity.participantLimits = [];
  assert.throws(() => compileNeoApplicationDefinition(input), invalid);
});

test("compiler rejects unknown keys, unsafe expressions, invalid types and dead references", () => {
  const withUnknownKey = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE) as unknown as Record<string, unknown>;
  withUnknownKey.extra = true;
  assert.throws(() => compileNeoApplicationDefinition(withUnknownKey), expectError("unknown_key", "$.extra"));

  const withExpression = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE) as unknown as Record<string, unknown>;
  withExpression.code = "process.exit(0)";
  assert.throws(() => compileNeoApplicationDefinition(withExpression), expectError("unsafe_expression", "$.code"));

  const withTemplate = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withTemplate.identity.description = "Hello {{ user.name }}";
  assert.throws(() => compileNeoApplicationDefinition(withTemplate), expectError("unsafe_expression", "$.identity.description"));

  const withInvalidField = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  (withInvalidField.records[0]!.fields[0] as unknown as Record<string, unknown>).type = "magic";
  assert.throws(() => compileNeoApplicationDefinition(withInvalidField), expectError("invalid_value", "$.records[0].fields[0].type"));

  const withDeadForm = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withDeadForm.forms[0]!.recordKey = "missing";
  assert.throws(() => compileNeoApplicationDefinition(withDeadForm), expectError("dead_reference", "$.forms[0].recordKey"));

  const withDeadPermission = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withDeadPermission.workflow.stages[0]!.transitions[0]!.permission = "not.granted";
  assert.throws(() => compileNeoApplicationDefinition(withDeadPermission), expectError("dead_reference", "permission"));

  const withDeadComponentBinding = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withDeadComponentBinding.pages[0]!.components[1]!.binding!.formKey = "missing";
  assert.throws(() => compileNeoApplicationDefinition(withDeadComponentBinding), expectError("dead_reference", "binding.formKey"));

  const withFunction = { ...cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE), callback: () => true };
  assert.throws(() => compileNeoApplicationDefinition(withFunction), expectError("unsafe_expression", "$.callback"));
  let getterCalls = 0;
  const withGetter = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  Object.defineProperty(withGetter.identity, "name", { enumerable: true, get() { getterCalls += 1; return "Getter"; } });
  assert.throws(() => compileNeoApplicationDefinition(withGetter), expectError("invalid_type", "$.identity.name"));
  assert.equal(getterCalls, 0);
  const withNonFinite = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE) as unknown as Record<string, unknown>;
  withNonFinite.identity = { ...(withNonFinite.identity as Record<string, unknown>), name: Number.NaN };
  assert.throws(() => compileNeoApplicationDefinition(withNonFinite), expectError("invalid_value", "$.identity.name"));
});

test("compiler rejects cycles, repeat/count bounds, invalid instalments and unsupported capabilities", () => {
  const withRecordCycle = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withRecordCycle.records = [
    { key: "alpha", label: "Alpha", fields: [{ key: "beta", label: "Beta", type: "reference", required: false, referenceRecord: "beta" }] },
    { key: "beta", label: "Beta", fields: [{ key: "alpha", label: "Alpha", type: "reference", required: false, referenceRecord: "alpha" }] },
  ];
  assert.throws(() => compileNeoApplicationDefinition(withRecordCycle), expectError("cycle", "$.records"));
  const withSelfReference = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withSelfReference.records[0]!.fields.push({ key: "parent_team", label: "Parent team", type: "reference", required: false, referenceRecord: "team" });
  assert.throws(() => compileNeoApplicationDefinition(withSelfReference), expectError("cycle", "referenceRecord"));

  const withConditionCycle = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withConditionCycle.records[0]!.fields[0]!.visibleWhen = { field: "manager_phone", op: "exists" };
  withConditionCycle.records[0]!.fields[1]!.visibleWhen = { field: "team_name", op: "exists" };
  assert.throws(() => compileNeoApplicationDefinition(withConditionCycle), expectError("cycle", "visibleWhen"));

  const withLargeRepeat = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withLargeRepeat.forms[0]!.sections[1]!.repeatable = { min: 1, max: 101 };
  assert.throws(() => compileNeoApplicationDefinition(withLargeRepeat), expectError("out_of_bounds", "repeatable.max"));

  const withBadInstalments = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
  withBadInstalments.payments.rules[0]!.instalments![0]!.amountMinorUnits = 4_000_000;
  assert.throws(() => compileNeoApplicationDefinition(withBadInstalments), expectError("invalid_value", "instalments"));

  const withUnsupportedCapability = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  (withUnsupportedCapability.capabilities![0] as unknown as Record<string, unknown>).kind = "telepathy";
  assert.throws(() => compileNeoApplicationDefinition(withUnsupportedCapability), expectError("unsupported_capability", "$.capabilities[0].kind"));

  const withDeadBinding = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  withDeadBinding.pages[0]!.components[1]!.binding!.recordKey = "missing";
  assert.throws(() => compileNeoApplicationDefinition(withDeadBinding), expectError("dead_reference", "binding.recordKey"));
  const withUnknownBindingKey = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  (withUnknownBindingKey.pages[0]!.components[1]!.binding as unknown as Record<string, unknown>).extra = true;
  assert.throws(() => compileNeoApplicationDefinition(withUnknownBindingKey), expectError("unknown_key", "binding.extra"));
});
