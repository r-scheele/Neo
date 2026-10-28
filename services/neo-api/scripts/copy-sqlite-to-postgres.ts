import { copySqliteToPostgres } from "../src/shared/database-copy";

const args = new Set(process.argv.slice(2));
const sqliteUrl = value("--sqlite") ?? process.env.SQLITE_DATABASE_URL;
const postgresUrl = value("--postgres") ?? process.env.POSTGRES_DATABASE_URL;
if (!sqliteUrl || !postgresUrl) throw new Error("Provide --sqlite and --postgres URLs (or SQLITE_DATABASE_URL and POSTGRES_DATABASE_URL).");

const report = await copySqliteToPostgres({ sqliteUrl, postgresUrl, postgresSchema: value("--schema"), apply: args.has("--apply") });
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

function value(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
