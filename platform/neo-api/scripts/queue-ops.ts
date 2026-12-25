import { openDatabase, runMigrations } from "../src/shared/db";
import {
  closeDurableOutboxReconciliationUnknown, closeErasedDurableOutboxReconciliation, getInboxEvent,
  durableProviderOutcome, getOutboxCommand, NEO_NOTIFICATION, previewDurableOutboxClose, queueSnapshot, replayInboxEvent, replayOutboxCommand, resolveOutboxReconciliation,
} from "../src/shared/durable-queue";
import { closeUnknownNotification, listUnknownNotifications } from "../src/shared/notifications/dispatch";
import { readEnv } from "../src/shared/env";
import { reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";

const [command = "inspect", id] = process.argv.slice(2).filter((value) => !value.startsWith("--"));
const operatorId = process.argv.find((value) => value.startsWith("--actor="))?.slice("--actor=".length);
const actorId = operatorId || "queue-operator";
const providerReference = process.argv.find((value) => value.startsWith("--provider-reference="))?.slice("--provider-reference=".length);
const operatorNote = process.argv.find((value) => value.startsWith("--note="))?.slice("--note=".length);
const note = operatorNote || "Operator reconciliation";
const revision = process.argv.find((value) => value.startsWith("--revision="))?.slice("--revision=".length);
const closesCase = command === "close-unknown" || command === "close-erased";
const db = openDatabase(readEnv().DATABASE_URL);

try {
  if (!closesCase) await runMigrations(db);
  if (command === "inspect") {
    console.log(JSON.stringify({ ...await queueSnapshot(db), unknownNotifications: await listUnknownNotifications(db) }, null, 2));
  } else if (command === "show-inbox" && id) {
    console.log(JSON.stringify(await getInboxEvent(db, id), null, 2));
  } else if (command === "show-outbox" && id) {
    const row = await getOutboxCommand(db, id);
    console.log(JSON.stringify({ ...row, providerOutcome: durableProviderOutcome(row) }, null, 2));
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
  } else if (closesCase && id) {
    if (!process.argv.includes("--apply")) {
      console.log(JSON.stringify({
        preview: true, id, action: command, ...await previewDurableOutboxClose(db, id, command === "close-erased"),
      }, null, 2));
    } else {
      if (!operatorId?.trim() || !operatorNote?.trim() || !revision) throw new Error("Apply requires --actor=<ops-admin-id>, --note=<reason> and --revision=<preview-revision>.");
      const actor = { actorType: "admin", actorId: operatorId } as const;
      const notification = command === "close-unknown" && (await getOutboxCommand(db, id)).commandType === NEO_NOTIFICATION
        ? await db.queryOne<{ id: string }>("SELECT id FROM neo_notification_deliveries WHERE outbox_id = $1", [id]) : undefined;
      const result = notification
        ? { closed: await closeUnknownNotification(db, notification.id, actor, operatorNote, undefined, revision) }
        : command === "close-erased"
          ? await closeErasedDurableOutboxReconciliation(db, id, actor, operatorNote, undefined, revision)
          : await closeDurableOutboxReconciliationUnknown(db, id, actor, operatorNote, undefined, revision);
      console.log(JSON.stringify(result, null, 2));
    }
  } else {
    throw new Error("Usage: queue:ops inspect | show-inbox <id> | show-outbox <id> | replay-inbox <id> | replay-outbox <id> | reconcile-succeeded <id> --provider-reference=<ref> --note=<note> | reconcile-failed <id> --note=<note> | close-unknown <id> | close-erased <id> [--apply --actor=<ops-admin-id> --note=<reason> --revision=<preview-revision>]");
  }
} finally {
  await db.close();
}
