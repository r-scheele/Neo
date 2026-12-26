import { parseArgs } from "node:util";
import { configuredDocumentScanner } from "../src/entry/neo-document-scanner";
import { checkLegacyNeoDocumentStorage, requestLegacyNeoDocumentCopies, rescanLegacyNeoDocuments } from "../src/neo-core/document-collection";
import { openDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { createReadOnlyUploadStorageFromEnv } from "../src/shared/uploads";

const { positionals: [action, workspaceId, extra], values } = parseArgs({ allowPositionals: true, options: {
  apply: { type: "boolean" }, after: { type: "string" }, "confirmed-lost": { type: "string", multiple: true },
  operator: { type: "string" }, "loss-reason": { type: "string" },
} });
const hasLoss = Boolean(values["confirmed-lost"] || values.operator || values["loss-reason"]);
const confirmedLoss = hasLoss ? {
  documentIds: values["confirmed-lost"] ?? [], operator: values.operator ?? "", reason: values["loss-reason"] ?? "",
} : undefined;
if (process.env.NEO_DOCUMENT_LEGACY_RESCAN !== "1" || !workspaceId || !process.env.DATABASE_URL || extra !== undefined
  || !["check-storage", "scan", "request-copies"].includes(action ?? "")
  || (action !== "request-copies" && (values.apply || values.after)) || (action === "scan" && hasLoss)) {
  throw new Error("Enable the legacy rescan and specify check-storage, scan, or request-copies with a workspace. Only request-copies accepts --apply or --after.");
}
const env = readEnv();
const inspect = configuredDocumentScanner(env.NEO_DOCUMENT_SCANNER_PATH);
if (!inspect) throw new Error("Document inspection is unavailable. Configure an absolute scanner path. No files were scanned.");

const db = openDatabase(env.DATABASE_URL, { dropSchemaOnClose: false });
const controller = new AbortController();
const interrupt = () => controller.abort();
if (action === "scan") {
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.on("SIGHUP", interrupt);
}
try {
  const storage = createReadOnlyUploadStorageFromEnv(env);
  if (action === "check-storage") {
    console.log(JSON.stringify(await checkLegacyNeoDocumentStorage(db, storage, workspaceId, { confirmedLoss })));
  } else if (action === "scan") {
    const result = await rescanLegacyNeoDocuments(db, { storage, inspect }, { workspaceId, signal: controller.signal });
    console.log(JSON.stringify(result));
    if (result.stopped === "scanner_unavailable") console.error("Document inspection is unavailable. Check the executable path, permissions and interpreter before retrying.");
    if (result.stopped || controller.signal.aborted) process.exitCode = 1;
  } else {
    console.log(JSON.stringify(await requestLegacyNeoDocumentCopies(db, storage, {
      workspaceId, apply: values.apply, after: values.after, confirmedLoss,
    })));
  }
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  process.off("SIGHUP", interrupt);
  await db.close();
}
