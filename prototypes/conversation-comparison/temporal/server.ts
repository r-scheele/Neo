// Starts a Temporal development server that is already on this machine. It keeps everything in memory, so each start is a new one.
import "../local-only";
import { existsSync } from "node:fs";
import { TestWorkflowEnvironment } from "@temporalio/testing";
const path = process.env.TEMPORAL_CLI ?? "";
if (!existsSync(path)) throw new Error("TEMPORAL_CLI must be the path of a Temporal CLI you have installed. This script downloads nothing.");
process.env.TEMPORAL_VERSION_CHECK_DISABLED = "1";
const env = await TestWorkflowEnvironment.createLocal({ server: { port: 7244, ui: false, ip: "127.0.0.1", executable: { type: "existing-path", path } } });
console.log("temporal ready", env.address); setInterval(() => {}, 1e6);
