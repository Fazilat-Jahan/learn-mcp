// A small migration runner: applies the numbered SQL files in db/migrations/ in
// order, each in its own transaction, and records each one in a
// schema_migrations table so it never runs twice.
//
// Why our own instead of a migration library: it is about 60 lines you can read
// in full, it needs nothing but pg, and plain SQL files are exactly what the
// book asks you to read before trusting them.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Client } from "pg";

export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "..", "db", "migrations");

// 0001_some_name.sql: four digits, so the files sort in the order they run.
const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

// Any fixed number: while one runner holds this lock, a second one waits, so
// two people (or two CI jobs) can't apply the same migration at once.
const LOCK_ID = 5_052_026;

export interface MigrateOptions {
  // Stop after the migration whose name starts with this, such as "0001".
  // Used while teaching, to look at one form before the next one runs.
  upTo?: string;
  log?: (line: string) => void;
}

export async function applyMigrations(client: Client, { upTo, log = console.log }: MigrateOptions = {}): Promise<string[]> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    const all = (await readdir(MIGRATIONS_DIR)).filter((f) => FILE_PATTERN.test(f)).sort();
    const stop = upTo === undefined ? all.length : all.findIndex((f) => f.startsWith(upTo)) + 1;
    if (stop === 0) throw new Error(`No migration starts with ${upTo}.`);
    const files = all.slice(0, stop);
    const done = new Map(
      (await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations")).rows.map((r) => [
        r.name,
        r.checksum,
      ]),
    );

    const applied: string[] = [];
    for (const file of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const previous = done.get(file);
      if (previous !== undefined) {
        // An applied migration must never change: the databases that already
        // ran it would silently differ from the ones that run the new text.
        if (previous !== checksum) {
          throw new Error(`${file} was changed after it was applied. Add a new migration instead of editing an old one.`);
        }
        continue;
      }

      // One transaction per file: Postgres can roll back CREATE TABLE too, so
      // a failing file leaves no half-built tables behind.
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${file} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
      }
      log(`applied ${file}`);
      applied.push(file);
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
}
