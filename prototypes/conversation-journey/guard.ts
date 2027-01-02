// What the benchmark may connect to and what it may remove. It creates and drops databases, so anything
// that is not plainly on this machine, or that this run did not create, is refused.
export const DEFAULT_SERVER = "postgresql://neo:neo@127.0.0.1:5549";
export const DEFAULT_MODEL_URL = "http://127.0.0.1:8123/v1";

// Whole-string patterns: no host names, no query string (pg lets ?host= replace the address) and no second "@".
const POSTGRES = /^postgres(?:ql)?:\/\/(?:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.%-]*)?@)?127\.0\.0\.1:(\d{1,5})(\/[a-z0-9_]*)?$/;
const MODEL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1$/;

function local(value: string, pattern: RegExp, what: string) {
  const match = pattern.exec(value);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) throw new Error(`${what} must be on 127.0.0.1 with a port.`);
  return match;
}

export function databaseServer(value: string) {
  if (local(value, POSTGRES, "The database server")[2]) throw new Error("The database server URL must not name a database.");
  return value;
}

/** One worker may write only to a database a run named for itself. */
export function runDatabase(value: string) {
  if (!/^\/[a-z][a-z0-9_]{0,19}_[0-9a-f]{12}_[a-z0-9_]+$/.test(local(value, POSTGRES, "The run database")[2] ?? ""))
    throw new Error("The run database must be one created by the runner.");
  return value;
}

export function modelUrl(value: string) {
  local(value, MODEL, "The model URL");
  return value;
}

/** Settings a library or psql reads on its own, which could send a connection somewhere else. */
export function assertLocalEnvironment(env: Record<string, string | undefined>) {
  for (const name of ["PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGSYSCONFDIR", "NEO_TEST_POSTGRES_TEMPLATE", "NEO_TEST_POSTGRES_SCHEMA", "NODE_USE_ENV_PROXY"])
    if (env[name]) throw new Error(`Unset ${name} before running the benchmark.`);
  // Graph state and prompts hold customer text; these settings would send traces of it to an outside service.
  for (const [name, value] of Object.entries(env))
    if (value && /^(LANGSMITH|LANGCHAIN|LANGFUSE|OTEL)_/.test(name) && !(name.includes("TRACING") && value === "false"))
      throw new Error(`Unset ${name}: the benchmark sends no traces anywhere.`);
  if (env.PGHOST && env.PGHOST !== "127.0.0.1") throw new Error("PGHOST must be 127.0.0.1 or unset.");
  if (env.NODE_OPTIONS?.includes("proxy")) throw new Error("NODE_OPTIONS must not configure a proxy.");
  for (const name of ["DATABASE_URL", "POSTGRES_DATABASE_URL", "NEO_TEST_POSTGRES_URL"])
    if (env[name]) local(env[name], POSTGRES, name);
  for (const name of ["MODEL_URL", "AI_DRAFT_BASE_URL"]) if (env[name]) local(env[name], MODEL, name);
}

export function choices<T extends string>(value: string, allowed: readonly T[], what: string): T[] {
  const chosen = value.split(",") as T[];
  if (new Set(chosen).size !== chosen.length || chosen.some((item) => !allowed.includes(item)))
    throw new Error(`${what}: choose from ${allowed.join(", ")}, each once.`);
  return chosen;
}

export function prefix(value: string) {
  if (!/^[a-z][a-z0-9_]{0,19}$/.test(value)) throw new Error("The prefix is up to 20 lower-case letters, digits and underscores.");
  return value;
}

/** Remembers what this run created. Nothing else is ever dropped. */
export class Databases {
  private readonly created: string[] = [];
  constructor(private readonly sql: (statement: string) => void) {}
  create(name: string, template?: string) {
    // No "drop if exists" first: a name that is taken is someone else's, and creating it fails.
    this.sql(`create database ${name}${template ? ` template ${template}` : ""}`);
    this.created.push(name);
  }
  dropAll() {
    for (const name of this.created.splice(0).reverse()) {
      try { this.sql(`drop database ${name} with (force)`); }
      catch (error) { console.error(`Could not drop ${name}: ${(error as Error).message}`); }
    }
  }
}
