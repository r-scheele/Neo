import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const nonMessageCommands = new Set([
  "NEO_BROWSER_STEP", "NEO_PROCEDURE_STEP", "NEO_SCHEDULED_COMMAND",
  "payment_initialize", "payment_refund", "payout_transfer", "logistics_quote", "logistics_book",
]);
const sendMethods = new Set(["sendMessage", "prepareMessageSend"]);
const sendFunctions = new Set(["sendWhatsAppMessage", "notificationWhatsAppProvider"]);

function senderCalls(source: ts.SourceFile): string[] {
  const trackedNames = new Map([["enqueueOutboxCommand", "enqueueOutboxCommand"], ...[...sendFunctions].map((name) => [name, name] as const)]);
  const calls: string[] = [];

  function visit(node: ts.Node) {
    if (ts.isImportSpecifier(node) && node.propertyName) {
      const original = trackedNames.get(node.propertyName.text);
      if (original) trackedNames.set(node.name.text, original);
    }
    const method = ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text
        : undefined;
    if (method && sendMethods.has(method)) calls.push(`${functionScope(node)} ${method}`);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = trackedNames.get(node.expression.text);
      if (name && (name !== "enqueueOutboxCommand" || canEnqueueMessage(node.arguments[1]))) {
        calls.push(`${functionScope(node)} ${name}`);
      }
    }
    node.forEachChild(visit);
  }

  visit(source);
  return calls;
}

function canEnqueueMessage(command: ts.Expression | undefined): boolean {
  if (!command || !ts.isObjectLiteralExpression(command)) return true;
  const field = command.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText() === "commandType");
  if (!field || !ts.isPropertyAssignment(field)) return true;
  if (ts.isStringLiteral(field.initializer)) return !nonMessageCommands.has(field.initializer.text);
  return !nonMessageCommands.has(field.initializer.getText());
}

function functionScope(node: ts.Node): string {
  const scope: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) {
      if (parent.name) scope.unshift(parent.name.getText());
    } else if (ts.isArrowFunction(parent) && (ts.isPropertyAssignment(parent.parent) || ts.isVariableDeclaration(parent.parent))) {
      scope.unshift(parent.parent.name.getText());
    }
  }
  return scope.join(".") || "<module>";
}

function findSenders(): Record<string, string[]> {
  const config = join(root, "platform/neo-api/tsconfig.json");
  const api = new API({ cwd: root });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    assert.ok(project, "Neo API project is required for the sender inventory");
    const found: Record<string, string[]> = {};
    for (const file of [...project.rootFiles].sort()) {
      const name = relative(root, file);
      if (!/^(platform\/neo-api\/src|whatsapp\/[^/]+\/src)\//.test(name)) continue;
      const source = project.program.getSourceFile(file);
      assert.ok(source, name);
      const calls = senderCalls(source);
      if (calls.length) found[name] = calls.sort();
    }
    return found;
  } finally {
    api.close();
  }
}

test("outbound sender call sites match the guarded paths and reviewed legacy inventory", () => {
  const legacy = JSON.parse(readFileSync(new URL("fixtures/security-outbound-legacy.json", import.meta.url), "utf8")) as
    Record<string, { owner: string; calls: string[] }>;
  const expected: Record<string, string[]> = {};
  for (const [path, { owner, calls }] of Object.entries(legacy)) {
    assert.match(owner, /#\d+|owner needed/, path);
    expected[path] = calls;
  }
  for (const [path, call] of [
    ["platform/neo-api/src/homes/homes-matching.ts", "enqueueHomesIntroductionNotifications enqueueOutboxCommand"],
    ["whatsapp/neo-homes/src/homes-notifications.ts", "deliverIntroductionNotification sendMessage"],
  ]) {
    expected[path] = [...(expected[path] ?? []), call].sort();
  }
  assert.deepEqual(findSenders(), expected, "Route new message sends through the disclosure guard and record the reviewed call site.");
});
