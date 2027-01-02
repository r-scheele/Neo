import "./support/block-network";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/unstable/ast";
import { API, SymbolFlags, type Checker, type Symbol } from "typescript/unstable/sync";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const nonMessageCommands = new Set([
  "neo_browser_step", "neo_procedure_step", "neo_scheduled_action",
  "payment_initialize", "payment_refund", "payout_transfer", "logistics_quote", "logistics_book",
]);
const sendMethods = new Set(["sendMessage", "prepareMessageSend"]);
const boundaries: Record<string, string> = {
  enqueueOutboxCommand: "/platform/neo-api/src/shared/durable-queue.ts",
  enqueueOutboxCommands: "/platform/neo-api/src/shared/durable-queue.ts",
  enqueueTenantScopedOutboxCommand: "/platform/neo-api/src/neo-core/tenant-isolation.ts",
  sendWhatsAppMessage: "/whatsapp/neo-commerce/src/commerce-conversation.ts",
  notificationWhatsAppProvider: "/platform/neo-api/src/entry/web.ts",
  send: "/platform/neo-api/src/homes/mobile-privacy-notifications/notifications.ts",
};

function senderCalls(source: ts.SourceFile, checker: Checker): string[] {
  const calls: string[] = [];
  const candidates: Array<{ node: ts.Node; reference: ts.Node }> = [];
  const add = (node: ts.Node, name: string) => calls.push(`${functionScope(node)} ${name}`);

  function track(node: ts.Node, reference: ts.Node) {
    if (ts.isPropertyAccessExpression(reference)) candidates.push({ node, reference: reference.name });
    else if (ts.isIdentifier(reference)) candidates.push({ node, reference });
  }

  function visit(node: ts.Node) {
    const method = ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text
        : ts.isBindingElement(node) ? (node.propertyName ?? node.name)?.getText() ?? ""
          : undefined;
    if (method && sendMethods.has(method)) add(node, method);
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const path = node.arguments[0];
        const module = path && ts.isStringLiteral(path) ? checker.getSymbolAtLocation(path) : undefined;
        if (!module || (checker.getExportsOfModule(module) ?? []).some((item) => resolveBoundary(item, checker))) add(node, "dynamicImport");
      } else if (ts.isElementAccessExpression(node.expression) && ts.isStringLiteral(node.expression.argumentExpression)) {
        const type = checker.getTypeAtLocation(node.expression.expression);
        const symbol = type && checker.getPropertyOfType(type, node.expression.argumentExpression.text);
        const name = resolveBoundary(symbol, checker);
        if (name) add(node, name);
      } else {
        track(node, node.expression);
      }
    }
    if (ts.isExportSpecifier(node) && !node.isTypeOnly) track(node, node.name);
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier
        && (!node.exportClause || ts.isNamespaceExport(node.exportClause))) {
      const module = checker.getSymbolAtLocation(node.moduleSpecifier);
      if (module && (checker.getExportsOfModule(module) ?? []).some((item) => resolveBoundary(item, checker))) add(node, "senderReExport");
    }
    if (ts.isCallExpression(node)) for (const argument of node.arguments) track(argument, argument);
    if (ts.isReturnStatement(node) && node.expression) track(node, node.expression);
    if (ts.isVariableDeclaration(node) && node.initializer) {
      track(node, node.initializer);
      if (ts.isObjectBindingPattern(node.name)) {
        const members = node.name.elements.filter((part) => Object.hasOwn(boundaries, (part.propertyName ?? part.name)?.getText() ?? ""));
        if (members.length) {
          const type = checker.getTypeAtLocation(node.initializer);
          for (const member of members) {
            const name = type && resolveBoundary(checker.getPropertyOfType(type, (member.propertyName ?? member.name)?.getText() ?? ""), checker);
            if (name) add(member, name);
          }
        }
      }
    }
    if (ts.isStringLiteral(node) || node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral || ts.isTemplateExpression(node)) {
      const literal = node.getText();
      if (/\binsert\s+into\s+(?:(?:"?\w+"?)\.)?"?outbox_commands\b/i.test(literal)) add(node, "outboxSql");
      if (/graph\.facebook\.com[^\s]*\/messages\b/i.test(literal)) add(node, "metaMessagesUrl");
    }
    node.forEachChild(visit);
  }

  visit(source);
  if (!candidates.length) return calls;
  const symbols = checker.getSymbolAtLocation(candidates.map(({ reference }) => reference));
  for (const [index, { node }] of candidates.entries()) {
    const name = resolveBoundary(symbols[index], checker);
    if (name === "enqueueOutboxCommand" && ts.isCallExpression(node) && isNonMessage(node.arguments[1], checker)) continue;
    if (name) add(node, name);
  }
  return calls;
}

function resolveBoundary(symbol: Symbol | undefined, checker: Checker, seen = new Set<number>()): string | undefined {
  if (!symbol || seen.has(symbol.id)) return;
  seen.add(symbol.id);
  if (symbol.flags & SymbolFlags.Alias) return resolveBoundary(checker.getAliasedSymbol(symbol), checker, seen);
  const path = Object.hasOwn(boundaries, symbol.name) ? boundaries[symbol.name] : undefined;
  const declaration = symbol.valueDeclaration;
  if (path && declaration?.path.endsWith(path)) return symbol.name;
  if (!declaration || declaration.kind !== ts.SyntaxKind.VariableDeclaration) return;
  const variable = declaration.resolve();
  if (variable && ts.isVariableDeclaration(variable) && variable.initializer) {
    const ref = variable.initializer;
    if (ts.isIdentifier(ref) || ts.isPropertyAccessExpression(ref)) {
      return resolveBoundary(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(ref) ? ref.name : ref), checker, seen);
    }
  }
}

function isNonMessage(command: ts.Expression | undefined, checker: Checker): boolean {
  if (!command || !ts.isObjectLiteralExpression(command)) return false;
  if (command.properties.some((property) => ts.isSpreadAssignment(property)
      || (property.name && ts.isComputedPropertyName(property.name)))) return false;
  const fields = command.properties.filter((property) => !ts.isSpreadAssignment(property) && property.name?.getText() === "commandType");
  const field = fields[0];
  if (fields.length !== 1 || !field || !ts.isPropertyAssignment(field)) return false;
  const value = constantString(field.initializer, checker);
  return value !== undefined && nonMessageCommands.has(value);
}

function constantString(expression: ts.Expression, checker: Checker, seen = new Set<number>()): string | undefined {
  if (ts.isStringLiteral(expression)) return expression.text;
  if (ts.isAsExpression(expression) && expression.type.getText() === "const") {
    return constantString(expression.expression, checker, seen);
  }
  if (!ts.isIdentifier(expression)) return;
  let symbol = checker.getSymbolAtLocation(expression);
  if (symbol && (symbol.flags & SymbolFlags.Alias)) symbol = checker.getAliasedSymbol(symbol);
  if (!symbol || seen.has(symbol.id)) return;
  seen.add(symbol.id);
  const declaration = symbol.valueDeclaration?.resolve();
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
      && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) {
    return constantString(declaration.initializer, checker, seen);
  }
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

function senderFiles(root: string): string[] {
  const paths: string[] = [];
  for (const lane of ["platform", "whatsapp"]) {
    for (const pkg of readdirSync(join(root, lane), { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const path = join(root, lane, pkg.name);
      for (const folder of readdirSync(path, { withFileTypes: true })) {
        if (!folder.isDirectory() || !["src", "scripts"].includes(folder.name)) continue;
        const sources = join(path, folder.name);
        for (const entry of readdirSync(sources, { recursive: true, withFileTypes: true })) {
          if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
            paths.push(join(entry.parentPath, entry.name));
          }
        }
      }
    }
  }
  return paths.sort();
}

function findSenders(root: string): Record<string, string[]> {
  const config = join(root, "platform/neo-api/tsconfig.json");
  const api = new API({ cwd: root });
  try {
    const files = senderFiles(root);
    const initial = api.updateSnapshot({ openProjects: [config] });
    const configured = initial.getProject(config);
    assert.ok(configured, "Neo API project is required for the sender inventory");
    const knownFiles = new Set(configured.rootFiles);
    const additional = files.filter((file) => !knownFiles.has(file));
    const snapshot = additional.length ? api.updateSnapshot({ openFiles: additional }) : initial;
    const project = snapshot.getProject(config)!;
    const found: Record<string, string[]> = {};
    for (const file of files) {
      const name = relative(root, file);
      const owner = snapshot.getDefaultProjectForFile(file) ?? project;
      const source = owner.program.getSourceFile(file);
      assert.ok(source, name);
      const calls = senderCalls(source, owner.checker);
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
    assert.match(owner, /#\d+/, path);
    expected[path] = calls;
  }
  for (const [path, call] of [
    ["platform/neo-api/src/shared/durable-queue.ts", "enqueueOutboxCommand outboxSql"],
    ["platform/neo-api/src/shared/durable-queue.ts", "enqueueOutboxCommands outboxSql"],
    ["platform/neo-api/src/homes/homes-matching.ts", "enqueueHomesIntroductionNotifications enqueueOutboxCommand"],
    // Guarded by notifications/disclosure: typed values before this enqueue, and the exact body and
    // template parameters in dispatch before the adapter's send.
    ["platform/neo-api/src/shared/notifications/store.ts", "queueNotificationDelivery enqueueOutboxCommand"],
    ["platform/neo-api/src/shared/notifications/whatsapp.ts", "createNotificationWhatsAppAdapter.prepare.dispatch sendMessage"],
    ["platform/neo-api/src/shared/notifications/whatsapp.ts", "createNotificationWhatsAppAdapter.prepare.ready prepareMessageSend"],
    ["whatsapp/neo-homes/src/homes-notifications.ts", "deliverIntroductionNotification sendMessage"],
    // Replies to the person who tapped, with fixed wording. A registered notificationTapHandlers reply
    // that includes personal data must pass the disclosure guard itself.
    ["platform/neo-api/src/shared/provider-runtime.ts", "answerNotificationTap sendMessage"],
    // Staff "admin login": fixed wording and a one-use link, only to the stored number of the admin who sent it.
    ["platform/neo-api/src/shared/provider-runtime.ts", "createRuntimeWorkerHandlers.handleTurn.send sendMessage"],
    // The signed inbound request and one-use browser challenge bind the reply to the sender and route.
    ["platform/neo-api/src/entry/dev-server.ts", "createAppServer.receive sendMessage"],
    // Restricted staging alone can use the older template delivery adapter.
    ["platform/neo-api/src/entry/staging-personal-items.ts", "stagingPersonalItems.deliver sendMessage"],
    // The Firecrawl queue accepts only its read, expiry, and prune commands.
    ["platform/neo-api/src/neo-core/firecrawl-reads.ts", "enqueue enqueueOutboxCommand"],
    // Internal matching pages carry only a subject ID, version and cursor. They send no message.
    ["platform/neo-api/src/neo-core/item-match-jobs.ts", "enqueueMatch enqueueOutboxCommand"],
    // Internal wake: local provider, opaque occurrence ID only, settled in the database.
    ["platform/neo-api/src/neo-core/task-wakes.ts", "queueOccurrence enqueueOutboxCommand"],
    // The opportunity queue accepts only its source refresh command and sends no message.
    ["platform/neo-api/src/neo-core/opportunity-discovery.ts", "createOpportunityDiscovery.requestRefresh enqueueOutboxCommand"],
    // Guarded by outbound-disclosure. The text holds only amounts and the order number (and "refunded" or "cancelled"),
    // and goes to the buyer of that order. It has no name, phone or address.
    ["platform/neo-api/src/shared/finance/extra-payments.ts", "announceExtraPayment enqueueOutboxCommand"],
    // Approved capability actions queue a versioned command with a confirmation reference.
    ["platform/neo-api/src/shared/platform/domain-capability-provider.ts", "bindProviderCapability.execute enqueueOutboxCommand"],
    // The certification-wrapped telemetry adapter forwards the prepared send.
    ["platform/neo-api/src/shared/provider-operations.ts", "observeWhatsAppProvider.prepareMessageSend prepareMessageSend"],
    ["platform/neo-api/src/shared/provider-operations.ts", "observeWhatsAppProvider.prepareMessageSend prepareMessageSend"],
    ["platform/neo-api/src/shared/provider-operations.ts", "observeWhatsAppProvider.prepareMessageSend sendMessage"],
  ]) {
    expected[path] = [...(expected[path] ?? []), call].sort();
  }
  const actual = findSenders(root);
  for (const [path, calls] of Object.entries(actual)) {
    if (path !== "platform/neo-api/src/shared/durable-queue.ts") {
      assert.ok(!calls.some((call) => call.endsWith(" outboxSql")), `Use the queue API for outbox inserts: ${path}`);
    }
  }
  assert.deepEqual(actual, expected, "Route new message sends through the disclosure guard and record the reviewed call site.");
});

test("compiler inventory finds the reviewed sender forms in new source and script files", () => {
  const scratch = mkdtempSync(join(tmpdir(), "neo-sender-inventory-"));
  const queue = 'from "./shared/durable-queue"';
  const cases = {
    "platform/neo-api/src/alias.ts":
      `import { enqueueOutboxCommand } ${queue}; const put = enqueueOutboxCommand; put({}, { commandType: "whatsapp_send" });`,
    "platform/neo-api/src/namespace.ts":
      `import * as queue ${queue}; queue.enqueueOutboxCommand({}, { commandType: "whatsapp_send" });`,
    "platform/neo-api/src/reexport.ts":
      `export { enqueueOutboxCommand as enqueue } ${queue};`,
    "platform/neo-api/src/reexport-consumer.ts":
      'import { enqueue } from "./reexport"; enqueue({}, { commandType: "whatsapp_send" });',
    "platform/neo-api/src/dynamic.ts":
      'export const load = () => import("./shared/durable-queue");',
    "platform/neo-api/src/unresolved.ts":
      'export const load = (path: string) => import(path);',
    "platform/neo-api/src/destructured.ts":
      'export function fixture(provider: { sendMessage(): void }) { const { sendMessage: send } = provider; send(); }',
    "platform/neo-api/src/wrapped.ts":
      'import { enqueueTenantScopedOutboxCommand as put } from "./neo-core/tenant-isolation"; put();',
    "platform/neo-api/src/raw-sql.ts":
      'export const fixture = "INSERT INTO outbox_commands (id) VALUES ($1)";',
    "platform/neo-api/src/raw-meta.ts":
      'export const fixture = () => fetch("https://graph.facebook.com/example/messages");',
    "platform/new-package/src/sender.ts":
      'export function fixture(provider: { sendMessage(): void }) { provider.sendMessage(); }',
    "platform/neo-api/scripts/sender.ts":
      'export function fixture(provider: { sendMessage(): void }) { provider.sendMessage(); }',
    "platform/neo-api/src/misleading-command.ts":
      `import { enqueueOutboxCommand } ${queue}; const NEO_SCHEDULED_COMMAND = "whatsapp_send" as unknown as "neo_scheduled_action"; enqueueOutboxCommand({}, { commandType: NEO_SCHEDULED_COMMAND });`,
  };
  function write(name: string, contents: string) {
    const path = join(scratch, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  try {
    write("platform/neo-api/tsconfig.json", JSON.stringify({
      compilerOptions: { noEmit: true, module: "esnext", moduleResolution: "bundler", strict: true },
      include: ["src/**/*.ts"],
    }));
    write("platform/neo-api/src/shared/durable-queue.ts",
      "export function enqueueOutboxCommand(_db: object, _command: object) {}");
    write("platform/neo-api/src/neo-core/tenant-isolation.ts",
      "export function enqueueTenantScopedOutboxCommand() {}");
    mkdirSync(join(scratch, "whatsapp"));
    for (const [name, contents] of Object.entries(cases)) write(name, contents);
    write("platform/neo-api/src/non-message.ts",
      `import { enqueueOutboxCommand } ${queue}; const command = "payment_initialize"; enqueueOutboxCommand({}, { commandType: command });`);
    const found = findSenders(scratch);
    assert.deepEqual(Object.keys(found).sort(), Object.keys(cases).sort());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
