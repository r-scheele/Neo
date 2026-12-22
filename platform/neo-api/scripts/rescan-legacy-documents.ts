import { configuredDocumentScanner } from "../src/entry/neo-document-scanner";
import { checkLegacyNeoDocumentStorage, requestLegacyNeoDocumentCopies, rescanLegacyNeoDocuments } from "../src/neo-core/document-collection";
import { openDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { createReadOnlyUploadStorageFromEnv } from "../src/shared/uploads";

const [action, workspaceId, apply, extra] = process.argv.slice(2);
if (process.env.NEO_DOCUMENT_LEGACY_RESCAN !== "1" || !workspaceId || !process.env.DATABASE_URL
  || !["check-storage", "scan", "request-copies"].includes(action ?? "")
  || (apply !== undefined && (action !== "request-copies" || apply !== "--apply")) || extra !== undefined) {
  throw new Error("Enable the legacy rescan and specify check-storage, scan, or request-copies with a workspace. Only request-copies accepts --apply.");
}
const env = readEnv();
const inspect = configuredDocumentScanner(env.NEO_DOCUMENT_SCANNER_PATH);
if (!inspect) throw new Error("Document inspection is unavailable. No files were scanned.");

const db = openDatabase(env.DATABASE_URL);
try {
  const storage = createReadOnlyUploadStorageFromEnv(env);
  if (action === "check-storage") {
    await checkLegacyNeoDocumentStorage(db, storage, workspaceId);
    console.log("Document storage verified.");
  } else if (action === "scan") {
    const result = await rescanLegacyNeoDocuments(db, { storage, inspect }, { workspaceId });
    console.log(JSON.stringify(result));
    if (result.stopped) process.exitCode = 1;
  } else {
    console.log(JSON.stringify(await requestLegacyNeoDocumentCopies(db, storage, { workspaceId, apply: apply === "--apply" })));
  }
} finally {
  await db.close();
}
