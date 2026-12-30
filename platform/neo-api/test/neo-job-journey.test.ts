import assert from "node:assert/strict";
import test from "node:test";

import { FAILURES, MONTH, runJobJourney } from "../scripts/benchmark-job-journey";

test("discovered openings are matched, applied for and receipted through both slices", {
  skip: process.env.NEO_BROWSER_FIXTURE_EVIDENCE ? false : "Set NEO_BROWSER_FIXTURE_EVIDENCE to run the Chromium fixture.",
}, async () => {
  // One day with enough failed attempts to take every failure route once.
  const { summary, ledger } = await runJobJourney({ ...MONTH, days: 1, confirmedPerDay: 2, failedPerDay: FAILURES.length });
  assert.equal(summary.confirmed, 2);
  assert.equal(summary.confirmedAfterLostReply, 1);
  assert.equal(summary.failedOrInterrupted, FAILURES.length);
  assert.deepEqual(summary.failures, Object.fromEntries(FAILURES.map((failure) => [failure, 1])));
  assert.equal(summary.duplicatesRefused, 1);
  assert.equal(summary.searchResults, 50);
  assert.equal(summary.detailReads, 20);
  assert.equal(new Set(ledger.map(({ sourceOperationId }) => sourceOperationId)).size, ledger.length);
  assert.ok(ledger.every(({ sourceOperationId }) => /^bench-job-monthly-v1:d01:[a-z]+:\d+$/.test(sourceOperationId)));
});
