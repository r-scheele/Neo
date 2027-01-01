// The restart test writes to PostgreSQL. It may only use a database that it found empty, for one arm, one process at a time.
import pg from "pg";
const TABLES = "SELECT table_schema || '.' || table_name AS t FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1";
const MARK = "public.framework_benchmark";
/** Checked before any connection is opened. */
export function onThisMachine(url: string, name: string): string {
  if (!/^postgres(ql)?:\/\/[^@/]*@127\.0\.0\.1:\d+\/\w+$/.test(url)) throw new Error(`${name} must be a database on 127.0.0.1.`);
  return url;
}
/** Step 1 needs an empty database and marks it. Later steps need that mark, the same arm, and exactly the tables step 1 left. Nothing is written before these checks. */
export async function claim(url: string, arm: string, step: string) {
  const db = new pg.Client(onThisMachine(url, "FW_DB")); await db.connect();
  const refuse = async (why: string) => { await db.end(); throw new Error(`FW_DB ${why}. Nothing was written. Use a new empty database for each arm.`); };
  // Held until this process ends, so no other step can pass the checks in between.
  if (!(await db.query("SELECT pg_try_advisory_lock(hashtext('framework_benchmark')) AS mine")).rows[0].mine) return refuse("is in use by another step");
  const tables = async () => (await db.query(TABLES)).rows.map((r) => r.t as string), found = await tables();
  if (step === "1") {
    if (found.length) return refuse("is not empty");
    await db.query("CREATE TABLE framework_benchmark (arm text PRIMARY KEY, tables text[] NOT NULL)");
  } else {
    if (!found.includes(MARK)) return refuse("is not this benchmark's");
    const mark = (await db.query("SELECT to_jsonb(m) AS m FROM public.framework_benchmark m")).rows.map((r) => r.m);
    if (mark.length !== 1 || mark[0].arm !== arm || JSON.stringify(mark[0].tables) !== JSON.stringify(found)) return refuse("is not the one step 1 left for this arm");
  }
  return { db, /** Step 1, last of all: record what this arm created. */ seal: async () => { await db.query("INSERT INTO public.framework_benchmark VALUES ($1, $2)", [arm, await tables()]); } };
}
