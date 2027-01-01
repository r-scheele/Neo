import "../local-only";
import { Worker, NativeConnection, Runtime, DefaultLogger } from "@temporalio/worker";
import { Client, Connection, WithStartWorkflowOperation } from "@temporalio/client";
import { fileURLToPath } from "node:url";
import { decide, type Choice, type Turn } from "../shared";
const ADDRESS = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7244";
if (!/^127\.0\.0\.1:\d+$/.test(ADDRESS)) throw new Error("TEMPORAL_ADDRESS must be on 127.0.0.1. Messages are sent to it.");
let ready: Promise<Client> | undefined;
/** One worker and client for the process. The Temporal server is a separate process that must already run. */
function connect() { return ready ??= (async () => {
  Runtime.install({ logger: new DefaultLogger("ERROR"), telemetryOptions: {} });
  const worker = await Worker.create({ connection: await NativeConnection.connect({ address: ADDRESS }), taskQueue: "neo",
    workflowsPath: fileURLToPath(new URL("../temporal/workflow.ts", import.meta.url)), activities: { decide: (t: Turn, e: string[]) => decide(t, e) } });
  void worker.run(); return new Client({ connection: await Connection.connect({ address: ADDRESS }) }); })(); }
export function temporal(thread = crypto.randomUUID()) {
  return { async choose(t: Turn): Promise<Choice> {
    const client = await connect();
    return client.workflow.executeUpdateWithStart("message", { args: [t], updateId: t.id,
      startWorkflowOperation: new WithStartWorkflowOperation("conversation", { workflowId: thread, taskQueue: "neo", args: [[]], workflowIdConflictPolicy: "USE_EXISTING" }) }) as Promise<Choice>;
  } };
}
