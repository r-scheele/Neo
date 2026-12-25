import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { enqueueOutboxCommand, lockMessageClaim, NEO_BROWSER_STEP, type OutboxCommand } from "../shared/durable-queue";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation,
  defineDomainConfirmationRegistration, DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  getDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

const SUBJECT = "neo_browser_run";
const KEY = /^[a-zA-Z0-9_-]{1,96}$/;
const ORIGIN = /^http:\/\/127\.0\.0\.1:948[1-9]$/;
const COST = { inspect: 1, submit: 2, verify: 1 } as const;
const RESPONSE_LIMIT = 64 * 1024;
const REQUEST_HEADERS = ["accept", "content-type", "x-fixture-authorization"];
type Phase = keyof typeof COST;
type Status = "queued" | "awaiting_confirmation" | "human_control" | "verified" | "blocked" | "stopped";
type Actor = { workspaceId: string; actorUserId: string };
type Row = {
  id: string; workspace_id: string; actor_user_id: string; request_digest: string; origin: string;
  credential_ref: string; status: Status; phase: Phase; revision: number; confirmation_id: string | null;
  step_claim: string | null; submit_pending: boolean;
  steps_used: number; cost_used: number; step_limit: number; cost_limit: number; deadline: string; failure: string | null;
};
type FixtureBinding = { workspaceId: string; origin: string; credentialRef: string };

// This adapter executes only the named operations in an isolated synthetic fixture.
// All network requests must use the runtime transport. Resolve the scoped fixture credential
// and close the isolated session on abort before returning.
export interface NeoBrowserFixtureAdapter {
  execute(input: FixtureBinding & {
    runId: string; phase: Phase; signal: AbortSignal; enabled: () => boolean;
    request: (url: string, init?: Pick<RequestInit, "method" | "headers" | "body"> & {
      reserveSubmit?: (tx: AppDatabase) => Promise<boolean>;
      submitNotSent?: (reason: "stopped_before_fetch" | "connection_refused") => Promise<void>;
    }) => Promise<Response>;
  }): Promise<boolean>;
}

const confirmation = defineDomainConfirmationRegistration<"neo-browser", "submit", { binding: string }>({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  domain: "neo-browser",
  actionContractVersion: "neo-browser-fixture-v1",
  codecs: {
    submit: {
      payloadSchemaVersion: "neo-browser-submit-v1",
      validate(facts) {
        if (!/^[a-f0-9]{64}$/.test(facts.binding)) throw new Error("Invalid browser confirmation binding.");
      },
    },
  },
});

class BrowserRunError extends Error {
  constructor(readonly code: "invalid_input" | "forbidden" | "not_found" | "conflict" | "blocked") {
    super(`Browser fixture run: ${code}.`);
  }
}

function digest(...values: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function view(row: Row) {
  return {
    id: row.id, status: row.status, checkpoint: row.phase, stepsUsed: row.steps_used, stepLimit: row.step_limit,
    costUsed: row.cost_used, costLimit: row.cost_limit, deadline: row.deadline, failure: row.failure,
    receipt: row.status === "verified" ? row.id : null,
  };
}

function terminal(row: Row) {
  return row.status === "verified" || row.status === "blocked" || row.status === "stopped";
}

async function audit(db: AppDatabase, row: Row, action: string, now: string, actorUserId?: string, attemptedPhase?: Phase) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: row.workspace_id, actor: actorUserId ? { type: "user", userId: actorUserId } : { type: "system" },
    action: `neo.browser.${action}`, subjectType: SUBJECT, subjectId: row.id, correlationId: row.id,
    now,
    metadata: { checkpoint: row.phase, status: row.status, steps: row.steps_used, cost: row.cost_used, failure: row.failure,
      ...(attemptedPhase ? { attemptedPhase } : {}) },
  });
}

export function createNeoBrowserFixtureRuntime(db: AppDatabase, config: {
  environment: "local" | "test"; enabled: () => boolean; fixture: FixtureBinding;
  adapter: NeoBrowserFixtureAdapter; now?: () => Date; applicationReceipts?: true;
}) {
  const fixture = { ...config.fixture };
  if (!ORIGIN.test(fixture.origin) || !KEY.test(fixture.credentialRef)) throw new BrowserRunError("invalid_input");
  const clock = config.now ?? (() => new Date());
  const now = () => clock().toISOString();
  const enabled = () => (config.environment === "local" || config.environment === "test") && config.enabled() === true;
  const inFlight = new Map<string, AbortController>();

  async function authorize(tx: AppDatabase, actor: Actor) {
    const context = await resolveNeoCoreTenantContext(tx, {
      actorUserId: actor.actorUserId, workspaceId: actor.workspaceId, permission: "workspace.read",
    });
    const workspace = await tx.queryOne(
      "SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' AND environment IN ('local', 'test') FOR SHARE",
      [context.workspaceId],
    );
    if (!workspace || !context.authorization.owner || context.workspaceId !== fixture.workspaceId) {
      throw new BrowserRunError("forbidden");
    }
    return context;
  }

  async function find(tx: AppDatabase, actor: Actor, runId: string) {
    return await tx.queryOne<Row>(
      "SELECT * FROM neo_browser_runs WHERE workspace_id = $1 AND actor_user_id = $2 AND id = $3 FOR UPDATE",
      [actor.workspaceId, actor.actorUserId, runId],
    );
  }

  async function withRun<T>(actor: Actor, id: string, action: (tx: AppDatabase, row: Row) => Promise<T>): Promise<T> {
    return await db.transaction(async (tx) => {
      await authorize(tx, actor);
      const row = await find(tx, actor, id);
      if (!row) throw new BrowserRunError("not_found");
      return await action(tx, row);
    });
  }

  async function save(tx: AppDatabase, row: Row) {
    await tx.execute(
      `UPDATE neo_browser_runs SET status = $2, phase = $3, revision = $4, confirmation_id = $5, steps_used = $6,
        cost_used = $7, failure = $8, step_claim = $9, submit_pending = $10 WHERE id = $1 AND workspace_id = $11`,
      [row.id, row.status, row.phase, row.revision, row.confirmation_id, row.steps_used, row.cost_used, row.failure,
        row.step_claim, row.submit_pending, row.workspace_id],
    );
  }

  function actorFor(row: Row): Actor {
    return { workspaceId: row.workspace_id, actorUserId: row.actor_user_id };
  }

  async function schedule(tx: AppDatabase, row: Row, at: string) {
    row.status = "queued";
    row.revision++;
    await save(tx, row);
    await enqueueOutboxCommand(tx, {
      tenantId: row.workspace_id,
      domain: confirmation.domain, commandContractVersion: "neo-browser-step-v1", commandType: NEO_BROWSER_STEP,
      aggregateType: SUBJECT, aggregateId: row.id, payload: { revision: row.revision },
      idempotencyKey: `neo-browser:${row.id}:${row.revision}`, orderingSequence: row.revision,
      provider: "local-fixture", now: at,
    });
  }

  async function block(tx: AppDatabase, row: Row, reason: string, at: string) {
    row.status = "blocked";
    if (row.submit_pending) await markSubmitUncertain(tx, row, at);
    if (row.failure !== "submit_uncertain") row.failure = reason;
    await finishReview(tx, row, at);
    await save(tx, row);
    await audit(tx, row, "blocked", at);
  }

  async function markSubmitUncertain(tx: AppDatabase, row: Row, at: string) {
    row.submit_pending = false;
    if (row.failure === "submit_uncertain") return;
    row.failure = "submit_uncertain";
    await audit(tx, row, "submit_uncertain", at, undefined, "submit");
  }

  async function start(actor: Actor, input: {
    requestId: string; origin: string; credentialRef: string; stepLimit: number; costLimit: number; timeLimitMs: number;
  }) {
    if (typeof input.requestId !== "string" || !KEY.test(input.requestId) || input.origin !== fixture.origin || input.credentialRef !== fixture.credentialRef
      || !bounded(input.stepLimit, 12) || !bounded(input.costLimit, 24) || !bounded(input.timeLimitMs, 120_000)) {
      throw new BrowserRunError("invalid_input");
    }
    if (!enabled()) throw new BrowserRunError("blocked");

    return await db.transaction(async (tx) => {
      await authorize(tx, actor);
      const at = now();
      const id = randomUUID();
      const key = digest(input.origin, input.credentialRef, input.stepLimit, input.costLimit, input.timeLimitMs);
      const inserted = await tx.queryOne<Row>(
        `INSERT INTO neo_browser_runs
         (id, workspace_id, actor_user_id, request_id, request_digest, origin, credential_ref, status, phase, revision, step_limit, cost_limit, deadline)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', 'inspect', 1, $8, $9, $10)
         ON CONFLICT (workspace_id, actor_user_id, request_id) DO NOTHING RETURNING *`,
        [id, actor.workspaceId, actor.actorUserId, input.requestId, key, fixture.origin, fixture.credentialRef,
          input.stepLimit, input.costLimit, new Date(Date.parse(at) + input.timeLimitMs).toISOString()],
      );
      if (!inserted) {
        const existing = await tx.queryOne<Row>(
          "SELECT * FROM neo_browser_runs WHERE workspace_id = $1 AND actor_user_id = $2 AND request_id = $3",
          [actor.workspaceId, actor.actorUserId, input.requestId],
        );
        if (!existing || existing.request_digest !== key) throw new BrowserRunError("conflict");
        return view(existing);
      }
      await schedule(tx, inserted, at);
      await audit(tx, inserted, "started", at, actor.actorUserId);
      return view(inserted);
    });
  }

  function binding(row: Row) {
    return digest(row.id, row.workspace_id, row.actor_user_id, row.origin, row.credential_ref, row.request_digest);
  }

  function requireReview(row: Row, sessionId: string) {
    if (!enabled() || row.deadline <= now()) throw new BrowserRunError("blocked");
    if (row.status !== "awaiting_confirmation" || typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 200) {
      throw new BrowserRunError("conflict");
    }
    return {
      tenantId: row.workspace_id, actorId: row.actor_user_id, subjectId: row.id,
      sessionId: digest(row.id, row.actor_user_id, sessionId),
    };
  }

  async function preview(actor: Actor, id: string, sessionId: string) {
    return await withRun(actor, id, async (tx, row) => {
      const review = await createDomainConfirmation(tx, confirmation, {
        ...requireReview(row, sessionId), actionType: "submit", subjectType: SUBJECT,
        payload: { binding: binding(row) }, displayedSummary: "Submit the synthetic form once using the local browser fixture.",
        expiresAt: row.deadline, idempotencyKey: `neo-browser-review:${randomUUID()}`, now: now(), supersedeScope: "subject_action",
      });
      row.confirmation_id = review.confirmation.id;
      await save(tx, row);
      return { token: review.token, summary: review.confirmation.displayedSummary, expiresAt: row.deadline };
    });
  }

  async function confirm(actor: Actor, id: string, input: { sessionId: string; token: string; eventId: string }) {
    if (typeof input.token !== "string" || typeof input.eventId !== "string" || !KEY.test(input.eventId)) {
      throw new BrowserRunError("invalid_input");
    }
    return await withRun(actor, id, async (tx, row) => {
      const at = now();
      const accepted = await claimDomainConfirmation(tx, confirmation, {
        ...requireReview(row, input.sessionId), token: input.token, confirmationEventId: input.eventId, now: at,
      });
      if (accepted.id !== row.confirmation_id || accepted.payload.binding !== binding(row)) throw new BrowserRunError("conflict");
      await schedule(tx, row, at);
      await audit(tx, row, "confirmed", at, actor.actorUserId);
      return view(row);
    });
  }

  async function control(actor: Actor, id: string, action: "takeover" | "handback" | "stop") {
    let interrupt: AbortController | undefined;
    const result = await withRun(actor, id, async (tx, row) => {
      const at = now();
      if (!terminal(row)) {
        if (action !== "handback" && row.step_claim) interrupt = inFlight.get(row.step_claim);
        if (action === "stop") {
          row.status = "stopped";
          row.revision++;
          if (row.submit_pending) await markSubmitUncertain(tx, row, at);
          await finishReview(tx, row, at);
        } else if (!enabled() || row.deadline <= at) {
          await block(tx, row, "unavailable", at);
          return view(row);
        } else if (action === "takeover" && row.status !== "human_control") {
          row.status = "human_control";
          row.revision++;
          if (row.submit_pending) await markSubmitUncertain(tx, row, at);
        } else if (action === "handback" && row.status === "human_control") {
          const accepted = await claimedConfirmation(tx, row);
          if (row.phase === "submit" && !accepted) row.status = "awaiting_confirmation";
          else await schedule(tx, row, at);
        } else {
          throw new BrowserRunError("conflict");
        }
        await save(tx, row);
        await audit(tx, row, action, at, actor.actorUserId);
      }
      return view(row);
    });
    interrupt?.abort();
    return result;
  }

  async function claimedConfirmation(tx: AppDatabase, row: Row) {
    const review = await executingReview(tx, row);
    return review && review.expiresAt > now() ? review : undefined;
  }

  async function executingReview(tx: AppDatabase, row: Row) {
    if (!row.confirmation_id) return;
    const review = await getDomainConfirmation(tx, confirmation, { tenantId: row.workspace_id, id: row.confirmation_id });
    if (review.status === "executing" && review.subjectId === row.id
      && review.actorId === row.actor_user_id && review.payload.binding === binding(row)) return review;
  }

  async function finishReview(tx: AppDatabase, row: Row, at: string) {
    const review = await executingReview(tx, row);
    if (review) await completeDomainConfirmation(tx, confirmation, {
      tenantId: row.workspace_id, id: review.id,
      result: { status: row.status, receipt: row.status === "verified" ? row.id : null,
        ...(row.failure === "submit_uncertain" ? { failure: row.failure } : {}) }, now: at,
    });
  }

  async function current(tx: AppDatabase, command: OutboxCommand) {
    if (command.commandType !== NEO_BROWSER_STEP || command.domain !== confirmation.domain || command.commandContractVersion !== "neo-browser-step-v1"
      || command.tenantId !== fixture.workspaceId) return;
    // Workspace locks precede run locks on both worker and actor paths.
    await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [command.tenantId]);
    const row = await tx.queryOne<Row>(
      "SELECT * FROM neo_browser_runs WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [command.tenantId, command.aggregateId],
    );
    if (!row || row.status !== "queued" || row.revision !== (command.payload as { revision?: number })?.revision) return;
    const lease = await lockMessageClaim(tx, command);
    if (!lease || lease <= now()) return;
    return row;
  }

  async function refusal(tx: AppDatabase, row: Row, phase: Phase, command: OutboxCommand, at: string) {
    if (!enabled() || row.deadline <= at) return "unavailable";
    if (row.credential_ref !== fixture.credentialRef || row.origin !== fixture.origin) return "fixture_scope";
    // A receipt lookup also requires the same approval as the original submission.
    if (phase !== "inspect" && !await claimedConfirmation(tx, row)) return "confirmation";
    if (command.attempts > command.maxAttempts) return "attempt_limit";
  }

  async function workerRefusal(tx: AppDatabase, row: Row, phase: Phase, command: OutboxCommand, at: string) {
    try {
      await authorize(tx, actorFor(row));
    } catch (error) {
      if (!(error instanceof BrowserRunError) && !(error instanceof NeoTenantIsolationError)) throw error;
      return "actor_scope";
    }
    return await refusal(tx, row, phase, command, at);
  }

  async function browserStep(command: OutboxCommand): Promise<void> {
    const claim = digest(command.id, command.leaseOwner, command.leaseExpiresAt, command.attempts);
    const controller = new AbortController();
    const { signal } = controller;
    try {
      const reservation = await db.transaction(async (tx) => {
        const row = await current(tx, command);
        if (!row || row.step_claim === claim) return;
        const at = now();
        const phase = row.phase;
        const reason = await workerRefusal(tx, row, phase, command, at);
        const stepsNeeded = phase === "submit" ? 2 : 1;
        const costNeeded = COST[phase] + (phase === "submit" ? COST.verify : 0);
        if (reason || row.steps_used + stepsNeeded > row.step_limit || row.cost_used + costNeeded > row.cost_limit) {
          await block(tx, row, reason ?? "budget", at);
          return;
        }
        row.steps_used++;
        row.cost_used += COST[phase];
        row.step_claim = claim;
        // A worker recovering a committed submit reservation may only check its receipt.
        if (phase === "submit") row.phase = "verify";
        if (phase === "verify" && row.submit_pending) await markSubmitUncertain(tx, row, at);
        await save(tx, row);
        if (command.attempts > 1) await audit(tx, row, "recovered", at);
        await audit(tx, row, `${phase}_reserved`, at);
        inFlight.set(claim, controller);
        return { row, phase };
      });
      if (!reservation) return;

      const { row: reserved, phase } = reservation;
      const result = await executeAdapter(reserved, phase, command, claim, controller);
      await db.transaction(async (tx) => {
        const row = await current(tx, command);
        const at = now();
        if (!row || row.step_claim !== claim) {
          await auditDiscard(tx, reserved, result.navigationDenied ? "navigation_blocked" : "adapter_result_discarded", at, claim);
          return;
        }
        const reason = await workerRefusal(tx, row, phase, command, at);
        if (result.navigationDenied) await audit(tx, row, "navigation_blocked", at);
        if (signal.aborted && !result.navigationDenied) await audit(tx, row, "adapter_aborted", at);
        if (phase === "submit" && result.invoked && !result.success && !result.navigationDenied) {
          await markSubmitUncertain(tx, row, at);
        }
        if (result.navigationDenied || reason || signal.aborted) {
          await block(tx, row, result.navigationDenied ? "navigation_blocked" : reason ?? "fixture_unverified", at);
        } else if (phase === "submit") {
          row.submit_pending = false;
          await schedule(tx, row, at);
          if (result.success) await audit(tx, row, "submit_reported", at);
        } else if (!result.success) {
          await block(tx, row, "fixture_unverified", at);
        } else if (phase === "inspect") {
          row.status = "awaiting_confirmation";
          row.phase = "submit";
          await save(tx, row);
          await audit(tx, row, "awaiting_confirmation", at);
        } else {
          row.status = "verified";
          row.failure = null;
          await finishReview(tx, row, at);
          await save(tx, row);
          await audit(tx, row, "verified", at);
        }
      });
    } finally {
      if (inFlight.get(claim) === controller) inFlight.delete(claim);
    }
  }

  async function auditDiscard(db: AppDatabase, reserved: Row, action: string, at: string, claim?: string) {
    const row = await find(db, actorFor(reserved), reserved.id);
    if (!row) return;
    if (claim && row.step_claim === claim && row.submit_pending) {
      await markSubmitUncertain(db, row, at);
      await save(db, row);
    }
    await audit(db, row, action, at);
  }

  async function executeAdapter(
    reserved: Row, phase: Phase, command: OutboxCommand, claim: string, controller: AbortController,
  ) {
    const { signal } = controller;
    const expires = Math.min(Date.parse(reserved.deadline), Date.parse(command.leaseExpiresAt ?? ""));
    const windowMs = Math.min(4_000, expires - clock().getTime());
    const started = performance.now();
    let navigationDenied = false;
    let closed = false;
    const active = () => !signal.aborted && enabled() && clock().getTime() < expires && performance.now() - started < windowMs;
    const denyNavigation = () => {
      navigationDenied = true;
      controller.abort();
      throw new BrowserRunError("blocked");
    };
    const request: Parameters<NeoBrowserFixtureAdapter["execute"]>[0]["request"] = async (url, init) => {
      if (closed || !active()) throw new BrowserRunError("blocked");
      const target = URL.parse(url);
      if (!target || target.protocol !== "http:" || target.origin !== reserved.origin || target.username || target.password) {
        return denyNavigation();
      }
      const form = `/form?run=${reserved.id}`;
      const method = init?.method ?? "GET";
      const allowedPaths = phase === "verify" ? [`/receipt?run=${reserved.id}`]
        : phase === "inspect" ? [form, `/document?run=${reserved.id}`] : [form];
      const path = target.pathname + target.search;
      if (method === "GET" ? !allowedPaths.includes(path)
        : method !== "POST" || phase !== "submit" || path !== `/submit?run=${reserved.id}`) return denyNavigation();
      const supplied = new Headers(init?.headers);
      const headers = new Headers();
      for (const name of REQUEST_HEADERS) {
        const value = supplied.get(name);
        if (value !== null) headers.set(name, value);
      }
      const allowed = await db.transaction(async (tx) => {
        const row = await current(tx, command);
        if (row?.step_claim !== claim || await workerRefusal(tx, row, phase, command, now())) return false;
        if (method === "POST") {
          if (row.submit_pending || (init?.reserveSubmit && !await init.reserveSubmit(tx))) return false;
          // Stop can commit as soon as this transaction ends, before fetch sends the POST.
          row.submit_pending = true;
          await save(tx, row);
        }
        return true;
      });
      if (!allowed) throw new BrowserRunError("blocked");
      if (closed || !active()) {
        if (method === "POST") await init?.submitNotSent?.("stopped_before_fetch");
        throw new BrowserRunError("blocked");
      }
      let response: Response;
      try {
        if (method === "POST") {
          const payload = new Response(init?.body);
          const body = await payload.blob();
          if (closed || !active()) {
            await init?.submitNotSent?.("stopped_before_fetch");
            throw new BrowserRunError("blocked");
          }
          const contentType = payload.headers.get("content-type");
          if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
          headers.set("content-length", String(body.size));
          // A one-shot stream prevents fetch from replaying a POST after a 421.
          response = await fetch(target, { method, headers, body: body.stream(), duplex: "half", signal, redirect: "manual" });
        } else {
          response = await fetch(target, { method, headers, body: init?.body, signal, redirect: "manual" });
        }
      } catch (error) {
        const cause = error instanceof TypeError ? error.cause as NodeJS.ErrnoException | undefined : undefined;
        // A refused TCP connection to the exact loopback endpoint has sent no HTTP request.
        if (method === "POST" && cause?.code === "ECONNREFUSED") await init?.submitNotSent?.("connection_refused");
        throw error;
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        denyNavigation();
      }
      if (!response.body) return response;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > RESPONSE_LIMIT) throw new BrowserRunError("blocked");
        chunks.push(chunk);
      }
      return new Response(Buffer.concat(chunks, size), {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    };
    if (!active()) {
      controller.abort();
      return { success: false, navigationDenied, invoked: false };
    }
    const timer = setTimeout(() => controller.abort(), windowMs);
    let invoked = false;
    try {
      const aborted = new Promise<false>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true }));
      const adapter = Promise.resolve()
        .then(() => {
          if (!active()) return false;
          invoked = true;
          return config.adapter.execute({ ...fixture, runId: reserved.id, phase, signal, enabled: active, request });
        })
        .then(async (success) => {
          if (active()) return success === true;
          controller.abort();
          if (!navigationDenied) {
            // The abort itself is audited at settlement, even if this detached audit cannot run.
            await auditDiscard(db, reserved, "adapter_late_result", now()).catch(() => undefined);
          }
          return false;
        }, () => false); // Adapter errors may include private page data.
      const success = await Promise.race([adapter, aborted]);
      if (!active()) controller.abort();
      return { success: success && !signal.aborted, navigationDenied, invoked };
    } finally {
      closed = true;
      clearTimeout(timer);
    }
  }

  return {
    start, preview, confirm, browserStep: { workspaceId: fixture.workspaceId, execute: browserStep },
    get: (actor: Actor, id: string) => withRun(actor, id, async (_tx, row) => view(row)),
    reconcileReceipt: (actor: Actor, id: string, settle: (tx: AppDatabase) => Promise<boolean>) =>
      withRun(actor, id, async (tx, row) => {
        if (!config.applicationReceipts || !enabled() || row.phase !== "verify"
          || (row.status !== "blocked" && row.status !== "stopped") || !await settle(tx)) return false;
        const at = now();
        row.status = "verified";
        row.failure = null;
        await save(tx, row);
        await audit(tx, row, "receipt_reconciled", at, actor.actorUserId);
        return true;
      }),
    takeover: (actor: Actor, id: string) => control(actor, id, "takeover"),
    handback: (actor: Actor, id: string) => control(actor, id, "handback"),
    stop: (actor: Actor, id: string) => control(actor, id, "stop"),
  };
}

function bounded(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}
