import assert from "node:assert/strict";
import test from "node:test";

import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { projectNeoForm, validateNeoFormAnswers } from "../src/neo-core/form-validation";

const definition = NEO_FOOTBALL_COMPETITION_EXAMPLE;
const formKey = "team_registration";
const team_details = { team_name: "Abuja Stars", manager_phone: "+2348012345678" };
const player = { player_name: "Ade Okafor", player_age: 19, player_identifier: "NEO-FB-00001" };

test("the football preview and validator use the published price and exactly eighteen players", () => {
  const form = projectNeoForm(definition, formKey);
  assert.equal(form.payments.rules[0]?.amountMinorUnits, 10_000_000);
  assert.deepEqual(form.sections[1]?.repeatable, { min: 18, max: 18 });
  const players = Array.from({ length: 18 }, (_, index) => ({ ...player, player_identifier: `NEO-FB-${10000 + index}` }));
  const submit = (roster: typeof players) => validateNeoFormAnswers({ definition, formKey, mode: "submit", answers: { team_details, players: roster } });
  assert.equal(submit(players).players.length, 18);
  assert.throws(() => submit(players.slice(1)), { path: "players" });
  assert.throws(() => submit([...players, player]), { path: "players" });
  assert.throws(() => submit([{ ...player, player_age: 2 }, ...players.slice(1)]), { path: "players[0]" });
  const draft = validateNeoFormAnswers({ definition, formKey, mode: "draft", answers: { players: [player] } });
  assert.equal(draft.players.length, 1);
});

test("conditions use visible typed values and scope repeating answers to their own row", () => {
  const editable = structuredClone(definition);
  const record = editable.records[0]!;
  record.fields.push({
    key: "guardian", label: "Guardian", type: "text", required: true,
    visibleWhen: { field: "player_age", op: "lt", value: 18 },
  });
  editable.forms[0]!.sections[1]!.fields.push("guardian");
  const check = (players: unknown[]) => validateNeoFormAnswers({
    definition: editable, formKey, mode: "draft", answers: { team_details, players },
  });
  assert.equal(check([{ ...player, player_age: 17, guardian: "Parent" }, player]).players.length, 2);
  assert.throws(() => check([{ ...player, guardian: "Hidden value" }]), { path: "players[0].guardian" });
  assert.throws(() => check([{ ...player, player_age: "17", guardian: "Unvalidated input" }]), { path: "players[0]" });
  assert.throws(() => check([{ ...player, team_name: "Unknown" }]), { path: "players[0]" });
});

test("form steps, accent color and capture fields are preserved in the compiled rendering schema", () => {
  const editable = structuredClone(definition);
  const registration = editable.forms[0]!;
  registration.accentColor = "#AE0048";
  registration.sections[1]!.step = 2;
  const fields = editable.records[0]!.fields;
  fields.push(
    { key: "portrait", label: "Player photo", type: "file_upload", required: false, uploadCapture: "image", allowedMimeTypes: ["image/jpeg"] },
    { key: "signature", label: "Manager signature", type: "file_upload", required: false, uploadCapture: "signature", allowedMimeTypes: ["image/png"] },
  );
  registration.sections[0]!.fields.push("signature");
  registration.sections[1]!.fields.push("portrait");
  const schema = projectNeoForm(editable, formKey);
  assert.equal(schema.accentColor, "#ae0048");
  assert.deepEqual(schema.steps, [{ step: 1, sectionKeys: ["team_details"] }, { step: 2, sectionKeys: ["players"] }]);
  assert.equal(schema.sections[0]?.fields.find(({ key }) => key === "signature")?.uploadCapture, "signature");

  const verifiedUploads = new Map([
    ["sig-1", { name: "signature.png", mimeType: "image/png", sizeBytes: 300 }],
    ["photo-1", { name: "portrait.jpeg", mimeType: "image/jpeg", sizeBytes: 1200 }],
  ]);
  const validate = (signature: string) => validateNeoFormAnswers({
    definition: editable, formKey, mode: "draft", verifiedUploads,
    answers: { team_details: { ...team_details, signature }, players: [{ ...player, portrait: "photo-1" }] },
  });
  assert.equal((validate("sig-1").team_details as Record<string, unknown>).signature, "sig-1");
  assert.throws(() => validate("photo-1"), { path: "team_details" });
  assert.throws(() => validate("another-submissions-upload"), { path: "team_details.signature" });
  registration.sections[1]!.step = 3;
  assert.throws(() => projectNeoForm(editable, formKey), { code: "invalid_value" });
});

test("calculated amounts use validated answers in the same row and cannot be supplied by the caller", () => {
  const editable = structuredClone(definition);
  editable.records[0]!.fields.push(
    { key: "first_score", label: "First score", type: "number", required: false },
    { key: "second_score", label: "Second score", type: "number", required: false },
    { key: "total_score", label: "Total score", type: "number", required: false, calculateSumOf: ["first_score", "second_score"], max: 20 },
  );
  editable.forms[0]!.sections[1]!.fields.push("first_score", "second_score", "total_score");
  const validate = (values: unknown[]) => validateNeoFormAnswers({
    definition: editable, formKey, mode: "draft",
    answers: { team_details, players: values },
  }).players as Record<string, unknown>[];
  const scores = validate([{ ...player, first_score: 3, second_score: 6 }, { ...player, second_score: 3 }]);
  assert.equal(scores[0]!.total_score, 9);
  assert.equal(Object.hasOwn(scores[1]!, "total_score"), false);
  assert.throws(() => validate([{ ...player, total_score: 9 }]), { path: "players[0].total_score" });
  assert.throws(() => validate([{ ...player, first_score: 10, second_score: 11 }]), { path: "players[0].total_score" });
  assert.throws(() => validate([{ ...player, first_score: "10", second_score: 1 }]), { path: "players[0]" });

  editable.records[0]!.fields.find(({ key }) => key === "total_score")!.calculateSumOf = ["total_score"];
  assert.throws(() => projectNeoForm(editable, formKey), { code: "invalid_value" });
});
