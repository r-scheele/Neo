import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

type PersonaRole = "buyer" | "seller" | "system" | "all";

type PersonaGroup = {
  id: string;
  label: string;
  roles: Exclude<PersonaRole, "all">[];
  matrixIds: string[];
  testFiles: string[];
};

const MANIFEST_VERSION = "neo-persona-e2e-v1" as const;
const matrixPath = resolve(process.cwd(), "docs/NEO_PERSONA_E2E_TEST_MATRIX.md");

const range = (prefix: "B" | "S" | "X", start: number, end: number): string[] =>
  Array.from({ length: end - start + 1 }, (_, index) => `${prefix}${String(start + index).padStart(2, "0")}`);

const groups: PersonaGroup[] = [
  {
    id: "buyer-discovery",
    label: "Buyer discovery, selection, cart, and resume",
    roles: ["buyer"],
    matrixIds: range("B", 1, 9),
    testFiles: [
      "test/commerce-language.test.ts",
      "test/commerce-conversation-public-reads.test.ts",
      "test/commerce-conversation-buyer-reads.test.ts",
      "test/conversation-response.test.ts",
      "test/whatsapp.test.ts",
    ],
  },
  {
    id: "buyer-checkout",
    label: "Buyer address, quote, checkout, payment, and receipt",
    roles: ["buyer"],
    matrixIds: range("B", 10, 17),
    testFiles: [
      "test/buyer-conversation-actions.test.ts",
      "test/orders.test.ts",
      "test/payments.test.ts",
      "test/shipments.test.ts",
      "test/whatsapp-flow-contracts.test.ts",
      "test/whatsapp-flow-token.test.ts",
      "test/whatsapp.test.ts",
      "test/phase1.e2e.test.ts",
      "test/phase2.e2e.test.ts",
    ],
  },
  {
    id: "buyer-post-purchase",
    label: "Buyer tracking, remedies, reviews, deals, privacy, and support",
    roles: ["buyer"],
    matrixIds: [...range("B", 18, 23), ...range("B", 27, 30)],
    testFiles: [
      "test/buyer-conversation-actions.test.ts",
      "test/group-deals.test.ts",
      "test/orders.test.ts",
      "test/payment-adjustments.test.ts",
      "test/support.test.ts",
      "test/whatsapp.test.ts",
      "test/phase3.e2e.test.ts",
    ],
  },
  {
    id: "buyer-retention",
    label: "Buyer reorder, saved intents, notifications, and post-purchase support",
    roles: ["buyer"],
    matrixIds: range("B", 24, 26),
    testFiles: ["test/retention.test.ts"],
  },
  {
    id: "seller-onboarding-catalogue",
    label: "Seller registration, identity, drafts, publication, and catalogue reads",
    roles: ["seller"],
    matrixIds: range("S", 1, 6),
    testFiles: [
      "test/commerce-conversation-seller-reads.test.ts",
      "test/identity.test.ts",
      "test/nin-verification.test.ts",
      "test/seller-conversation-actions.test.ts",
      "test/whatsapp-flow-contracts.test.ts",
      "test/whatsapp-flow-token.test.ts",
      "test/whatsapp.test.ts",
      "test/phase2.e2e.test.ts",
    ],
  },
  {
    id: "seller-operations",
    label: "Seller attention, orders, fulfilment, dispatch, and completion",
    roles: ["seller"],
    matrixIds: range("S", 7, 13),
    testFiles: [
      "test/commerce-conversation-seller-reads.test.ts",
      "test/seller-conversation-actions.test.ts",
      "test/shipments.test.ts",
      "test/whatsapp.test.ts",
      "test/phase4.e2e.test.ts",
    ],
  },
  {
    id: "seller-money-customers",
    label: "Seller payouts, protected handoffs, customers, follow-up, and web parity",
    roles: ["seller"],
    matrixIds: range("S", 14, 20),
    testFiles: [
      "test/commerce-conversation-seller-reads.test.ts",
      "test/financial-ledger.test.ts",
      "test/financial-reconciliation.test.ts",
      "test/payout-execution.test.ts",
      "test/payout-provider.test.ts",
      "test/payout-verification.test.ts",
      "test/seller-conversation-actions.test.ts",
      "test/whatsapp.test.ts",
      "test/phase4.e2e.test.ts",
    ],
  },
  {
    id: "provider-admin",
    label: "Provider callbacks, queues, reconciliation, isolation, governance, and replay",
    roles: ["system"],
    matrixIds: range("X", 1, 12),
    testFiles: [
      "test/conversation-quality-operations.test.ts",
      "test/conversation-replay.test.ts",
      "test/conversation-review.test.ts",
      "test/durable-queue.test.ts",
      "test/nin-verification.test.ts",
      "test/payment-adjustments.test.ts",
      "test/payments.test.ts",
      "test/payout-execution.test.ts",
      "test/payout-provider.test.ts",
      "test/provider-canary.test.ts",
      "test/provider-certification.test.ts",
      "test/provider-runtime.test.ts",
      "test/security.test.ts",
      "test/shipments.test.ts",
      "test/support.test.ts",
      "test/phase5.e2e.test.ts",
    ],
  },
];

const args = process.argv.slice(2);
const role = optionValue(args, "--role") ?? (args.find((arg) => ["buyer", "seller", "system", "all"].includes(arg)) ?? "all");
if (!isPersonaRole(role)) throw new Error(`Unknown persona role: ${role}. Use buyer, seller, system, or all.`);

const requestedGroup = optionValue(args, "--group");
const reportDir = optionValue(args, "--report-dir");
const listOnly = args.includes("--list");

const matrix = validateMatrix();
const selectedGroups = groups.filter((group) =>
  (!requestedGroup || group.id === requestedGroup) && (role === "all" || group.roles.includes(role)),
);
if (selectedGroups.length === 0) throw new Error(`No persona group matched role=${role}${requestedGroup ? ` group=${requestedGroup}` : ""}.`);

validateSelectedCoverage(selectedGroups, matrix);
const selectedFiles = [...new Set(selectedGroups.flatMap((group) => group.testFiles))].sort();
for (const file of selectedFiles) {
  if (!existsSync(resolve(process.cwd(), file))) throw new Error(`Persona evidence file is missing: ${file}`);
}

printManifest(selectedGroups, selectedFiles);
if (listOnly) process.exit(0);

const ensure = spawnSync("npm", ["run", "db:test:ensure"], { cwd: process.cwd(), env: process.env, stdio: "inherit" });
if (ensure.status !== 0) process.exit(ensure.status ?? 1);

const testEnv = {
  ...process.env,
  NEO_TEST_POSTGRES_URL: process.env.NEO_TEST_POSTGRES_URL
    ?? process.env.POSTGRES_DATABASE_URL
    ?? "postgresql://neo:neo@127.0.0.1:5432/neo_test",
};
const testArgs = [
  "--test",
  "--test-concurrency=1",
  "--import",
  "tsx",
  "--test-reporter=tap",
  ...selectedFiles,
];
const startedAt = new Date();
const result = spawnSync(process.execPath, testArgs, {
  cwd: process.cwd(),
  env: testEnv,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");

const finishedAt = new Date();
const summary = parseTapSummary(result.stdout ?? "");
const report = {
  manifestVersion: MANIFEST_VERSION,
  role,
  groups: selectedGroups.map((group) => ({ id: group.id, label: group.label, matrixIds: group.matrixIds })),
  matrixCoverage: selectedGroups.reduce((total, group) => total + group.matrixIds.length, 0),
  testFiles: selectedFiles,
  tests: summary,
  status: result.status === 0 ? "passed" : "failed",
  startedAt: startedAt.toISOString(),
  finishedAt: finishedAt.toISOString(),
  durationMs: finishedAt.getTime() - startedAt.getTime(),
};

if (reportDir) writeReport(resolve(process.cwd(), reportDir), report);
console.log(`Persona E2E ${report.status}: ${report.matrixCoverage} matrix capabilities, ${summary.pass}/${summary.tests} tests passed.`);
process.exit(result.status ?? 1);

function validateMatrix(): Set<string> {
  if (!existsSync(matrixPath)) throw new Error(`Persona matrix is missing: ${matrixPath}`);
  const source = readFileSync(matrixPath, "utf8");
  const ids = [...source.matchAll(/^\| ([BSX]\d{2}) \|/gm)].map((match) => match[1]!);
  const unique = new Set(ids);
  if (ids.length !== unique.size) throw new Error("Persona matrix contains duplicate capability IDs.");
  for (const expected of [...range("B", 1, 30), ...range("S", 1, 20), ...range("X", 1, 12)]) {
    if (!unique.has(expected)) throw new Error(`Persona matrix is missing capability ${expected}.`);
  }
  return unique;
}

function validateSelectedCoverage(selected: PersonaGroup[], matrix: Set<string>): void {
  const ids = selected.flatMap((group) => group.matrixIds);
  if (ids.length !== new Set(ids).size) throw new Error("Selected persona groups contain duplicate capability IDs.");
  for (const id of ids) {
    if (!matrix.has(id)) throw new Error(`Persona group references unknown matrix capability ${id}.`);
  }
  if (role === "all" && !requestedGroup && ids.length !== matrix.size) {
    throw new Error(`All-persona manifest covers ${ids.length}/${matrix.size} matrix capabilities.`);
  }
}

function printManifest(selected: PersonaGroup[], files: string[]): void {
  console.log(`${MANIFEST_VERSION}: role=${role}, groups=${selected.length}, capabilities=${selected.reduce((total, group) => total + group.matrixIds.length, 0)}, files=${files.length}`);
  for (const group of selected) console.log(`- ${group.id}: ${group.matrixIds.join(", ")} — ${group.label}`);
  if (listOnly) for (const file of files) console.log(`  evidence: ${file}`);
}

function parseTapSummary(output: string): { tests: number; pass: number; fail: number; skipped: number } {
  const number = (label: string): number => Number(output.match(new RegExp(`^# ${label} (\\d+)$`, "m"))?.[1] ?? 0);
  return { tests: number("tests"), pass: number("pass"), fail: number("fail"), skipped: number("skipped") };
}

function writeReport(directory: string, report: Record<string, unknown>): void {
  mkdirSync(directory, { recursive: true });
  const basename = `${MANIFEST_VERSION}-${role}`;
  writeFileSync(resolve(directory, `${basename}.json`), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const groups = report.groups as Array<{ id: string; label: string; matrixIds: string[] }>;
  const tests = report.tests as { tests: number; pass: number; fail: number; skipped: number };
  const markdown = [
    `# Neo Persona E2E Report`,
    "",
    `- Manifest: \`${MANIFEST_VERSION}\``,
    `- Role: \`${role}\``,
    `- Status: **${report.status}**`,
    `- Matrix coverage: ${report.matrixCoverage}`,
    `- Tests: ${tests.pass}/${tests.tests} passed, ${tests.fail} failed, ${tests.skipped} skipped`,
    "",
    "## Groups",
    "",
    ...groups.map((group) => `- **${group.id}:** ${group.label} (${group.matrixIds.join(", ")})`),
    "",
  ].join("\n");
  writeFileSync(resolve(directory, `${basename}.md`), markdown, "utf8");
}

function optionValue(input: string[], name: string): string | undefined {
  const index = input.indexOf(name);
  if (index === -1) return undefined;
  const value = input[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value.`);
  return value;
}

function isPersonaRole(value: string): value is PersonaRole {
  return value === "buyer" || value === "seller" || value === "system" || value === "all";
}
