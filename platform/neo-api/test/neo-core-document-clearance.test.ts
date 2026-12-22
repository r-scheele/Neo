import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectDocument, type DocumentScanState, type NeoDocumentInspection } from "../src/neo-core/document-clearance";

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

test("the executable scanner reports launch failure and kills a stubborn process group", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { configuredDocumentScanner } = await import("../src/entry/neo-document-scanner");
  const dir = await mkdtemp(join(tmpdir(), "neo-512-scanner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = { contentType: "application/pdf", fileName: "synthetic.pdf", data: Buffer.from("%PDF-1.7\nSynthetic file") };
  assert.equal(await inspectDocument(file, configuredDocumentScanner(join(dir, "missing"))!), "unavailable");
  await t.test("a scanner that closes stdin cannot clear an incomplete input", async () => {
    const executable = join(dir, "unread-input");
    await writeFile(executable, "#!/bin/sh\nexec 0<&-\nprintf 'accepted\\n'\n", { mode: 0o700 });
    const unreadInput = { ...file, data: Buffer.alloc(2 * 1024 * 1024, 0x20) };
    assert.equal(await inspectDocument(unreadInput, configuredDocumentScanner(executable)!), "failed");
  });

  const cases = {
    abort: "abort escalates past ignored SIGTERM",
    timeout: "timeout kills the wrapper and its child",
    reported: "a reported timeout also kills the scanner's child",
    normal: "a normal scanner exit still kills its child",
  };
  for (const mode of ["abort", "timeout", "reported", "normal"] as const) {
    await t.test(cases[mode], async () => {
      const executable = join(dir, mode);
      const pidFile = executable + ".pid";
      const release = executable + ".release";
      const wrapper = mode !== "abort";
      const verdict = mode === "normal" ? "accepted" : "timed_out";
      const done = mode === "reported" || mode === "normal"
        ? `while [ ! -f '${release}' ]; do /bin/sleep 0.01; done\nprintf '${verdict}\n'\n`
        : "wait\n";
      const run = wrapper
        ? `/bin/sleep 30 >/dev/null 2>&1 &\nprintf '%s %s' "$$" "$!" > '${pidFile}'\n${done}`
        : `printf '%s' "$$" > '${pidFile}'\nexec /bin/sleep 30\n`;
      await writeFile(executable, `#!/bin/sh\ntrap '' TERM\n/bin/cat >/dev/null\n${run}`, { mode: 0o700 });
      const controller = new AbortController();
      const scanner = configuredDocumentScanner(executable)!;
      const start = Date.now();
      const scanning = scanner(file, controller.signal);
      let pids: string[] = [];
      const running = (pid: string) => {
        try {
          return !execFileSync("/bin/ps", ["-o", "stat=", "-p", pid], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
            .trim().startsWith("Z");
        } catch { return false; }
      };
      try {
        while (!pids.length && Date.now() - start < 15_000) {
          const recorded = await readFile(pidFile, "utf8").catch(() => "");
          const ready = recorded.match(/^\d+(?: \d+)?$/)?.[0].split(" ");
          if (ready?.length === (wrapper ? 2 : 1)) pids = ready;
          else await delay(20);
        }
        assert.equal(pids.length, wrapper ? 2 : 1);
        assert.ok(pids.every(running), "The synthetic processes were running");
        const cancellation = Date.now();
        if (mode === "abort") controller.abort();
        if (mode === "reported" || mode === "normal") await writeFile(release, "");
        let inspection = scanning;
        const timeout = 500;
        if (mode === "timeout") {
          // Arm the timeout only after the actual scanner has read stdin and reported both PIDs.
          const runningScanner: NeoDocumentInspection = (_file, signal) => {
            signal.addEventListener("abort", () => controller.abort(), { once: true });
            return scanning;
          };
          runningScanner.waitsForAbortCleanup = scanner.waitsForAbortCleanup;
          inspection = inspectDocument(file, runningScanner, timeout);
        }
        assert.equal(await Promise.race([inspection, delay(5_000, "scanner survived", { ref: false })]), verdict);
        if (mode === "timeout") assert.ok(Date.now() - cancellation >= timeout + 75, "Timeout waits for the hard kill");
        if (mode === "reported") assert.ok(Date.now() - cancellation >= 75, "Reported timeout also waits for the hard kill");
        const stopped = Date.now();
        while (pids.some(running) && Date.now() - stopped < 3_000) await delay(20);
        assert.ok(pids.every((pid) => !running(pid)), "The entire scanner process group stopped");
      } finally {
        controller.abort();
        if (pids[0] && pids.some(running)) {
          try { process.kill(-Number(pids[0]), "SIGKILL"); } catch { /* Already gone. */ }
        }
      }
    });
  }
});
