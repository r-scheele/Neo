import { envSourceFromDotEnv } from "./env";
import { runPostgresMigrations } from "./postgres-migrations";

const source = envSourceFromDotEnv();
const databaseUrl = source.POSTGRES_DATABASE_URL ?? source.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("Set POSTGRES_DATABASE_URL before running Postgres migrations.");
}

const applied = await runPostgresMigrations(databaseUrl);

console.log(applied.length === 0 ? "Postgres migrations already up to date." : `Postgres migrations applied: ${applied.join(", ")}.`);
