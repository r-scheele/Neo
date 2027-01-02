import { spawn } from "node:child_process";
import { once } from "node:events";

import { createUser } from "../src/commerce/commerce";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { sealNeoDocumentPolicy } from "../src/neo-core/document-collection";
import { createProgrammeInstance, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, type AppDatabase, testPostgresDatabaseUrl } from "../src/shared/db";

const documentPort = process.env.NEO_TEST_DOCUMENT_PORT ?? "9447";
export const documentOrigin = `http://127.0.0.1:${documentPort}`;
export const documentDatabase = testPostgresDatabaseUrl();
export const syntheticPdf = Buffer.from("%PDF-1.7\nSynthetic school letter for Neo tests.\n%%EOF\n");
export const syntheticReplacement = Buffer.from("%PDF-1.7\nSynthetic replacement school letter.\n%%EOF\n");
export const secret = "synthetic-public-registration-session-key";

export async function startSyntheticDocumentServer(schema: string, privateUploads: string, scannerPath?: string) {
  const databaseUrl = new URL(documentDatabase);
  // The caller owns this disposable schema across multiple normal server starts. Under the test
  // runner it lives in its own database, so ask which one before building the server's URL.
  const owner = openDatabase(documentDatabase, { schema, dropSchemaOnClose: false });
  try { databaseUrl.pathname = `/${(await owner.queryOne<{ name: string }>("SELECT current_database() AS name"))!.name}`; }
  finally { await owner.close(); }
  databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
  const child = spawn(process.execPath, ["--import", "tsx", "src/entry/dev-server.ts"], {
    env: {
      APP_ENV: "test", APP_URL: documentOrigin, AUTH_SESSION_SECRET: secret, PROCESS_ROLE: "web",
      HOST: "127.0.0.1", PORT: documentPort, DATABASE_URL: databaseUrl.toString(),
      PRIVATE_UPLOAD_DIR: privateUploads, MOCK_WHATSAPP_PROVIDER: "true", MOCK_PAYMENT_PROVIDER: "true",
      MOCK_LOGISTICS_PROVIDER: "true", MOCK_AI_PROVIDER: "true", MOCK_IDENTITY_PROVIDER: "true",
      MOCK_NIN_PROVIDER: "true", MOCK_UPLOAD_PROVIDER: "true",
      ...(scannerPath && { NEO_DOCUMENT_SCANNER_PATH: scannerPath }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Synthetic server startup timed out.")), 20_000);
      function collect() {
        if (!output.includes(`Neo running at ${documentOrigin}`)) return;
        clearTimeout(timeout);
        resolve();
      }
      child.stdout.on("data", collect);
      void closed.then(() => {
        clearTimeout(timeout);
        reject(new Error(output));
      }, reject);
    });
  } catch (error) {
    child.kill();
    await closed;
    throw new Error(output, { cause: error });
  }
  return async () => {
    child.kill();
    const [code] = await closed;
    if (code !== 0) throw new Error(output);
  };
}

export async function seedPublicDocumentRegistration(db: AppDatabase, phoneNumber = "+2348014700148") {
  const owner = await createUser(db, { phoneNumber, name: "Admissions Lead", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Training Academy", environment: "test" });
  const actor = { workspaceId: workspace.id, actorUserId: owner.id };
  const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  definition.records[0]!.fields.push(
    { key: "school_letter", label: "School letter", type: "file_upload", required: true, allowedMimeTypes: ["application/pdf"] },
    { key: "supporting_letter", label: "Supporting letter", type: "file_upload", required: false, allowedMimeTypes: ["application/pdf"] },
    {
      key: "junior_letter", label: "Junior letter", type: "file_upload", required: false, allowedMimeTypes: ["application/pdf"],
      visibleWhen: { field: "programme", op: "equals", value: "junior" },
    },
  );
  definition.forms[0]!.sections[0]!.fields.push("school_letter", "supporting_letter", "junior_letter");
  const draft = await createNeoApplicationDraft(db, { ...actor, key: "academy", name: "Training Academy", definition });
  const application = { ...actor, definitionId: draft.id };
  const preview = await previewNeoApplicationDefinition(db, application);
  const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
  await sealNeoDocumentPolicy(db, { ...actor, versionId: published.version.id,
    rules: ["school_letter", "supporting_letter", "junior_letter"].map((fieldKey) =>
      ({ recordKey: "student", fieldKey, validityDays: 90, retentionDays: 120 })),
  });
  const instance = await createProgrammeInstance(db, { ...application, key: "intake", name: "Intake" });
  const programme = { ...actor, instanceId: instance.id };
  await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });

  async function join(allowUpload: boolean) {
    const link = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: instance.id,
      capabilities: allowUpload ? ["form.submit", "document.upload"] : ["form.submit"],
      expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    });
    return `/register/${actor.workspaceId}/${instance.id}/join?${new URLSearchParams({
      token: link.token, page: "enrolment", form: "student_registration",
    })}`;
  }
  return { actor, programme, join, versionId: published.version.id };
}
