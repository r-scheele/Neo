import { configuredDocumentScanner } from "../src/entry/neo-document-scanner";
import { rescanLegacyNeoDocuments } from "../src/neo-core/document-collection";
import { openDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { createUploadStorageFromEnv } from "../src/shared/uploads";

const [workspaceId] = process.argv.slice(2);
if (process.env.NEO_DOCUMENT_LEGACY_RESCAN !== "1" || !workspaceId || !process.env.DATABASE_URL) {
  throw new Error("Configure the database and set NEO_DOCUMENT_LEGACY_RESCAN=1 for one explicit workspace batch.");
}
const env = readEnv();
const inspect = configuredDocumentScanner(env.NEO_DOCUMENT_SCANNER_PATH);
if (!inspect) throw new Error("Document inspection is unavailable. No files were scanned.");

const db = openDatabase(env.DATABASE_URL);
try {
  const result = await rescanLegacyNeoDocuments(db, { storage: createUploadStorageFromEnv(env), inspect }, { workspaceId });
  console.log(JSON.stringify(result));
} finally {
  await db.close();
}
