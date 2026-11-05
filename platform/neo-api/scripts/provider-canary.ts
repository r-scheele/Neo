import { existsSync } from "node:fs";
import { chmod, readFile, writeFile } from "node:fs/promises";

import { readEnv } from "../src/shared/env";
import {
  parseProviderCanaryCommand,
  runProviderCanary,
  type ProviderCanaryLogisticsFixture,
  type ProviderCanaryOperatorObservations,
} from "../src/shared/provider-canary";

const env = readEnv();
const command = parseProviderCanaryCommand(process.argv.slice(2));
const operatorObservations = command.observationsFile
  ? JSON.parse(await readFile(command.observationsFile, "utf8")) as ProviderCanaryOperatorObservations
  : undefined;
const logisticsFixture = command.logisticsFixtureFile
  ? JSON.parse(await readFile(command.logisticsFixtureFile, "utf8")) as ProviderCanaryLogisticsFixture
  : undefined;

if (existsSync(command.outputPath) && !command.overwrite) throw new Error("Canary evidence output already exists; use a new path or pass --overwrite explicitly.");
const evidence = await runProviderCanary(env, { ...command.options, logisticsFixture, operatorObservations });
await writeFile(command.outputPath, `${JSON.stringify(evidence, null, 2)}\n`, { encoding: "utf8", flag: command.overwrite ? "w" : "wx", mode: 0o600 });
await chmod(command.outputPath, 0o600);
console.log(JSON.stringify({
  capability: evidence.capability,
  environment: evidence.target.environment,
  provider: evidence.target.provider,
  output: command.outputPath,
  readyToRecord: evidence.summary.readyToRecord,
  passed: evidence.summary.passed,
  failed: evidence.summary.failed,
  externalActions: evidence.summary.externalActions,
}, null, 2));
