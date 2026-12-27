import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  AmbiguousProviderError, TransientProviderError, claimNextOutboxCommand, completeOutboxCommand, deferOutboxCommand, enqueueOutboxCommand,
  failOutboxCommand, getOutboxCommand, replayOutboxCommand, type OutboxCommand,
} from "../src/shared/durable-queue";
import { deliverWhatsAppOutboxCommand, reconcileProviderCommandSucceeded, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

type Command = OutboxCommand<WhatsAppSendCommandPayload>;
const DAY = 86_400_000;
const LEASE = 30_000;
const operator = { actorType: "admin", actorId: "ops-1" } as const;

/** The search every send did before the first attempt was told apart. It decides what the right answer is. */
async function searchEverything(db: AppDatabase, id: string) {
  return await db.queryOne<{ provider_message_id: string }>(
    "SELECT provider_message_id, raw_payload FROM message_events WHERE direction = 'outbound' AND provider_message_id <> $1 AND raw_payload LIKE $2 LIMIT 1",
    [`outbox:${id}`, `%"commandId":"${id}"%`],
  );
}

async function supersededBefore(db: AppDatabase, command: Command) {
  const { sourceEventId, chatSessionId } = command.payload;
  const row = await db.queryOne<{ latest: string | null }>(
    `SELECT session.latest_processed_event_id AS latest FROM message_events message JOIN chat_sessions session ON session.id = message.chat_session_id
     WHERE message.direction = 'outbound' AND message.provider_message_id = $1`, [`outbox:${command.id}`],
  ) ?? (chatSessionId ? await db.queryOne<{ latest: string | null }>("SELECT latest_processed_event_id AS latest FROM chat_sessions WHERE id = $1", [chatSessionId]) : undefined);
  return Boolean(sourceEventId && row?.latest && row.latest !== sourceEventId);
}

function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (part: number) => next() < part, pick: <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]! };
}

async function addSession(db: AppDatabase, phone: string, at: string) {
  const id = randomUUID();
  await db.execute(
    `INSERT INTO chat_sessions (id, channel, phone_number, role_context, state, started_at, last_message_at)
     VALUES ($1, 'whatsapp', $2, 'buyer', 'idle', $3, $3)`, [id, phone, at]);
  return id;
}

async function addMessage(db: AppDatabase, input: { sessionId: string; provider: string; reference: string; raw: unknown; at: string }) {
  await db.execute(
    `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, body, raw_payload, created_at)
     VALUES ($1, $2, $3, 'outbound', $4, 'text', 'Hello', $5, $6)`,
    [randomUUID(), input.sessionId, input.provider, input.reference, JSON.stringify(input.raw), input.at]);
}

test("a send makes the same decision as a search of every message, whatever happened to the command before", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const seen = { delivered: 0, found: 0, foundByStalledFirstClaim: 0, superseded: 0, unsaved: 0, replayed: 0, sentOnFirstAttempt: 0, sentOnLaterAttempt: 0 };
  let sends = 0;
  let answer: () => { providerMessageId: string } = () => { throw new Error("unset"); };
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage() { sends += 1; const { providerMessageId } = answer(); return { providerMessageId, rawPayload: { accepted: true } }; },
  };
  try {
    const start = Date.parse("2026-07-14T10:00:00.000Z");
    const taken = await addSession(db, "+2348000000001", new Date(start).toISOString());
    await addMessage(db, { sessionId: taken, provider: "mock", reference: "already-used", raw: {}, at: new Date(start).toISOString() });
    // A name that sorts before and one that sorts after the provider in use.
    for (const name of ["a-former-provider", "zz-former-provider"]) {
      await addMessage(db, { sessionId: taken, provider: name, reference: "former", raw: {}, at: new Date(start).toISOString() });
    }

    for (let seed = 1; seed <= 150; seed += 1) {
      const random = randomFrom(seed);
      const phone = `+23481${String(seed).padStart(8, "0")}`;
      let time = start + seed * 1_000;
      const at = (offset = 0) => new Date(time + offset).toISOString();
      const sessionId = await addSession(db, phone, at());
      const kind = random.pick(["row", "row", "session", "neither"] as const);
      const payload: WhatsAppSendCommandPayload = {
        message: { toPhoneNumber: phone, messageType: "text", body: "Hello" }, sourceEventId: `event-${seed}`,
        ...(kind === "session" ? { chatSessionId: sessionId } : {}),
      };
      const { command: { id } } = await enqueueOutboxCommand(db, {
        commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: phone, payload,
        idempotencyKey: `event-${seed}:whatsapp_response:0`, orderingSequence: 0, provider: provider.name, now: at(),
      });
      const addQueuedRow = async () => {
        if (kind !== "row" || await db.queryOne("SELECT id FROM message_events WHERE provider_message_id = $1", [`outbox:${id}`])) return;
        await addMessage(db, {
          sessionId, provider: random.pick(["mock", "mock", "a-former-provider", "zz-former-provider"]), reference: `outbox:${id}`,
          raw: { queued: true, commandId: id }, at: at(random.pick([0, -5 * 60_000, 5 * 60_000, -3 * DAY])),
        });
      };
      if (random.chance(0.85)) await addQueuedRow();

      const deliver = async (command: Command, stalled = false) => {
        const label = `seed ${seed}, attempt ${command.attempts}`;
        const recorded = await searchEverything(db, id);
        const superseded = !recorded && await supersededBefore(db, command);
        const outcome = random.pick(["ok", "ok", "transient", "unknown", "unsaved"] as const);
        answer = () => {
          if (outcome === "transient") throw new TransientProviderError("busy");
          if (outcome === "unknown") throw new Error("request timed out after the socket closed");
          return { providerMessageId: outcome === "unsaved" ? "already-used" : `sent-${randomUUID()}` };
        };
        const before = sends;
        const result = await deliverWhatsAppOutboxCommand(db, command, provider).then((value) => ({ value }), (error: unknown) => ({ error }));
        seen.delivered += 1;
        assert.equal(sends - before, recorded || superseded ? 0 : 1, `${label} sends exactly when the full search finds nothing`);
        if (recorded) {
          seen.found += 1;
          if (stalled) seen.foundByStalledFirstClaim += 1;
          assert.equal("value" in result && result.value.providerReference, recorded.provider_message_id, label);
        } else if (superseded) {
          seen.superseded += 1;
          assert.equal("value" in result && result.value.providerReference, `superseded:${id}`, label);
        } else if (command.attempts === 1) seen.sentOnFirstAttempt += 1;
        else seen.sentOnLaterAttempt += 1;
        if ("value" in result && !recorded) {
          assert.equal(await db.queryOne("SELECT id FROM message_events WHERE provider_message_id = $1", [`outbox:${id}`]), undefined, `${label} leaves no queued row`);
        }
        if ("error" in result && result.error instanceof AmbiguousProviderError && result.error.providerReference) seen.unsaved += 1;
        return result;
      };
      const settle = async (result: { value: { providerReference: string } } | { error: unknown }, worker: Command) => {
        if ((await getOutboxCommand(db, id)).status !== "processing" || random.chance(0.35)) return; // the worker stopped before it saved
        if ("error" in result) await failOutboxCommand(db, worker, result.error, at());
        else if (random.chance(0.15)) await deferOutboxCommand(db, worker, at(1_000), at());
        else if (random.chance(0.2)) await failOutboxCommand(db, worker, new Error("local completion failed"), at());
        else await completeOutboxCommand(db, id, { ...result.value, now: at() });
      };

      for (let step = 0; step < 8; step += 1) {
        const stored = await getOutboxCommand(db, id);
        if (stored.status === "completed") break;
        if (stored.status === "dead_letter" || stored.status === "reconciling") {
          if (stored.status === "reconciling" && random.chance(0.2)
            && (kind === "session" || await db.queryOne("SELECT id FROM message_events WHERE provider_message_id = $1", [`outbox:${id}`]))) {
            await reconcileProviderCommandSucceeded(db, id, { providerReference: `found-${seed}`, actor: operator, note: "seen at the provider", now: at() });
            break;
          }
          // The clock that replays may show the very moment the command was made.
          await replayOutboxCommand(db, id, operator, random.chance(0.3) ? stored.createdAt : at());
          seen.replayed += 1;
        }
        const clock = random.pick([0, 0, 5 * 60_000, -5 * 60_000]);
        const command = await claimNextOutboxCommand(db, "worker", { now: at(clock), leaseMs: LEASE }) as Command | undefined;
        if (command) {
          assert.equal(command.id, id);
          if (random.chance(0.25)) {
            // This worker hangs before its lookup. Its lease runs out and a second worker takes the command.
            time += random.pick([LEASE * 30, 2 * DAY]);
            const second = await claimNextOutboxCommand(db, "second-worker", { now: at(), leaseMs: LEASE }) as Command;
            assert.equal(second.id, id);
            await settle(await deliver(second), second);
            await settle(await deliver(command, command.attempts === 1), command);
          } else await settle(await deliver(command), command);
        }
        if (random.chance(0.2)) await addQueuedRow(); // the turn that queued this command ran a second time
        if (random.chance(0.15)) await db.execute("UPDATE chat_sessions SET latest_processed_event_id = $1 WHERE id = $2", [`later-${seed}`, sessionId]);
        time += random.pick([1_000, LEASE * 30, 2 * DAY]);
      }
      await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE id = $1 AND status <> 'completed'", [id]);
    }
    for (const [name, count] of Object.entries(seen)) assert.ok(count >= 5, `${name} happened ${count} times`);
  } finally {
    await db.close();
  }
});

/** The same database, with every statement that names message_events written down. */
function recordMessageStatements(db: AppDatabase, statements: Array<{ sql: string; params: readonly unknown[] }>): AppDatabase {
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if ((key === "query" || key === "queryOne" || key === "execute") && String(args[0]).includes("message_events")) {
          statements.push({ sql: String(args[0]), params: (args[1] ?? []) as unknown[] });
        }
        if (key === "transaction") {
          const [run, ...rest] = args as [(inner: AppDatabase) => Promise<unknown>, ...unknown[]];
          return value.call(target, (inner: AppDatabase) => run(recordMessageStatements(inner, statements)), ...rest);
        }
        return value.apply(target, args);
      };
    },
  });
}

test("the first send of a message reads a handful of pages, however many messages are stored", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const now = new Date().toISOString();
    const phone = "+2348000000077";
    const sessionId = await addSession(db, phone, now);
    await db.execute(
      `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, body, raw_payload, created_at)
       SELECT 'old-' || n, $1, CASE WHEN n % 2 = 0 THEN 'mock' ELSE 'meta' END, 'outbound', 'old-' || n, 'text', 'Hello',
         '{"accepted":true,"commandId":"' || gen_random_uuid() || '"}', $2 FROM generate_series(1, 20000) n`, [sessionId, now]);
    await db.execute("ANALYZE message_events");
    for (const kind of ["row", "session", "neither"] as const) {
      const { command: { id } } = await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
        commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: phone, idempotencyKey: `pages:${kind}`, orderingSequence: 0,
        provider: "mock", payload: { message: { toPhoneNumber: phone, messageType: "text", body: "Hello" }, sourceEventId: "event", ...(kind === "session" ? { chatSessionId: sessionId } : {}) },
      });
      if (kind === "row") await addMessage(db, { sessionId, provider: "mock", reference: `outbox:${id}`, raw: { queued: true, commandId: id }, at: now });
      const command = await claimNextOutboxCommand(db, "worker") as Command;
      assert.equal(command.id, id);
      const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
      let sent = 0;
      const delivered = await deliverWhatsAppOutboxCommand(recordMessageStatements(db, statements), command, {
        ...mockWhatsAppProvider, sendMessage() { sent += 1; return { providerMessageId: `sent-${kind}`, rawPayload: { accepted: true } }; },
      });
      assert.equal(sent, 1);
      await completeOutboxCommand(db, id, delivered);
      assert.ok(statements.length >= 2, `${kind} used ${statements.length} statements`);
      for (const { sql, params } of statements.filter((statement) => !/^\s*INSERT/.test(statement.sql))) {
        const rows = await db.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (FORMAT JSON) ${sql}`, [...params] as never);
        const plan = JSON.stringify(rows);
        assert.doesNotMatch(plan, /Seq Scan[^{}]*message_events/, `${kind}: ${sql}`);
        assert.match(plan, /message_events_provider_provider_message_id_key/, `${kind}: ${sql}`);
      }
    }
  } finally {
    await db.close();
  }
});
