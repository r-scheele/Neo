import { openDatabase, runMigrations } from "./db";

const db = openDatabase();
runMigrations(db);
db.close();

console.log("Database migrations applied.");
