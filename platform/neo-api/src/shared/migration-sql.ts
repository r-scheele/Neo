import type { DatabaseDialect } from "./db";

const DIALECT_START = /^\s*--\s*neo:dialect=(sqlite|postgres)\s*$/;
const DIALECT_END = /^\s*--\s*neo:dialect=end\s*$/;

export function migrationSqlForDialect(sql: string, dialect: DatabaseDialect): string {
  let selected: DatabaseDialect | undefined;
  const lines: string[] = [];

  for (const line of sql.split("\n")) {
    const start = line.match(DIALECT_START);
    if (start) {
      if (selected) throw new Error("Nested migration dialect blocks are not allowed.");
      selected = start[1] as DatabaseDialect;
      continue;
    }
    if (DIALECT_END.test(line)) {
      if (!selected) throw new Error("Migration dialect block ended without a start marker.");
      selected = undefined;
      continue;
    }
    if (!selected || selected === dialect) lines.push(line);
  }

  if (selected) throw new Error(`Migration dialect block for ${selected} was not closed.`);
  return lines.join("\n");
}

type MigrationSession = {
  execute(sql: string, params?: unknown[]): Promise<unknown>;
  queryOne(sql: string, params?: unknown[]): Promise<unknown>;
};

type MigrationRunner = MigrationSession & {
  transaction(action: (session: MigrationSession) => Promise<void>): Promise<void>;
  withAdvisoryLock(key: string, action: () => Promise<void>): Promise<void>;
};

export async function applySqlMigration(db: MigrationRunner, fileName: string, source: string, dialect: DatabaseDialect) {
  const sql = migrationSqlForDialect(source, dialect);
  const online = dialect === "postgres" ? [...sql.matchAll(
    /^-- neo:online-index (CREATE INDEX CONCURRENTLY IF NOT EXISTS ([a-z_][a-z_0-9]*) ON [^;]+;)[ \t]*$/gm,
  )] : [];
  const phases = sql.split(/^-- neo:after-schema[ \t]*$/m);
  const applied = (step: string) => db.queryOne("SELECT id FROM schema_migrations WHERE id = $1", [step]);
  let ran = false;
  const apply = async () => {
    if (online.length && await applied(fileName)) return;
    for (const [, statement, index] of online) {
      const invalid = await db.queryOne("SELECT 1 FROM pg_index WHERE indexrelid = to_regclass($1) AND NOT indisvalid", [index]);
      if (invalid) await db.execute(`DROP INDEX CONCURRENTLY "${index}"`);
      await db.execute(statement);
    }
    for (const [index, phase] of phases.entries()) {
      const step = index === phases.length - 1 ? fileName : `${fileName}:schema`;
      if (phases.length > 1 && await applied(step)) continue;
      await db.transaction(async (tx) => {
        await tx.execute(phase);
        await tx.execute("INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)", [step, new Date().toISOString()]);
      });
    }
    ran = true;
  };
  if (online.length) await db.withAdvisoryLock(`neo:migration:${fileName}`, apply);
  else await apply();
  return ran;
}
