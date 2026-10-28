import type { AppDatabase } from "../../shared/db";

type CheckRow = { clause: string };

/**
 * Reads the values a database column allows, straight from the Postgres
 * constraint that owns them. The mobile client never carries its own copy of
 * a list the database owns, so a schema change is picked up without a client
 * release.
 */
export async function readHomesAllowedValues(
  db: AppDatabase,
  input: { table: string; column: string },
): Promise<string[]> {
  const rows = await db.query<CheckRow>(
    `SELECT pg_get_constraintdef(c.oid) AS clause
       FROM pg_constraint c
      WHERE c.conrelid = to_regclass($1)
        AND c.contype = 'c'
        AND c.conkey @> ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = $2)]`,
    [input.table, input.column],
  );
  const values = new Set<string>();
  for (const row of rows) {
    for (const value of allowedValuesFromClause(row.clause)) values.add(value);
  }
  return [...values].sort();
}

function allowedValuesFromClause(clause: string): string[] {
  const array = clause.match(/= ANY \(ARRAY\[([^\]]*)\]\)/);
  const inList = array ? array[1] : clause.match(/\bIN \(([^)]*)\)/)?.[1];
  if (!inList) return [];
  return [...inList.matchAll(/'([^']*)'/g)].map((match) => match[1]).filter((value) => value !== "");
}
