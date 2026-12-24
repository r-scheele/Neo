import assert from "node:assert/strict";
import test from "node:test";

import { neoTaskNominalAt, normaliseNeoTaskWakeRule, resolveNeoTaskWallTime } from "../src/neo-core/task-wake-rules";

test("Lagos weekdays and DST gap and overlap examples resolve to their documented instants", () => {
  const examples = [
    ["2027-06-07T09:00", "Africa/Lagos", "2027-06-07T08:00:00.000Z"],
    ["2027-03-14T02:30", "America/New_York", "2027-03-14T07:00:00.000Z"],
    ["2027-11-07T01:30", "America/New_York", "2027-11-07T05:30:00.000Z"],
    ["2025-10-05T02:15", "Australia/Lord_Howe", "2025-10-04T15:30:00.000Z"],
    ["2025-04-06T01:45", "Australia/Lord_Howe", "2025-04-05T14:45:00.000Z"],
    ["2025-03-09T00:20", "America/Havana", "2025-03-09T05:00:00.000Z"],
    ["2011-12-30T12:00", "Pacific/Apia", "2011-12-30T10:00:00.000Z"],
  ] as const;
  for (const [local, zone, instant] of examples) assert.equal(resolveNeoTaskWallTime(local, zone), instant, `${zone} ${local}`);
  assert.equal(resolveNeoTaskWallTime("2027-06-07T09:00"), examples[0][2]);
});

test("wall-clock recurrence preserves its anchor and cadence and rejects unbounded or invalid rules", () => {
  const normalise = normaliseNeoTaskWakeRule;
  const rule = normalise({ kind: "weekly", local: "2027-03-07T02:30", zone: "America/New_York",
    maxOccurrences: 5, endsAt: "2027-03-28T06:30:00Z" });
  assert.deepEqual([0, 1, 2, 3].map((index) => neoTaskNominalAt(rule, index, "")), [
    "2027-03-07T07:30:00.000Z", "2027-03-14T07:00:00.000Z", "2027-03-21T06:30:00.000Z", undefined,
  ]);
  const watch = { kind: "continuous", at: "2026-01-01T00:00:00Z", cadenceMinutes: 15,
    maxOccurrences: 2, endsAt: "2026-01-01T01:00:00Z" } as const;
  assert.equal(neoTaskNominalAt(normalise(watch), 1, ""), "2026-01-01T00:15:00.000Z");
  assert.equal(neoTaskNominalAt(normalise(watch), 2, ""), undefined);
  assert.throws(() => normalise({ ...watch, cadenceMinutes: 1 }), /cadence/);
  assert.throws(() => normalise({ ...watch, maxOccurrences: 367 }), /limits/);
  assert.throws(() => normalise({ ...watch, zone: "+01:00" }), /IANA/);
  assert.throws(() => normalise({ kind: "scheduled", local: "2026-02-30T09:00" }), /local task wake time/);
});
