import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { openTestDatabase } from "../src/shared/db";

test("calls and close settle after the database worker thread exits", { timeout: 20_000 }, async (t) => {
  let worker: Worker | undefined;
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function (this: Worker, ...args: Parameters<typeof post>) {
    worker = this;
    return post.apply(this, args);
  });
  const db = openTestDatabase();
  await db.query("SELECT 1");
  const pending = assert.rejects(db.query("SELECT pg_sleep(5)"), /worker exited/);
  await worker!.terminate();
  await pending;
  await assert.rejects(db.query("SELECT 1"), /worker exited/);
  await db.close();
});
