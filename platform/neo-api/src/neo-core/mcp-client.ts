import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { Observability } from "../shared/observability";
import { canonicalJsonString } from "./application-definition";
import { markExpiredNeoExternalDispatches, neoExternalIntentBlocked, pruneNeoExternalReceiptKey, type NeoExternalDispatchOutcome } from "./external-connections";
import { boundedJson, createMcpWire, mcpHeaderAnnotations, validateMcpBearer, McpError, mcpObject, type McpRevision, type McpServerRegistration, type McpTargetScope } from "./mcp-transport";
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
  }>) => Promise<false | { inputSchema: Record<string, unknown> }>;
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
    // Bind identity and trust, leaving operational bounds outside the persisted fingerprint.
    return createHash("sha256").update(canonicalJsonString({
      key: record.key, deployment: record.deployment, environment: record.environment,
      mode: record.mode, provider: record.provider, targetRef: record.targetRef, registryTargetId: record.registryTargetId ?? null,
      endpoint: record.endpoint, resource: record.resource, metadataOrigins: [...record.metadataOrigins].sort(),
      issuerOrigins: [...record.issuerOrigins].sort(), clientId: record.clientId, profile: record.profile,
      allowedRevisions: record.allowedRevisions, toolPolicyRef: record.toolPolicyRef,
    })).digest("hex");
  }

  async function bearerFor(record: McpServerRegistration, binding: ConnectionBinding) {
    try {
      return await loadBearer?.(record, binding);
    } catch {
      throw new McpError("tool_policy");
    }
  }

  function requireNegotiation(row: Connection, record: McpServerRegistration): McpRevision {
    const saved = mcpObject(row.mcp_negotiation);
    const revision = record.allowedRevisions[0]!;
    if (saved?.revision !== revision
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
    let revision: McpRevision;
    try {
      revision = await wire.negotiate(signal);
    } catch (error) {
      await clearRejectedNegotiation(error, record, binding);
      throw error;
    }
    await db.transaction(async (tx) => {
      await checkBinding(tx);
      await tx.execute("UPDATE neo_external_connections SET mcp_negotiation = $3::jsonb WHERE workspace_id = $1 AND id = $2",
        [binding.workspaceId, binding.connectionId, JSON.stringify({ revision, generation: binding.generation, registration })]);
    });
    return revision;
  }

  async function clearRejectedNegotiation(error: unknown, record: McpServerRegistration, binding: ConnectionBinding) {
    if (!(error instanceof McpError) || !["version", "capability", "session"].includes(error.code)) return;
    await db.execute(
      `UPDATE neo_external_connections SET mcp_negotiation = NULL
       WHERE workspace_id = $1 AND id = $2 AND generation = $3
       AND mcp_negotiation->>'registration' = $4`,
      [binding.workspaceId, binding.connectionId, binding.generation, registrationDigest(record)],
    );
  }

  async function negotiatedRevision(key: string, requestedBinding: ConnectionBinding) {
    const { record, binding } = target(key, requestedBinding);
    return db.transaction(async (tx) => requireNegotiation(await connection(tx, record, binding), record));
  }

  async function toolsPage(key: string, requestedBinding: ConnectionBinding, cursor?: string, signal?: AbortSignal) {
    const { record, binding, wire } = target(key, requestedBinding);
    await db.transaction(async (tx) => requireNegotiation(await connection(tx, record, binding), record));
    const bearer = await bearerFor(record, binding);
    try {
      return await wire.toolsPage(cursor, bearer, signal);
    } catch (error) {
      await clearRejectedNegotiation(error, record, binding);
      throw error;
    }
  }

  async function dispatch(key: string, requestedBinding: ConnectionBinding, commandId: string, call: ToolCall, signal?: AbortSignal) {
    const { record, binding, wire } = target(key, requestedBinding);
    const { workspaceId, connectionId, generation } = binding;
    if (!authorizeCall || typeof call.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/u.test(call.name)) {
      throw new McpError("tool_policy");
    }
    const name = call.name;
    if (!boundedJson(call.arguments)) throw new McpError("tool_policy");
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
      requireNegotiation(row, record);
      const command = await tx.queryOne<Command>(
        `SELECT command.scope, command.subject_id, command.status FROM neo_external_commands command
         WHERE command.workspace_id = $1 AND command.connection_id = $2 AND command.generation = $3 AND command.id = $4
           AND NOT EXISTS (
             SELECT 1 FROM neo_external_commands earlier
             WHERE earlier.workspace_id = $1 AND earlier.connection_id = $2
               AND earlier.idempotency_digest = command.idempotency_digest AND earlier.generation < $3
           ) FOR UPDATE`,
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
    }).catch(() => false as const);
    if (!approved || mcpHeaderAnnotations(approved.inputSchema) !== "none") throw new McpError("tool_policy");
    if (signal?.aborted) throw new McpError("cancelled");
    const bearer = await bearerFor(record, binding);
    validateMcpBearer(bearer);
    const claim = await db.transaction(async (tx) => {
      const current = await getCommand(tx);
      const now = new Date().toISOString();
      await markExpiredNeoExternalDispatches(tx, workspaceId, connectionId, now);
      if (current.status !== "queued") return { state: current.status } as const;
      if (current.scope !== command.scope || current.subject_id !== command.subject_id) throw new McpError("tool_policy");
      if (await neoExternalIntentBlocked(tx, workspaceId, connectionId, current.scope, current.subject_id, commandId)) {
        return { state: "intent_unknown" } as const;
      }
      if (signal?.aborted) return { state: "cancelled_before_claim" } as const;
      const deadline = Date.now() + record.timeoutMs;
      await tx.execute(
        `UPDATE neo_external_commands SET status = 'awaiting_receipt', updated_at = $2, dispatch_outcome = NULL,
           dispatch_deadline_at = $3::timestamptz WHERE id = $1`,
        [commandId, now, new Date(deadline).toISOString()],
      );
      await recordNeoWorkspaceAuditEvent(tx, {
        workspaceId, actor: { type: "system" }, action: "neo.external.mcp_dispatch_started",
        subjectType: "neo_external_connection", subjectId: connectionId, correlationId: commandId, metadata: { generation },
      });
      return { state: "claimed", deadline } as const;
    }, { requireTopLevel: true });

    if (claim.state === "intent_unknown") throw new McpError("intent_unknown");
    if (claim.state === "cancelled_before_claim") throw new McpError("cancelled");
    if (claim.state !== "claimed") return { state: claim.state, dispatched: false as const };

    async function settle(outcome: NeoExternalDispatchOutcome, code?: string) {
      return db.transaction(async (tx) => {
        const workspace = await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
        if (!workspace) return;
        const row = await tx.queryOne<{ status: string; generation: number }>(
          "SELECT status, generation FROM neo_external_connections WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
          [workspaceId, connectionId],
        );
        if (!row) return;
        const current = await tx.queryOne<{ status: CommandState; dispatch_outcome: NeoExternalDispatchOutcome | null }>(
          "SELECT status, dispatch_outcome FROM neo_external_commands WHERE workspace_id = $1 AND connection_id = $2 AND generation = $3 AND id = $4 FOR UPDATE",
          [workspaceId, connectionId, generation, commandId],
        );
        if (!current || current.status !== "awaiting_receipt" || current.dispatch_outcome !== null) {
          return current;
        }
        const status = outcome === "not_sent"
          ? (row.status === "active" && row.generation === generation ? "queued" : "cancelled")
          : "awaiting_receipt";
        await tx.execute(
          `UPDATE neo_external_commands SET status = $5, dispatch_outcome = $6, updated_at = $7
           WHERE workspace_id = $1 AND connection_id = $2 AND generation = $3 AND id = $4`,
          [workspaceId, connectionId, generation, commandId, status, outcome, new Date().toISOString()],
        );
        if (outcome === "not_sent") await pruneNeoExternalReceiptKey(tx, workspaceId, connectionId, generation);
        if (outcome !== "answered") {
          await recordNeoWorkspaceAuditEvent(tx, {
            workspaceId, actor: { type: "system" },
            action: outcome === "unknown" ? "neo.external.command_outcome_unknown" : "neo.external.mcp_dispatch_not_sent",
            subjectType: "neo_external_connection", subjectId: connectionId, correlationId: commandId,
            metadata: { generation, code: code ?? "transport" },
          });
        }
        return { status, dispatch_outcome: outcome };
      });
    }

    let result: Record<string, unknown>;
    try {
      const remaining = claim.deadline - Date.now();
      if (remaining <= 0) throw new McpError("total_timeout");
      const deadline = AbortSignal.timeout(remaining);
      const dispatchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      result = await wire.call(name, args, bearer, dispatchSignal);
    } catch (error) {
      const failure = error instanceof McpError ? error : new McpError("transport", "may_have_been_sent");
      if (failure.sendState === "may_have_been_sent") {
        const settled = await settle("unknown", failure.code);
        await clearRejectedNegotiation(failure, record, binding);
        const state = settled?.status === "succeeded" || settled?.status === "failed" ? settled.status : "unknown" as const;
        return { state, dispatched: true as const, code: failure.code };
      }
      const settled = await settle("not_sent", failure.code);
      const state = settled?.dispatch_outcome === "not_sent"
        ? settled.status === "cancelled" ? "cancelled" : "not_sent"
        : "unknown";
      return { state, dispatched: false as const, code: failure.code };
    }
    const settled = await settle("answered");
    if (!settled || (settled.status === "awaiting_receipt" && settled.dispatch_outcome === "unknown")) {
      return { state: "unknown" as const, dispatched: true as const };
    }
    return { state: settled.status, dispatched: true as const, result };
  }

  return { negotiate, negotiatedRevision, toolsPage, dispatch };
}
