import { openDatabase, runMigrations } from "./db";

const db = openDatabase();
try { await runMigrations(db); }
finally { await db.close(); }

console.log("Database migrations applied.");
