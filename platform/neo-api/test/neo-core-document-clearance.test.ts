import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectDocument, type DocumentScanState } from "../src/neo-core/document-clearance";

test("a late synthetic scanner result stays timed out", async () => {
  const data = Buffer.from("%PDF-1.7\nSynthetic document");
  const file = { contentType: "application/pdf", fileName: "synthetic.pdf", data };
  let finish!: (result: DocumentScanState) => void;
  let observedSignal: AbortSignal | undefined;
  const result = inspectDocument(file, async (copy, signal) => {
    observedSignal = signal;
    copy.data.fill(0);
    return new Promise((resolve) => { finish = resolve; });
  }, 10);
  assert.equal(await result, "timed_out");
  assert.equal(observedSignal?.aborted, true);
  finish("accepted");
  assert.equal(await result, "timed_out");
  assert.match(data.toString(), /Synthetic document/);
});
