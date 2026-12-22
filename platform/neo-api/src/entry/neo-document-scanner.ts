import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDocumentScanState, type NeoDocumentInspection } from "../neo-core/document-clearance";

export function configuredDocumentScanner(executable?: string): NeoDocumentInspection | undefined {
  if (!executable || !isAbsolute(executable)) return undefined;
  return ({ data }, signal) => new Promise((resolve) => {
    let stdinFailed = false;
    const child = execFile(executable, [], { signal, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1024, env: {} }, (error, stdout) => {
      if (!child.pid) return resolve("unavailable");
      if (signal.aborted) return resolve("timed_out");
      if (error || stdinFailed) return resolve("failed");
      const verdict = stdout.trim();
      resolve(isDocumentScanState(verdict) ? verdict : "failed");
    });
    child.stdin?.on("error", () => { stdinFailed = true; });
    child.stdin?.end(data);
  });
}
