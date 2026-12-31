import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

export const NEO_EXTERNAL_CONTRACT = "neo-external-v1";

type Actor = { actorUserId: string; workspaceId: string };
type ConnectionStatus = "active" | "reauth_required" | "revoked";
type FinalStatus = "succeeded" | "failed";
export type NeoExternalDispatchOutcome = "not_sent" | "answered" | "unknown";
type CommandStatus = "queued" | "awaiting_receipt" | FinalStatus | "cancelled";
type Credentials = { token: string; webhookSecret: string };

type Binding = { provider: string; targetRef: string };
export type NeoExternalFixture = Binding & {
  registryTargetId?: string;
  workspaceId: string;
  scopes: readonly string[];
  credentialDigest: string;
  outcome: FinalStatus | "awaiting_receipt";
};
export type NeoExternalCommand = Binding & {
  contract: typeof NEO_EXTERNAL_CONTRACT;
  id: string;
  generation: number;
  scope: string;
  subjectId: string;
};
export type NeoExternalEvent = Binding & {
  contract: typeof NEO_EXTERNAL_CONTRACT;
  eventId: string;
  connectionId: string;
  generation: number;
  commandId: string;
  status: FinalStatus;
};

type ConnectionRow = {
  id: string;
  workspace_id: string;
  provider: string;
  target_ref: string;
  generation: number;
  scopes_json: string;
  status: ConnectionStatus;
  credential_ciphertext: string | null;
  registry_target_id?: string | null;
  consented_at: string;
  updated_at: string;
};
type CommandRow = {
  id: string;
  generation: number;
  scope: string;
  subject_id: string;
  status: CommandStatus;
};

export class NeoExternalError extends Error {
  constructor(readonly code: "invalid_input" | "forbidden" | "not_found" | "blocked" | "conflict", message: string) {
    super(message);
    this.name = "NeoExternalError";
  }
}

const KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SIGNING_WINDOW_MS = 5 * 60_000;
const subjectType = "neo_external_connection";

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function equalDigest(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function bindingKey(binding: Binding): string {
  return JSON.stringify([binding.provider, binding.targetRef]);
}

type ConnectionViewRow = Pick<ConnectionRow,
  "id" | "provider" | "target_ref" | "status" | "scopes_json" | "generation" | "consented_at" | "updated_at"
>;

function grantedScopes(row: Pick<ConnectionRow, "scopes_json">): string[] {
  return JSON.parse(row.scopes_json) as string[];
}

function projectConnection(row: ConnectionViewRow) {
  return {
    id: row.id, provider: row.provider, targetRef: row.target_ref, status: row.status,
    scopes: grantedScopes(row), generation: row.generation,
    consentedAt: row.consented_at, updatedAt: row.updated_at,
  };
}

async function requireWorkspace(db: AppDatabase, actor: Actor, owner: boolean) {
  const context = await resolveNeoCoreTenantContext(db, {
    actorUserId: actor.actorUserId, workspaceId: actor.workspaceId, permission: "workspace.read",
  });
  if ((owner && !context.authorization.owner) || !await lockSandboxWorkspace(db, context.workspaceId)) {
    throw new NeoExternalError("forbidden", "Sandbox connections are unavailable for this workspace or actor.");
  }
  return context.workspaceId;
}

async function lockSandboxWorkspace(db: AppDatabase, workspaceId: string) {
  return await db.queryOne(
    "SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' AND environment IN ('local', 'test') FOR SHARE",
    [workspaceId],
  );
}

async function getConnection(db: AppDatabase, workspaceId: string, connectionId: string) {
  const row = await db.queryOne<ConnectionRow>(
    "SELECT * FROM neo_external_connections WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    [workspaceId, connectionId],
  );
  if (!row) throw new NeoExternalError("not_found", "Connection not found.");
  return row;
}

async function audit(
  db: AppDatabase, row: ConnectionRow, action: string, correlationId: string,
  metadata: Record<string, string | number>, actorUserId?: string,
) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: row.workspace_id, actor: actorUserId ? { type: "user", userId: actorUserId } : { type: "system" },
    action: `neo.external.${action}`, subjectType, subjectId: row.id, correlationId, metadata,
  });
}

async function cancelQueued(db: AppDatabase, row: ConnectionRow, now: string) {
  await db.execute(
    `UPDATE neo_external_commands SET status = 'cancelled', updated_at = $3
     WHERE workspace_id = $1 AND connection_id = $2 AND status = 'queued'`,
    [row.workspace_id, row.id, now],
  );
}

function validScopes(scopes: readonly string[], allowed: readonly string[]): boolean {
  return Array.isArray(scopes) && scopes.length > 0 && scopes.length <= 16
    && new Set(scopes).size === scopes.length && scopes.every((scope) => allowed.includes(scope));
}

function parseEvent(rawBody: Buffer): NeoExternalEvent | undefined {
  try {
    const event = JSON.parse(rawBody.toString("utf8")) as NeoExternalEvent;
    if (!event || Object.keys(event).length !== 8 || event.contract !== NEO_EXTERNAL_CONTRACT
      || typeof event.eventId !== "string" || !KEY.test(event.eventId)
      || typeof event.connectionId !== "string" || !UUID.test(event.connectionId)
      || typeof event.commandId !== "string" || !UUID.test(event.commandId)
      || typeof event.provider !== "string" || typeof event.targetRef !== "string"
      || !Number.isInteger(event.generation) || event.generation < 1 || event.generation > 2_147_483_647
      || (event.status !== "succeeded" && event.status !== "failed")) return;
    return event;
  } catch {
    return;
  }
}

function credentialAad(row: Pick<ConnectionRow, "id" | "workspace_id" | "provider" | "target_ref" | "generation">) {
  return JSON.stringify([NEO_EXTERNAL_CONTRACT, row.id, row.workspace_id, row.provider, row.target_ref, row.generation]);
}

export function createNeoExternalConnections(db: AppDatabase, config: {
  encryptionKey: Buffer;
  fixtures: readonly NeoExternalFixture[];
  now?: () => Date;
}) {
  if (config.encryptionKey.length !== 32) throw new NeoExternalError("invalid_input", "A 32-byte encryption key is required.");
  const key = Buffer.from(config.encryptionKey);
  const now = config.now ?? (() => new Date());
  const fixtures = new Map<string, NeoExternalFixture>();
  for (const fixture of config.fixtures) {
    const id = bindingKey(fixture);
    if (fixtures.has(id) || !KEY.test(fixture.provider) || !KEY.test(fixture.targetRef)
      || (fixture.registryTargetId !== undefined && !UUID.test(fixture.registryTargetId))
      || !DIGEST.test(fixture.credentialDigest) || !UUID.test(fixture.workspaceId)
      || !fixture.scopes.every((scope) => KEY.test(scope)) || !validScopes(fixture.scopes, fixture.scopes)
      || !["succeeded", "failed", "awaiting_receipt"].includes(fixture.outcome)) {
      throw new NeoExternalError("invalid_input", "Sandbox fixture configuration is invalid.");
    }
    fixtures.set(id, { ...fixture, scopes: [...fixture.scopes] });
  }

  function fixtureFor(workspaceId: string, binding: Binding) {
    const fixture = fixtures.get(bindingKey(binding));
    if (fixture?.workspaceId === workspaceId) return fixture;
  }

  function encrypt(aad: string, value: unknown) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(aad));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64");
  }

  function decrypt(aad: string, ciphertext: string | null): unknown {
    if (!ciphertext) return;
    try {
      const envelope = Buffer.from(ciphertext, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(0, 12));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(envelope.subarray(12, 28));
      const plaintext = Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]);
      return JSON.parse(plaintext.toString("utf8"));
    } catch {
      return;
    }
  }

  function unseal(row: ConnectionRow): Credentials | undefined {
    return decrypt(credentialAad(row), row.credential_ciphertext) as Credentials | undefined;
  }

  function receiptAad(row: ConnectionRow, generation: number) {
    return JSON.stringify(["neo-external-receipt-v1", row.workspace_id, row.id, row.provider, row.target_ref, generation]);
  }

  async function retainPendingReceiptKey(tx: AppDatabase, row: ConnectionRow) {
    const pending = await tx.queryOne(
      `SELECT id FROM neo_external_commands
       WHERE workspace_id = $1 AND connection_id = $2 AND generation = $3 AND status = 'awaiting_receipt' LIMIT 1`,
      [row.workspace_id, row.id, row.generation],
    );
    if (!pending || row.status !== "active") return;
    const secret = unseal(row)?.webhookSecret;
    if (typeof secret === "string" && /^[0-9a-f]{64}$/.test(secret)) {
      const result = await tx.execute(
        `UPDATE neo_external_webhook_keys SET receipt_generation = $4, receipt_secret_ciphertext = $5
         WHERE workspace_id = $1 AND connection_id = $2 AND webhook_key_digest = $3`,
        [row.workspace_id, row.id, digest(secret), row.generation, encrypt(receiptAad(row, row.generation), secret)],
      );
      if (result.changes === 1) return;
    }
    const unverifiable = await tx.query<{ id: string }>(
      `UPDATE neo_external_commands SET receipt_unverifiable = TRUE
       WHERE workspace_id = $1 AND connection_id = $2 AND generation = $3 AND status = 'awaiting_receipt'
         AND NOT receipt_unverifiable RETURNING id`,
      [row.workspace_id, row.id, row.generation],
    );
    for (const command of unverifiable) {
      await audit(tx, row, "command_receipt_unverifiable", command.id, { generation: row.generation });
    }
  }

  async function listPendingReceipts(actor: Actor, connectionId: string) {
    return db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, false);
      await getConnection(tx, workspaceId, connectionId);
      const timestamp = now().toISOString();
      await markExpiredNeoExternalDispatches(tx, workspaceId, connectionId, timestamp);
      const rows = await tx.query<{
        id: string; generation: number; scope: string; subject_id: string; status: "awaiting_receipt";
        dispatch_outcome: NeoExternalDispatchOutcome | null; created_at: string; receipt_unverifiable: boolean;
      }>(
        `SELECT id, generation, scope, subject_id, status, dispatch_outcome, created_at, receipt_unverifiable
         FROM neo_external_commands
         WHERE workspace_id = $1 AND connection_id = $2 AND status = 'awaiting_receipt' AND unknown_closed_at IS NULL
         ORDER BY created_at, id`,
        [workspaceId, connectionId],
      );
      return rows.map((row) => ({
        id: row.id, generation: row.generation, scope: row.scope, subjectId: row.subject_id, status: row.status,
        outcome: row.dispatch_outcome ?? "started", ageMs: Math.max(0, Date.parse(timestamp) - Date.parse(row.created_at)),
        unverifiable: row.receipt_unverifiable,
      }));
    });
  }

  async function closeUnknown(actor: Actor, input: { connectionId: string; commandId: string }) {
    const closed = await db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, true);
      const row = await getConnection(tx, workspaceId, input.connectionId);
      const timestamp = now().toISOString();
      await markExpiredNeoExternalDispatches(tx, workspaceId, row.id, timestamp);
      const command = await tx.queryOne<{ generation: number }>(
        `UPDATE neo_external_commands SET unknown_closed_at = $4::text::timestamptz, updated_at = $4
         WHERE workspace_id = $1 AND connection_id = $2 AND id = $3 AND status = 'awaiting_receipt'
           AND dispatch_outcome = 'unknown' AND unknown_closed_at IS NULL RETURNING generation`,
        [workspaceId, row.id, input.commandId, timestamp],
      );
      if (!command) return;
      const resolution = "outcome unknown, resolved by a person";
      await audit(tx, row, "command_unknown_closed", input.commandId, { generation: command.generation, resolution }, actor.actorUserId);
      return { id: input.commandId, resolution };
    });
    if (!closed) throw new NeoExternalError("blocked", "Only an open unknown outcome can be closed.");
    return closed;
  }

  async function connect(actor: Actor, input: Binding & {
    scopes: readonly string[]; consented: boolean; credentials: Credentials; reauthorizeConnectionId?: string;
  }) {
    const { token, webhookSecret } = input.credentials ?? {};
    if (input.consented !== true || typeof token !== "string" || token.length < 32 || token.length > 256
      || typeof webhookSecret !== "string" || !/^[0-9a-f]{64}$/.test(webhookSecret) || token === webhookSecret) {
      throw new NeoExternalError("invalid_input", "Explicit consent and valid sandbox credentials are required.");
    }
    return await db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, true);
      const fixture = fixtureFor(workspaceId, input);
      if (!fixture || !validScopes(input.scopes, fixture.scopes) || !equalDigest(digest(token), fixture.credentialDigest)) {
        throw new NeoExternalError("blocked", "Sandbox authorization failed.");
      }
      const timestamp = now().toISOString();
      const existing = input.reauthorizeConnectionId === undefined ? undefined
        : await getConnection(tx, workspaceId, input.reauthorizeConnectionId);
      if (existing && bindingKey(input) !== bindingKey({ provider: existing.provider, targetRef: existing.target_ref })) {
        throw new NeoExternalError("blocked", "Reauthorization requires the same provider and target.");
      }
      const row = {
        id: existing?.id ?? randomUUID(), workspace_id: workspaceId, provider: input.provider, target_ref: input.targetRef,
        generation: (existing?.generation ?? 0) + 1,
      };
      if (existing) await retainPendingReceiptKey(tx, existing);
      const encrypted = encrypt(credentialAad(row), { token, webhookSecret });
      const scopesJson = JSON.stringify([...input.scopes].sort());
      const saved = existing
        ? await tx.queryOne<ConnectionRow>(
          `UPDATE neo_external_connections SET scopes_json = $3, generation = $4, credential_ciphertext = $5,
             consented_at = $6, updated_at = $6, status = 'active', mcp_negotiation = NULL WHERE workspace_id = $1 AND id = $2 RETURNING *`,
          [workspaceId, row.id, scopesJson, row.generation, encrypted, timestamp],
        )
        : await tx.queryOne<ConnectionRow>(
          `INSERT INTO neo_external_connections (id, workspace_id, provider, target_ref, scopes_json, generation,
             credential_ciphertext, consented_at, updated_at, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 'active')
           ON CONFLICT (provider, target_ref) DO NOTHING RETURNING *`,
          [row.id, workspaceId, input.provider, input.targetRef, scopesJson, row.generation, encrypted, timestamp],
        );
      if (!saved) throw new NeoExternalError("conflict", "Sandbox binding is unavailable.");
      if (fixture.registryTargetId !== undefined) {
        const linked = await tx.execute(`
          UPDATE neo_external_connections connection SET registry_target_id = target.id
          FROM neo_provider_targets target
          JOIN neo_provider_definitions provider ON provider.id = target.provider_id
          JOIN neo_workspaces workspace ON workspace.id = $1 AND workspace.environment = target.environment
          WHERE connection.workspace_id = workspace.id AND connection.id = $2
            AND target.id = $3 AND provider.provider_key = connection.provider
            AND EXISTS (SELECT 1 FROM neo_provider_revisions revision WHERE revision.target_id = target.id)`,
        [workspaceId, row.id, fixture.registryTargetId]);
        if (linked.changes !== 1) throw new NeoExternalError("blocked", "Registry target is unavailable for this connection.");
      } else if (existing?.registry_target_id) {
        await tx.execute("UPDATE neo_external_connections SET registry_target_id = NULL WHERE workspace_id = $1 AND id = $2", [workspaceId, row.id]);
      }

      const recordedKey = await tx.queryOne(
        `INSERT INTO neo_external_webhook_keys (workspace_id, connection_id, webhook_key_digest)
         VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, connection_id, webhook_key_digest) DO NOTHING RETURNING connection_id`,
        [workspaceId, row.id, digest(webhookSecret)],
      );
      if (!recordedKey) throw new NeoExternalError("invalid_input", "Reauthorization requires a fresh webhook secret.");
      if (existing) await cancelQueued(tx, existing, timestamp);
      await audit(tx, saved, existing ? "reauthorized" : "connected", `${row.id}:${row.generation}`,
        { generation: row.generation, scopeCount: input.scopes.length }, actor.actorUserId);
      return projectConnection(saved);
    });
  }

  async function inspect(actor: Actor, connectionId: string) {
    return await db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, false);
      return projectConnection(await getConnection(tx, workspaceId, connectionId));
    });
  }

  async function list(actor: Actor) {
    return await db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, false);
      const rows = await tx.query<ConnectionViewRow>(
        `SELECT id, provider, target_ref, status, scopes_json, generation, consented_at, updated_at
         FROM neo_external_connections WHERE workspace_id = $1 ORDER BY provider, target_ref`,
        [workspaceId],
      );
      return rows.map(projectConnection);
    });
  }

  async function revoke(actor: Actor, connectionId: string) {
    return await db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, true);
      const row = await getConnection(tx, workspaceId, connectionId);
      if (row.status === "revoked") return;
      await disable(tx, row, "revoked", actor.actorUserId);
    });
  }

  async function disable(tx: AppDatabase, row: ConnectionRow, status: "revoked" | "reauth_required", actorUserId: string) {
    const timestamp = now().toISOString();
    await retainPendingReceiptKey(tx, row);
    await tx.execute(
      "UPDATE neo_external_connections SET status = $3, credential_ciphertext = NULL, mcp_negotiation = NULL, updated_at = $4 WHERE workspace_id = $1 AND id = $2",
      [row.workspace_id, row.id, status, timestamp],
    );
    await cancelQueued(tx, row, timestamp);
    await audit(tx, row, status, `${row.id}:${row.generation}`, { generation: row.generation }, actorUserId);
  }

  function activeFixture(row: ConnectionRow) {
    if (row.status !== "active") return;
    return fixtureFor(row.workspace_id, { provider: row.provider, targetRef: row.target_ref });
  }

  async function enqueue(actor: Actor, input: { connectionId: string; scope: string; subjectId: string; idempotencyKey: string }) {
    if (typeof input.subjectId !== "string" || !UUID.test(input.subjectId)
      || typeof input.idempotencyKey !== "string" || !KEY.test(input.idempotencyKey)) {
      throw new NeoExternalError("invalid_input", "A subject ID and idempotency key are required.");
    }
    const enqueued = await db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, true);
      const row = await getConnection(tx, workspaceId, input.connectionId);
      const timestamp = now().toISOString();
      await markExpiredNeoExternalDispatches(tx, workspaceId, row.id, timestamp);
      const intentKey = digest(input.idempotencyKey);
      const prior = await tx.queryOne<CommandRow>(
        `SELECT id, status FROM neo_external_commands
         WHERE workspace_id = $1 AND connection_id = $2 AND idempotency_digest = $3
         ORDER BY generation, created_at, id LIMIT 1`,
        [workspaceId, row.id, intentKey],
      );
      if (prior) return { id: prior.id, status: prior.status, duplicate: true };
      const fixture = activeFixture(row);
      if (!fixture?.scopes.includes(input.scope) || !grantedScopes(row).includes(input.scope)) {
        throw new NeoExternalError("blocked", "The connection has not authorized this scope.");
      }
      if (await neoExternalIntentBlocked(tx, workspaceId, row.id, input.scope, input.subjectId)) return;
      const id = randomUUID();
      await tx.execute(
        `INSERT INTO neo_external_commands
           (id, workspace_id, connection_id, generation, idempotency_digest, scope, subject_id, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $8)`,
        [id, workspaceId, row.id, row.generation, intentKey, input.scope, input.subjectId, timestamp],
      );
      await audit(tx, row, "command_queued", id, { generation: row.generation }, actor.actorUserId);
      return { id, status: "queued" as const, duplicate: false };
    });
    if (!enqueued) throw new NeoExternalError("blocked", "An earlier attempt for this subject and scope is still in progress or its outcome is unknown.");
    return enqueued;
  }

  async function dispatch(actor: Actor, input: { connectionId: string; commandId: string }) {
    const dispatched = await db.transaction(async (tx) => {
      const workspaceId = await requireWorkspace(tx, actor, true);
      const row = await getConnection(tx, workspaceId, input.connectionId);
      const command = await tx.queryOne<CommandRow>(
        `SELECT command.id, command.generation, command.scope, command.subject_id, command.status FROM neo_external_commands command
         WHERE command.workspace_id = $1 AND command.connection_id = $2 AND command.id = $3
           AND NOT EXISTS (
             SELECT 1 FROM neo_external_commands earlier WHERE earlier.workspace_id = $1 AND earlier.connection_id = $2
               AND earlier.idempotency_digest = command.idempotency_digest AND earlier.generation < command.generation
           )`,
        [workspaceId, row.id, input.commandId],
      );
      await markExpiredNeoExternalDispatches(tx, workspaceId, row.id, now().toISOString());
      if (!command) throw new NeoExternalError("not_found", "Command not found.");
      if (command.status !== "queued") return { id: command.id, status: command.status };
      const fixture = activeFixture(row);
      if (row.generation !== command.generation || !fixture?.scopes.includes(command.scope)
        || !grantedScopes(row).includes(command.scope)) {
        throw new NeoExternalError("blocked", "Sandbox dispatch is unavailable.");
      }
      if (await neoExternalIntentBlocked(tx, workspaceId, row.id, command.scope, command.subject_id, command.id)) return;
      const credentials = unseal(row);
      const request: NeoExternalCommand = {
        contract: NEO_EXTERNAL_CONTRACT, id: command.id, generation: command.generation,
        provider: row.provider, targetRef: row.target_ref, scope: command.scope, subjectId: command.subject_id,
      };
      const status = credentials && dispatchFixture(fixture, request, credentials.token);
      if (!status) {
        await disable(tx, row, "reauth_required", actor.actorUserId);
        return { id: command.id, status: "cancelled" as const };
      }
      await tx.execute(
        "UPDATE neo_external_commands SET status = $4, updated_at = $5, dispatch_outcome = 'answered' WHERE workspace_id = $1 AND connection_id = $2 AND id = $3",
        [workspaceId, row.id, command.id, status, now().toISOString()],
      );
      await audit(tx, row, "command_dispatched", command.id, { status }, actor.actorUserId);
      return { id: command.id, status };
    });
    if (!dispatched) throw new NeoExternalError("blocked", "An earlier attempt for this subject and scope is still in progress or its outcome is unknown.");
    return dispatched;
  }

  async function receiveWebhook(input: { connectionId: string; timestamp: string; signature: string; rawBody: Buffer }) {
    const ignored = { outcome: "ignored" as const };
    const received = now();
    if (!Buffer.isBuffer(input.rawBody) || input.rawBody.length > 4096
      || !UUID.test(input.connectionId) || !DIGEST.test(input.signature) || !/^\d{13}$/.test(input.timestamp)
      || Math.abs(received.getTime() - Number(input.timestamp)) > SIGNING_WINDOW_MS) return ignored;
    // Keep the bytes verified here identical to the bytes parsed later, even across database awaits.
    const rawBody = Buffer.from(input.rawBody);
    const { connectionId, signature, timestamp } = input;
    return await db.transaction(async (tx) => {
      const target = await tx.queryOne<{ workspace_id: string }>("SELECT workspace_id FROM neo_external_connections WHERE id = $1", [connectionId]);
      if (!target || !await lockSandboxWorkspace(tx, target.workspace_id)) return ignored;
      const row = await getConnection(tx, target.workspace_id, connectionId);
      const event = parseEvent(rawBody);
      if (!event || event.provider !== row.provider || event.targetRef !== row.target_ref
        || event.connectionId !== row.id) return ignored;
      const retained = await tx.queryOne<{ receipt_secret_ciphertext: string }>(
        `SELECT receipt_secret_ciphertext FROM neo_external_webhook_keys
         WHERE workspace_id = $1 AND connection_id = $2 AND receipt_generation = $3`,
        [row.workspace_id, row.id, event.generation],
      );
      const current = event.generation === row.generation ? activeFixture(row) : undefined;
      const credentials = current ? unseal(row) : undefined;
      const secret = retained ? decrypt(receiptAad(row, event.generation), retained.receipt_secret_ciphertext)
        : credentials && current && equalDigest(digest(credentials.token), current.credentialDigest) ? credentials.webhookSecret
        : undefined;
      if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) return ignored;
      const expected = createHmac("sha256", Buffer.from(secret, "hex")).update(timestamp + ".").update(rawBody).digest("hex");
      if (!equalDigest(signature, expected)) return ignored;
      const command = await tx.queryOne<CommandRow>(
        `SELECT id, generation, scope, subject_id, status FROM neo_external_commands
         WHERE workspace_id = $1 AND connection_id = $2 AND id = $3 AND generation = $4`,
        [row.workspace_id, row.id, event.commandId, event.generation],
      );
      if (!command) return ignored;
      const receiptKey = digest(event.eventId);
      const bodyDigest = digest(rawBody);
      const prior = await tx.queryOne<{ body_digest: string }>(
        `SELECT body_digest FROM neo_external_receipts
         WHERE workspace_id = $1 AND connection_id = $2 AND generation = $3 AND event_digest = $4`,
        [row.workspace_id, row.id, event.generation, receiptKey],
      );
      if (prior) return prior.body_digest === bodyDigest ? { outcome: "duplicate" as const } : ignored;
      if (command.status !== "awaiting_receipt") return ignored;
      const receivedAt = received.toISOString();
      await tx.execute(
        `INSERT INTO neo_external_receipts
           (workspace_id, connection_id, generation, command_id, event_digest, body_digest, status, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [row.workspace_id, row.id, event.generation, command.id, receiptKey, bodyDigest, event.status, receivedAt],
      );
      await markExpiredNeoExternalDispatches(tx, row.workspace_id, row.id, receivedAt);
      await updateCommand(tx, row, command.id, event.status, receivedAt);
      await pruneNeoExternalReceiptKey(tx, row.workspace_id, row.id, event.generation);
      await audit(tx, row, "command_reconciled", command.id, { status: event.status, generation: event.generation });
      return { outcome: "accepted" as const };
    });
  }

  return { connect, inspect, list, listPendingReceipts, closeUnknown, revoke, enqueue, dispatch, receiveWebhook };
}

function dispatchFixture(fixture: NeoExternalFixture, command: NeoExternalCommand, token: string) {
  if (fixture.provider === command.provider && fixture.targetRef === command.targetRef && fixture.scopes.includes(command.scope)
    && equalDigest(digest(token), fixture.credentialDigest)) return fixture.outcome;
}

async function updateCommand(db: AppDatabase, row: ConnectionRow, commandId: string, status: CommandStatus, now: string) {
  await db.execute(
    `UPDATE neo_external_commands SET status = $4, updated_at = $5, dispatch_outcome = COALESCE(dispatch_outcome, 'answered')
     WHERE workspace_id = $1 AND connection_id = $2 AND id = $3`,
    [row.workspace_id, row.id, commandId, status, now],
  );
}

export async function pruneNeoExternalReceiptKey(tx: AppDatabase, workspaceId: string, connectionId: string, generation: number) {
  await tx.execute(
    `UPDATE neo_external_webhook_keys SET receipt_generation = NULL, receipt_secret_ciphertext = NULL
     WHERE workspace_id = $1 AND connection_id = $2 AND receipt_generation = $3
     AND NOT EXISTS (
       SELECT 1 FROM neo_external_commands WHERE workspace_id = $1 AND connection_id = $2
       AND generation = $3 AND status = 'awaiting_receipt'
     )`, [workspaceId, connectionId, generation],
  );
}

/** Call under the scope's connection lock. No command data goes into the audit event. */
export async function markExpiredNeoExternalDispatches(tx: AppDatabase, workspaceId: string, connectionId: string, now: string) {
  const expired = await tx.query<{ id: string; generation: number }>(
    `UPDATE neo_external_commands SET dispatch_outcome = 'unknown', updated_at = $3
     WHERE workspace_id = $1 AND connection_id = $2 AND status = 'awaiting_receipt'
       AND dispatch_outcome IS NULL AND dispatch_deadline_at <= $3::timestamptz RETURNING id, generation`,
    [workspaceId, connectionId, now],
  );
  for (const command of expired) {
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId, actor: { type: "system" }, action: "neo.external.command_outcome_unknown",
      subjectType, subjectId: connectionId, correlationId: command.id,
      metadata: { generation: command.generation, code: "deadline" },
    });
  }
}

export async function neoExternalIntentBlocked(
  tx: AppDatabase, workspaceId: string, connectionId: string, scope: string, subjectId: string, commandId?: string,
) {
  return await tx.queryOne(
    `SELECT 1 FROM neo_external_commands
     WHERE workspace_id = $1 AND connection_id = $2 AND scope = $3 AND subject_id = $4
       AND status = 'awaiting_receipt' AND unknown_closed_at IS NULL
       AND (dispatch_outcome IS NULL OR dispatch_outcome = 'unknown')
       AND ($5::text IS NULL OR id <> $5) LIMIT 1`,
    [workspaceId, connectionId, scope, subjectId, commandId ?? null],
  );
}
