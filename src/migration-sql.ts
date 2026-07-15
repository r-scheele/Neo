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
