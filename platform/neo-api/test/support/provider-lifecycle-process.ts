import { createAppServer } from "../../src/entry/dev-server";
import { openDatabase } from "../../src/shared/db";
import { readEnv } from "../../src/shared/env";

/**
 * Child-process entry for the deterministic three-process provider-lifecycle harness. Runs the real createAppServer
 * composition for the web role (HTTP fixture handlers) or the worker role (no listener, the durable worker loop) with a
 * shared deterministic clock and the isolated fixture injected. Test support only; default off outside the harness.
 */

const env = readEnv({
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1",
  DATABASE_URL: process.env.DATABASE_URL,
  AUTH_SESSION_SECRET: process.env.AUTH_SESSION_SECRET,
  PROCESS_ROLE: process.env.PROCESS_ROLE,
  NEO_PROVIDER_LIFECYCLE_FIXTURE_ENABLED: "true",
});

const clock = () => process.env.NEO_FIXTURE_CLOCK_ISO!;
const db = openDatabase(env.DATABASE_URL, { schema: process.env.NEO_TEST_POSTGRES_SCHEMA, dropSchemaOnClose: false });
const server = createAppServer({
  db,
  env,
  providerLifecycleFixture: { isolatedDatabase: db, enabled: true },
  fixtureClock: clock,
});
server.once("close", () => void db.close());

if (env.PROCESS_ROLE === "worker") {
  // The durable worker loop starts on an interval; the harness keeps this process alive.
  process.stdout.write("WORKER_READY\n");
  setInterval(() => undefined, 60_000).unref();
} else {
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string") {
      process.stdout.write(`WEB_READY ${address.port}\n`);
    }
  });
}
