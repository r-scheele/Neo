import { createHmac } from "node:crypto";
import { adminSessionContext } from "../commerce/admin-auth";
import type { AppDatabase } from "../shared/db";
import { NEO_PROVIDER_CAPABILITY } from "../shared/durable-queue";
import type { ManagedReminderRuntime } from "../neo-core/provider-lifecycle-reminder";
import type { FixtureReminderReceipt } from "../neo-core/provider-fixture-receipt";
import type { WebResponse } from "./web";

/**
 * Trusted, fixture-only HTTP handlers under /internal/provider-lifecycle-fixture. Registered only when the isolated
 * fixture is injected (default off) and in APP_ENV=local/test. They resolve the current session and CSRF, read a
 * server-validated workspace scope, and call the composed reminder runtime. No live provider is ever invoked.
 */

const JSON_HEADERS = { "Cache-Control": "no-store" };

function json(status: number, value: unknown): WebResponse {
  return { status, contentType: "application/json; charset=utf-8", body: JSON.stringify(value), headers: JSON_HEADERS };
}

function fail(status: number, error: string): WebResponse {
  return json(status, { ok: false, error });
}

type FixtureContext = {
  runtime?: ManagedReminderRuntime;
  cookie?: string;
  secret?: string;
  body: string;
};

function csrfValid(secret: string | undefined, token: unknown, sessionId: string): boolean {
  if (typeof token !== "string" || !token || !secret) return false;
  const expected = `${sessionId}.${csrfProof(sessionId, secret)}`;
  const left = Buffer.from(token);
  const right = Buffer.from(expected);
  return left.length === right.length && left.equals(right);
}

function csrfProof(sessionId: string, secret: string): string {
  return createHmac("sha256", secret).update(`csrf:${sessionId}`).digest("base64url");
}

function readObject(body: string): Record<string, unknown> {
  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as Record<string, unknown>;
  } catch {
    return {};
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function neoProviderLifecycleFixtureResponse(
  db: AppDatabase, method: string, parts: string[], body: string, ctx: FixtureContext,
): Promise<WebResponse | undefined> {
  const runtime = ctx.runtime;
  if (!runtime) return undefined;
  if (method !== "POST") return json(405, { ok: false, error: "Method not allowed." });
  const session = await adminSessionContext(db, ctx.cookie, ctx.secret);
  if (!session) return fail(403, "A current admin session is required.");
  const input = readObject(body);
  if (!csrfValid(ctx.secret, input.csrfToken, session.session.id)) {
    return fail(403, "Security check failed. Refresh the page and try again.");
  }
  const workspaceId = text(input.workspaceId);
  const targetId = text(input.targetId);
  const scope = {
    actorUserId: session.user.id, workspaceId, targetId,
    subjectId: text(input.subjectId), sessionId: session.session.id,
    purpose: text(input.purpose), revision: text(input.revision), idempotencyKey: text(input.idempotencyKey),
  };
  if (!workspaceId || !targetId || !scope.subjectId || !scope.sessionId || !scope.purpose || !scope.revision || !scope.idempotencyKey) {
    return fail(400, "A complete workspace scope is required.");
  }

  const [noun, verb, commandId] = parts;
  if (noun === "calendar" && verb === "read") {
    return json(200, { ok: true, ...await runtime.readCalendar({ ...scope, calendarId: text(input.calendarId) }) });
  }
  if (noun === "reminder" && verb === "review") {
    const reminderInput = input.input;
    if (!reminderInput || typeof reminderInput !== "object" || Array.isArray(reminderInput)) return fail(400, "Reminder input is required.");
    const value = reminderInput as Record<string, unknown>;
    return json(200, {
      ok: true,
      result: await runtime.reviewReminder(scope, { title: text(value.title), dueAt: text(value.dueAt) },
        { summary: text(input.summary), expiresAt: text(input.expiresAt) }),
    });
  }
  if (noun === "reminder" && verb === "confirm") {
    const reminderInput = input.input;
    const approval = input.approval;
    if (!reminderInput || typeof reminderInput !== "object" || Array.isArray(reminderInput)
        || !approval || typeof approval !== "object" || Array.isArray(approval)) return fail(400, "Reminder input and approval are required.");
    const value = reminderInput as Record<string, unknown>;
    const approved = approval as Record<string, unknown>;
    return json(200, {
      ok: true,
      result: await runtime.confirmReminder(scope, { title: text(value.title), dueAt: text(value.dueAt) },
        { id: text(approved.id), token: text(approved.token), eventId: text(approved.eventId) }),
    });
  }
  if (noun === "reminder" && verb === "recover") {
    if (!commandId) return fail(400, "A reminder command id is required.");
    return json(200, {
      ok: true,
      result: await runtime.recoverReminder({
        commandId, note: text(input.note) || "Fixture reminder recovery",
        actor: { actorType: "admin", actorId: session.user.id },
      }),
    });
  }
  return undefined;
}

/** Signed reminder receipt callback: verify the raw bytes before any lookup or recovery. */
export async function neoProviderLifecycleFixtureReceiptResponse(
  db: AppDatabase, runtime: ManagedReminderRuntime, rawBody: Buffer, signature: string | undefined, timestamp: string | undefined,
): Promise<WebResponse> {
  let receipt: FixtureReminderReceipt;
  try {
    receipt = runtime.verifyReceipt(rawBody, signature ?? "", timestamp ?? "");
  } catch (error) {
    return fail(401, error instanceof Error ? error.message : "Invalid fixture reminder receipt.");
  }
  const command = await db.queryOne<{ id: string }>(
    `SELECT id FROM outbox_commands WHERE tenant_id = $1 AND command_type = $2
       AND response_json::jsonb ->> 'attempt' = $3`,
    [receipt.workspaceId, NEO_PROVIDER_CAPABILITY, receipt.originalAttempt],
  );
  if (!command) return fail(404, "No reminder attempt matches the verified receipt.");
  const result = await runtime.recoverReminder({
    commandId: command.id, note: "Verified fixture reminder receipt",
    actor: { actorType: "system", actorId: "provider-lifecycle-fixture" },
    resolveReceipt: async (cmd, pin, attempt) => {
      const generation = (cmd.payload as { connectionGeneration?: number }).connectionGeneration;
      if (receipt.workspaceId !== cmd.tenantId || receipt.targetId !== cmd.provider
          || receipt.revisionId !== pin.revisionId || receipt.operationKey !== pin.operation
          || receipt.revocationFence !== pin.fence || receipt.originalAttempt !== attempt
          || receipt.connectionGeneration !== generation) return undefined;
      return { reference: receipt.attemptId, observedAt: receipt.observedAt, connectionGeneration: receipt.connectionGeneration };
    },
  });
  return json(200, { ok: true, result });
}
