import { createHash } from "node:crypto";

import { openDatabase, openMigrationSourceDatabase, runMigrations, type AppDatabase } from "./db";

export type DatabaseCopyReport = {
  mode: "dry-run" | "apply";
  tables: { table: string; sourceRows: number; targetRows?: number; sourceChecksum: string; targetChecksum?: string }[];
  sourceForeignKeyViolations: number;
  targetForeignKeyViolations?: number;
  moneyTotals: Record<string, number>;
  inventory: { onHand: number; reserved: number; ledgerDelta: number };
};

const EXCLUDED_TABLES = new Set(["schema_migrations", "queue_sequences", "outbox_aggregate_sequences", "rate_limit_buckets"]);

export async function copySqliteToPostgres(input: {
  sqliteUrl: string;
  postgresUrl: string;
  postgresSchema?: string;
  apply?: boolean;
}): Promise<DatabaseCopyReport> {
  const source = openMigrationSourceDatabase(input.sqliteUrl);
  const target = openDatabase(input.postgresUrl, { schema: input.postgresSchema, dropSchemaOnClose: false });
  try {
    const tables = await sqliteTables(source);
    const sourceColumns = await sqliteColumns(source, tables);
    const sourceChecks = await tableChecks(source, tables, sourceColumns);
    const sourceForeignKeyViolations = (await source.query("PRAGMA foreign_key_check")).length;
    const moneyTotals = await sourceMoneyTotals(source, tables);
    const inventory = await sourceInventoryTotals(source, tables);
    if (!input.apply) {
      return { mode: "dry-run", tables: sourceChecks, sourceForeignKeyViolations, moneyTotals, inventory };
    }

    await runMigrations(target);
    await assertTargetEmpty(target, tables);
    for (const table of await foreignKeyOrder(source, tables)) await copyTable(source, target, table);
    await reseedQueueSequences(target);
    // Later additive migrations may add target-only columns with defaults; verify exactly the copied source columns.
    const targetChecks = await tableChecks(target, tables, sourceColumns);
    for (const sourceCheck of sourceChecks) {
      const targetCheck = targetChecks.find((item) => item.table === sourceCheck.table);
      if (!targetCheck || sourceCheck.sourceRows !== targetCheck.sourceRows || sourceCheck.sourceChecksum !== targetCheck.sourceChecksum) {
        throw new Error(`Copy verification failed for ${sourceCheck.table}.`);
      }
    }
    const targetForeignKeyViolations = await postgresForeignKeyViolations(target);
    if (sourceForeignKeyViolations || targetForeignKeyViolations) throw new Error("Foreign-key verification failed after copy.");
    return {
      mode: "apply",
      tables: sourceChecks.map((item) => {
        const targetCheck = targetChecks.find((targetItem) => targetItem.table === item.table)!;
        return { ...item, targetRows: targetCheck.sourceRows, targetChecksum: targetCheck.sourceChecksum };
      }),
      sourceForeignKeyViolations,
      targetForeignKeyViolations,
      moneyTotals,
      inventory,
    };
  } finally {
    await Promise.allSettled([source.close(), target.close()]);
  }
}

async function reseedQueueSequences(db: AppDatabase): Promise<void> {
  await db.execute(
    `UPDATE queue_sequences SET next_value = (SELECT COALESCE(MAX(receipt_order), 0) + 1 FROM inbox_events)
     WHERE name = 'inbox_receipt'`,
  );
  await db.execute("DELETE FROM outbox_aggregate_sequences");
  await db.execute(
    `INSERT INTO outbox_aggregate_sequences (aggregate_type, aggregate_id, next_value)
     SELECT aggregate_type, aggregate_id, MAX(ordering_sequence) + 1 FROM outbox_commands
     GROUP BY aggregate_type, aggregate_id`,
  );
}

async function sqliteTables(db: AppDatabase): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return rows.map((row) => row.name).filter((name) => !EXCLUDED_TABLES.has(name));
}

async function foreignKeyOrder(db: AppDatabase, tables: string[]): Promise<string[]> {
  const pending = new Set(tables);
  const ordered: string[] = [];
  while (pending.size) {
    const ready: string[] = [];
    for (const table of pending) {
      const parents = (await db.query<{ table: string }>(`PRAGMA foreign_key_list(${identifier(table)})`)).map((row) => row.table);
      if (parents.every((parent) => !pending.has(parent) || parent === table)) ready.push(table);
    }
    if (!ready.length) ready.push(...pending);
    for (const table of ready) { pending.delete(table); ordered.push(table); }
  }
  return ordered;
}

async function copyTable(source: AppDatabase, target: AppDatabase, table: string): Promise<void> {
  const columns = (await source.query<{ name: string }>(`PRAGMA table_info(${identifier(table)})`)).map((row) => row.name);
  const order = table === "financial_journal_transactions"
    ? " ORDER BY CASE WHEN reversal_of_transaction_id IS NULL THEN 0 ELSE 1 END, created_at, id"
    : "";
  const rows = await source.query<Record<string, unknown>>(`SELECT * FROM ${identifier(table)}${order}`);
  if (!columns.length || !rows.length) return;
  const sql = `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(", ")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`;
  await target.transaction(async (transaction) => {
    for (const row of rows) await transaction.execute(sql, columns.map((column) => row[column]));
  });
}

async function assertTargetEmpty(db: AppDatabase, tables: string[]): Promise<void> {
  for (const table of tables) {
    const row = await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${identifier(table)}`);
    if (Number(row?.count ?? 0) > 0) throw new Error(`Target table ${table} is not empty; restore a clean target before cutover.`);
  }
}

async function sqliteColumns(db: AppDatabase, tables: string[]): Promise<Map<string, string[]>> {
  const columns = new Map<string, string[]>();
  for (const table of tables) {
    columns.set(table, (await db.query<{ name: string }>(`PRAGMA table_info(${identifier(table)})`)).map((row) => row.name));
  }
  return columns;
}

async function tableChecks(db: AppDatabase, tables: string[], columnsByTable: Map<string, string[]>): Promise<DatabaseCopyReport["tables"]> {
  const checks: DatabaseCopyReport["tables"] = [];
  for (const table of tables) {
    const columns = columnsByTable.get(table);
    if (!columns?.length) throw new Error(`Copy verification has no source columns for ${table}.`);
    const rows = await db.query<Record<string, unknown>>(`SELECT ${columns.map(identifier).join(", ")} FROM ${identifier(table)}`);
    const canonical = rows.map(canonicalRow).sort().join("\n");
    checks.push({ table, sourceRows: rows.length, sourceChecksum: createHash("sha256").update(canonical).digest("hex") });
  }
  return checks;
}

async function sourceMoneyTotals(db: AppDatabase, tables: string[]): Promise<Record<string, number>> {
  const requested: Record<string, string[]> = {
    orders: ["subtotal", "delivery_fee", "total"], payments: ["amount"], merchant_payouts: ["gross_amount", "fee_amount", "net_amount"],
    financial_journal_transactions: ["debit_total", "credit_total"],
    payment_adjustment_attempts: ["amount"], settlement_reserve_lots: ["amount", "reserved_from_available"],
    settlement_negative_balances: ["amount"], settlement_recovery_allocations: ["amount"],
  };
  const totals: Record<string, number> = {};
  for (const [table, columns] of Object.entries(requested)) {
    if (!tables.includes(table)) continue;
    const available = new Set((await db.query<{ name: string }>(`PRAGMA table_info(${identifier(table)})`)).map((row) => row.name));
    for (const column of columns.filter((item) => available.has(item))) {
      const row = await db.queryOne<{ total: number | null }>(`SELECT COALESCE(SUM(${identifier(column)}), 0) AS total FROM ${identifier(table)}`);
      totals[`${table}.${column}`] = Number(row?.total ?? 0);
    }
  }
  return totals;
}

async function sourceInventoryTotals(db: AppDatabase, tables: string[]): Promise<DatabaseCopyReport["inventory"]> {
  if (!tables.includes("product_variants")) return { onHand: 0, reserved: 0, ledgerDelta: 0 };
  const columns = new Set((await db.query<{ name: string }>("PRAGMA table_info(product_variants)")).map((row) => row.name));
  const onHandColumn = columns.has("stock_on_hand") ? "stock_on_hand" : columns.has("stock_quantity") ? "stock_quantity" : undefined;
  const reservedColumn = columns.has("reserved_quantity") ? "reserved_quantity" : undefined;
  const variants = await db.queryOne<{ on_hand: number; reserved: number }>(
    `SELECT ${onHandColumn ? `COALESCE(SUM(${identifier(onHandColumn)}), 0)` : "0"} AS on_hand,
      ${reservedColumn ? `COALESCE(SUM(${identifier(reservedColumn)}), 0)` : "0"} AS reserved FROM product_variants`,
  );
  let ledgerDelta = 0;
  if (tables.includes("inventory_ledger")) {
    const ledgerColumns = new Set((await db.query<{ name: string }>("PRAGMA table_info(inventory_ledger)")).map((row) => row.name));
    const delta = ledgerColumns.has("quantity_delta") ? "quantity_delta" : ledgerColumns.has("quantity_change") ? "quantity_change" : undefined;
    if (delta) ledgerDelta = Number((await db.queryOne<{ total: number }>(`SELECT COALESCE(SUM(${identifier(delta)}), 0) AS total FROM inventory_ledger`))?.total ?? 0);
  }
  return { onHand: Number(variants?.on_hand ?? 0), reserved: Number(variants?.reserved ?? 0), ledgerDelta };
}

async function postgresForeignKeyViolations(db: AppDatabase): Promise<number> {
  const constraints = await db.query<{ child_table: string; parent_table: string; child_columns: string[]; parent_columns: string[] }>(
    `SELECT child.relname AS child_table, parent.relname AS parent_table,
      array_agg(child_col.attname ORDER BY keys.ordinality) AS child_columns,
      array_agg(parent_col.attname ORDER BY keys.ordinality) AS parent_columns
     FROM pg_constraint constraint_record
     JOIN pg_class child ON child.oid = constraint_record.conrelid
     JOIN pg_class parent ON parent.oid = constraint_record.confrelid
     JOIN unnest(constraint_record.conkey, constraint_record.confkey) WITH ORDINALITY AS keys(child_key, parent_key, ordinality) ON TRUE
     JOIN pg_attribute child_col ON child_col.attrelid = child.oid AND child_col.attnum = keys.child_key
     JOIN pg_attribute parent_col ON parent_col.attrelid = parent.oid AND parent_col.attnum = keys.parent_key
     WHERE constraint_record.contype = 'f' AND child.relnamespace = current_schema()::regnamespace
     GROUP BY child.relname, parent.relname`,
  );
  let violations = 0;
  for (const constraint of constraints) {
    const childColumns = postgresArray(constraint.child_columns);
    const parentColumns = postgresArray(constraint.parent_columns);
    const joins = childColumns.map((column, index) => `child.${identifier(column)} = parent.${identifier(parentColumns[index]!)}`).join(" AND ");
    const present = childColumns.map((column) => `child.${identifier(column)} IS NOT NULL`).join(" AND ");
    const missing = parentColumns.map((column) => `parent.${identifier(column)} IS NULL`).join(" AND ");
    const row = await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${identifier(constraint.child_table)} child LEFT JOIN ${identifier(constraint.parent_table)} parent ON ${joins} WHERE ${present} AND ${missing}`);
    violations += Number(row?.count ?? 0);
  }
  return violations;
}

function postgresArray(value: string[] | string): string[] {
  if (Array.isArray(value)) return value;
  return value.replace(/^\{|\}$/g, "").split(",").filter(Boolean).map((item) => item.replace(/^"|"$/g, ""));
}

function identifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error(`Unsafe SQL identifier: ${value}`);
  return `"${value}"`;
}

function canonicalRow(row: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(row).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => [key, normalize(value)])));
}

function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (value instanceof Date) return value.toISOString();
  return value;
}
