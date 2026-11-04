import { openDatabase, runMigrations } from "../src/shared/db";
import { getInboxEvent, getOutboxCommand, queueSnapshot, replayInboxEvent, replayOutboxCommand, resolveOutboxReconciliation } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";

const [command = "inspect", id] = process.argv.slice(2).filter((value) => !value.startsWith("--actor="));
const actorId = process.argv.find((value) => value.startsWith("--actor="))?.slice("--actor=".length) || "queue-operator";
const providerReference = process.argv.find((value) => value.startsWith("--provider-reference="))?.slice("--provider-reference=".length);
const note = process.argv.find((value) => value.startsWith("--note="))?.slice("--note=".length) || "Operator reconciliation";
const db = openDatabase(readEnv().DATABASE_URL);
await runMigrations(db);

try {
  if (command === "inspect") {
    console.log(JSON.stringify(await queueSnapshot(db), null, 2));
  } else if (command === "show-inbox" && id) {
    console.log(JSON.stringify(await getInboxEvent(db, id), null, 2));
  } else if (command === "show-outbox" && id) {
    console.log(JSON.stringify(await getOutboxCommand(db, id), null, 2));
  } else if (command === "replay-inbox" && id) {
    console.log(JSON.stringify(await replayInboxEvent(db, id, { actorType: "admin", actorId }), null, 2));
  } else if (command === "replay-outbox" && id) {
    console.log(JSON.stringify(await replayOutboxCommand(db, id, { actorType: "admin", actorId }), null, 2));
  } else if (command === "reconcile-succeeded" && id) {
    console.log(JSON.stringify(await reconcileProviderCommandSucceeded(db, id, {
      providerReference, note, actor: { actorType: "admin", actorId },
    }), null, 2));
  } else if (command === "reconcile-failed" && id) {
    console.log(JSON.stringify(await resolveOutboxReconciliation(db, id, {
      outcome: "failed", providerReference, note, actor: { actorType: "admin", actorId },
    }), null, 2));
  } else {
    throw new Error("Usage: queue:ops inspect | show-inbox <id> | show-outbox <id> | replay-inbox <id> | replay-outbox <id> | reconcile-succeeded <id> --provider-reference=<ref> --note=<note> | reconcile-failed <id> --note=<note> [--actor=<admin-id>]");
  }
} finally {
  await db.close();
}
