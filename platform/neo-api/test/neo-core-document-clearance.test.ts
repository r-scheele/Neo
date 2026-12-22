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

test("the executable scanner reports launch failure and stops when its scan is aborted", async (t) => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { configuredDocumentScanner } = await import("../src/entry/neo-document-scanner");
  const dir = await mkdtemp(join(tmpdir(), "neo-512-scanner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = { contentType: "application/pdf", fileName: "synthetic.pdf", data: Buffer.from("%PDF-1.7\nSynthetic file") };
  assert.equal(await inspectDocument(file, configuredDocumentScanner(join(dir, "missing"))!), "unavailable");
  const executable = join(dir, "synthetic-scanner");
  const pidFile = join(dir, "pid");
  await writeFile(executable, `#!/bin/sh\n/bin/cat >/dev/null\nprintf '%s' "$$" > '${pidFile}'\nexec /bin/sleep 30\n`, { mode: 0o700 });
  const controller = new AbortController();
  const scanning = configuredDocumentScanner(executable)!(file, controller.signal);
  let pid = 0;
  try {
    const deadline = Date.now() + 2_000;
    while (!pid && Date.now() < deadline) {
      pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (!pid) await delay(10);
    }
    assert.ok(pid, "The synthetic scanner started");
  } finally {
    controller.abort();
  }
  assert.equal(await scanning, "timed_out");
  const deadline = Date.now() + 2_000;
  while (true) {
    try { process.kill(pid, 0); } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      break;
    }
    assert.ok(Date.now() < deadline, "The aborted scanner process exited");
    await delay(10);
  }
});
