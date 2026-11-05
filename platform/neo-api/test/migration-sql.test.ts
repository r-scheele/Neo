import assert from "node:assert/strict";
import test from "node:test";

import { migrationSqlForDialect } from "../src/shared/migration-sql";

test("selects only the requested migration dialect block", () => {
  const sql = [
    "CREATE TABLE shared (id TEXT);",
    "-- neo:dialect=sqlite",
    "CREATE TRIGGER sqlite_only;",
    "-- neo:dialect=end",
    "-- neo:dialect=postgres",
    "CREATE FUNCTION postgres_only();",
    "-- neo:dialect=end",
  ].join("\n");

  assert.match(migrationSqlForDialect(sql, "sqlite"), /sqlite_only/);
  assert.doesNotMatch(migrationSqlForDialect(sql, "sqlite"), /postgres_only/);
  assert.match(migrationSqlForDialect(sql, "postgres"), /postgres_only/);
  assert.doesNotMatch(migrationSqlForDialect(sql, "postgres"), /sqlite_only/);
});

test("rejects malformed migration dialect blocks", () => {
  assert.throws(() => migrationSqlForDialect("-- neo:dialect=end", "sqlite"), /without a start/i);
  assert.throws(() => migrationSqlForDialect("-- neo:dialect=sqlite\nSELECT 1", "sqlite"), /not closed/i);
  assert.throws(
    () => migrationSqlForDialect("-- neo:dialect=sqlite\n-- neo:dialect=postgres\n-- neo:dialect=end", "sqlite"),
    /nested/i,
  );
});
