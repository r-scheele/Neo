import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { Observability } from "../shared/observability";
import { canonicalJsonString } from "./application-definition";
import { createMcpWire, McpError, mcpObject, type McpRevision, type McpServerRegistration, type McpTargetScope } from "./mcp-transport";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

type ConnectionBinding = Readonly<{ workspaceId: string; connectionId: string; generation: number }>;
type CommandState = "queued" | "awaiting_receipt" | "succeeded" | "failed" | "cancelled";
type Command = { scope: string; subject_id: string; status: CommandState };
type Connection = { scopes_json: string; mcp_negotiation: unknown };
type ToolCall = Readonly<{ name: string; arguments: Readonly<Record<string, unknown>> }>;

export function createNeoMcpClient(db: AppDatabase, options: {
  resolve: (key: string, scope: McpTargetScope) => McpServerRegistration;
  scope: McpTargetScope;
  authorizeCall?: (input: Readonly<{
    registration: McpServerRegistration;
    binding: ConnectionBinding;
    commandId: string;
    scope: string;
    subjectId: string;
    call: ToolCall;
  }>) => Promise<boolean>;
  /** Load an existing scoped credential. This callback never starts or refreshes authorization. */
  loadBearer?: (registration: McpServerRegistration, binding: ConnectionBinding) => Promise<string | undefined>;
  log?: Observability["log"];
  fixtureFetch?: typeof fetch;
}) {
  const scope = { ...options.scope };
  const { resolve, authorizeCall, loadBearer, log, fixtureFetch } = options;

  function target(key: string, binding: ConnectionBinding) {
    const record = resolve(key, scope);
    return { record, binding: Object.freeze({ ...binding }), wire: createMcpWire(record, log, fixtureFetch) };
  }

  async function connection(tx: AppDatabase, record: McpServerRegistration, binding: ConnectionBinding): Promise<Connection> {
    const { workspaceId, connectionId, generation } = binding;
    const workspace = await tx.queryOne(
      "SELECT id FROM neo_workspaces WHERE id = $1 AND environment = $2 AND status = 'active' FOR SHARE",
      [workspaceId, record.environment],
    );
    if (!workspace) throw new McpError("connection");
    const row = await tx.queryOne<Connection>(
      `SELECT scopes_json, mcp_negotiation FROM neo_external_connections
       WHERE workspace_id = $1 AND id = $2 AND generation = $3 AND status = 'active'
         AND provider = $4 AND target_ref = $5 AND registry_target_id IS NOT DISTINCT FROM $6::text FOR UPDATE`,
      [workspaceId, connectionId, generation, record.provider, record.targetRef, record.registryTargetId ?? null],
    );
    if (!row) throw new McpError("connection");
    return row;
  }

  function registrationDigest(record: McpServerRegistration): string {
    // Bind all validated fields, including the endpoint and limits, without persisting their values.
    return createHash("sha256").update(canonicalJsonString({
      ...record, registryTargetId: record.registryTargetId ?? null,
    })).digest("hex");
  }

  async function bearerFor(record: McpServerRegistration, binding: ConnectionBinding) {
    try {
      return await loadBearer?.(record, binding);
    } catch {
      throw new McpError("tool_policy");
    }
  }

  function requireNegotiation(row: Connection, record: McpServerRegistration, binding: ConnectionBinding): McpRevision {
    const saved = mcpObject(row.mcp_negotiation);
    const revision = record.allowedRevisions[0]!;
    if (saved?.revision !== revision || saved.generation !== binding.generation
      || saved.registration !== registrationDigest(record)) throw new McpError("version");
    return revision;
  }

  async function negotiate(key: string, requestedBinding: ConnectionBinding, signal?: AbortSignal) {
    const { record, binding, wire } = target(key, requestedBinding);
    const registration = registrationDigest(record);
    async function checkBinding(tx: AppDatabase) {
      const row = await connection(tx, record, binding);
      const saved = mcpObject(row.mcp_negotiation);
      if (saved?.generation === binding.generation && saved.registration !== registration) throw new McpError("version");
    }
    await db.transaction(checkBinding);
    const revision = await wire.negotiate(signal);
    await db.transaction(async (tx) => {
      await checkBinding(tx);
      await tx.execute("UPDATE neo_external_connections SET mcp_negotiation = $3::jsonb WHERE workspace_id = $1 AND id = $2",
        [binding.workspaceId, binding.connectionId, JSON.stringify({ revision, generation: binding.generation, registration })]);
    });
    return revision;
  }

  async function negotiatedRevision(key: string, requestedBinding: ConnectionBinding) {
    const { record, binding } = target(key, requestedBinding);
    return db.transaction(async (tx) => requireNegotiation(await connection(tx, record, binding), record, binding));
  }

  async function toolsPage(key: string, requestedBinding: ConnectionBinding, cursor?: string, signal?: AbortSignal) {
    const { record, binding, wire } = target(key, requestedBinding);
    await db.transaction(async (tx) => requireNegotiation(await connection(tx, record, binding), record, binding));
    return wire.toolsPage(cursor, await bearerFor(record, binding), signal);
  }

  async function dispatch(key: string, requestedBinding: ConnectionBinding, commandId: string, call: ToolCall, signal?: AbortSignal) {
    const { record, binding, wire } = target(key, requestedBinding);
    const { workspaceId, connectionId, generation } = binding;
    if (!authorizeCall || typeof call.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/u.test(call.name)) {
      throw new McpError("tool_policy");
    }
    const name = call.name;
    let callArguments: string;
    try {
      callArguments = JSON.stringify(call.arguments);
    } catch {
      throw new McpError("tool_policy");
    }
    if (!callArguments || Buffer.byteLength(callArguments, "utf8") > record.maxBytes) throw new McpError("request_size");
    const args = mcpObject(JSON.parse(callArguments));
    if (!args) throw new McpError("tool_policy");

    async function getCommand(tx: AppDatabase) {
      const row = await connection(tx, record, binding);
      requireNegotiation(row, record, binding);
      const command = await tx.queryOne<Command>(
        `SELECT scope, subject_id, status FROM neo_external_commands
         WHERE workspace_id = $1 AND connection_id = $2 AND generation = $3 AND id = $4 FOR UPDATE`,
        [workspaceId, connectionId, generation, commandId],
      );
      if (!command || !JSON.parse(row.scopes_json).includes(command.scope)) throw new McpError("tool_policy");
      return command;
    }

    const command = await db.transaction(getCommand);
    if (command.status !== "queued") return { state: command.status, dispatched: false as const };
    const approved = await authorizeCall({
      registration: record, binding, commandId, scope: command.scope, subjectId: command.subject_id,
      call: { name, arguments: JSON.parse(callArguments) },
    }).catch(() => false);
    if (approved !== true) throw new McpError("tool_policy");
    if (signal?.aborted) throw new McpError("cancelled");
    const bearer = await bearerFor(record, binding);
    const state = await db.transaction(async (tx) => {
      const current = await getCommand(tx);
      if (current.status !== "queued") return current.status;
      if (current.scope !== command.scope || current.subject_id !== command.subject_id) throw new McpError("tool_policy");
      const now = new Date().toISOString();
      await tx.execute("UPDATE neo_external_commands SET status = 'awaiting_receipt', updated_at = $2 WHERE id = $1", [commandId, now]);
      await recordNeoWorkspaceAuditEvent(tx, {
        workspaceId, actor: { type: "system" }, action: "neo.external.mcp_dispatch_started",
        subjectType: "neo_external_connection", subjectId: connectionId, correlationId: commandId, metadata: { generation },
      });
      return "claimed" as const;
    }, { requireTopLevel: true });

    if (state !== "claimed") return { state, dispatched: false as const };
    try {
      const result = await wire.call(name, args, bearer, signal);
      return { state: "awaiting_receipt" as const, dispatched: true as const, result };
    } catch (error) {
      const failure = error instanceof McpError ? error : new McpError("transport", "may_have_been_sent");
      if (failure.sendState === "may_have_been_sent") {
        return { state: "unknown" as const, dispatched: true as const, code: failure.code };
      }
      // The row was claimed before sending. Update only this generation's still-pending row.
      await db.execute(
        `UPDATE neo_external_commands SET status = 'failed', updated_at = $5
         WHERE workspace_id = $1 AND connection_id = $2 AND generation = $3 AND id = $4 AND status = 'awaiting_receipt'`,
        [workspaceId, connectionId, generation, commandId, new Date().toISOString()],
      );
      return { state: "not_sent" as const, dispatched: false as const, code: failure.code };
    }
  }

  return { negotiate, negotiatedRevision, toolsPage, dispatch };
}
