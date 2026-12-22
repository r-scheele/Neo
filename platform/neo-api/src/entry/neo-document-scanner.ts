import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDocumentScanState, type DocumentScanState, type NeoDocumentInspection } from "../neo-core/document-clearance";

const SCANNER_KILL_GRACE_MS = 100;
const MAX_STDOUT_BYTES = 1024;

export function configuredDocumentScanner(executable?: string): NeoDocumentInspection | undefined {
  if (!executable || !isAbsolute(executable)) return undefined;
  const inspect: NeoDocumentInspection = ({ data }, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) return resolve("timed_out");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [], { detached: true, env: {}, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return resolve("unavailable");
    }
    let stdout = "";
    let bytes = 0;
    let stdinFailed = false;
    let stopping: DocumentScanState | undefined;
    const deadline = setTimeout(() => terminate("timed_out"), 10_000);
    const abort = () => terminate("timed_out");
    signal.addEventListener("abort", abort, { once: true });

    function finish(result: DocumentScanState) {
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
      resolve(result);
    }

    function signalGroup(kind: NodeJS.Signals | 0) {
      if (!child.pid) return false;
      try {
        return process.kill(-child.pid, kind);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        return false;
      }
    }

    function terminate(result: DocumentScanState) {
      if (stopping) return;
      stopping = result;
      try {
        signalGroup("SIGTERM");
      } catch {
        // Still attempt the hard kill if the first signal failed.
      }
      setTimeout(() => {
        try {
          signalGroup("SIGKILL");
          finish(result);
        } catch (error) {
          clearTimeout(deadline);
          signal.removeEventListener("abort", abort);
          reject(error);
        }
      }, SCANNER_KILL_GRACE_MS);
    }

    child.on("error", () => { if (!stopping) terminate("unavailable"); });
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_STDOUT_BYTES) terminate("failed");
      if (!stopping) stdout += chunk.toString();
    });
    child.stdin?.on("error", () => { stdinFailed = true; });
    child.stdin?.end(data);
    child.on("close", (code) => {
      if (stopping) return;
      const verdict = stdout.trim();
      const result = code === 0 && !stdinFailed && isDocumentScanState(verdict) ? verdict : "failed";
      if (result === "timed_out") return terminate(result);
      try {
        if (signalGroup(0)) return terminate(result);
      } catch {
        return terminate(result);
      }
      finish(result);
    });
  });
  inspect.waitsForAbortCleanup = true;
  return inspect;
}
