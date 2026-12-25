/**
 * What a Postgres server does by itself and PGlite doesn't, having no background processes: reuse the room of changed
 * and deleted rows, and keep statistics about the tables. Without the first the folder and every backup grow for
 * ever; without the second Postgres guesses, and an import into a large account takes seconds instead of a moment.
 *
 * Table by table with a pause in between, so the app keeps answering.
 */
import type { Db } from "./db";

/** Where the old versions of functions, policies and comments pile up when an app update runs the SQL files again. */
const CATALOGS = ["pg_proc", "pg_depend", "pg_description", "pg_attribute", "pg_class", "pg_rewrite", "pg_type", "pg_shdepend",
  "pg_constraint", "pg_trigger", "pg_index", "pg_policy", "pg_init_privs", "pg_attrdef", "pg_default_acl"].map((t) => `pg_catalog.${t}`);

const tables = async (db: Db) => (await db.all<{ t: string }>(
  "SELECT format('public.%I', relname) AS t FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1")).map((r) => r.t);

async function each(db: Db, command: string, names: string[], stopped: () => boolean): Promise<void> {
  for (const name of names) {
    if (stopped()) return;
    await db.asOwner(`${command} ${name}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** After an import: the statistics only. */
export async function analyze(db: Db, stopped = () => false): Promise<void> {
  await each(db, "ANALYZE", await tables(db), stopped);
}

/** Once a day. The first time after an app update it also makes the folder smaller (needs some free disk). */
export async function tidy(db: Db, { stopped = () => false, compact = true }: { stopped?: () => boolean; compact?: boolean } = {}): Promise<void> {
  await each(db, "VACUUM (ANALYZE)", await tables(db), stopped);
  await each(db, "VACUUM", CATALOGS, stopped);
  const updated = await db.one<{ due: boolean }>(`SELECT (SELECT value FROM app_settings WHERE key = 'schema_applied')
    IS DISTINCT FROM (SELECT value FROM app_settings WHERE key = 'schema_compacted') AS due`);
  if (compact && updated?.due) {
    await each(db, "VACUUM FULL", CATALOGS, stopped);
    if (stopped()) return;
    await db.asOwner(`INSERT INTO app_settings (key, value) SELECT 'schema_compacted', value FROM app_settings WHERE key = 'schema_applied'
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`);
  }
  if (stopped()) return;
  // A new file for the write-ahead log, so the checkpoint can delete the ones before: quicker after a crash, smaller
  // backups, and nothing of what was deleted.
  await db.asOwner("SELECT pg_switch_wal()");
  await db.asOwner("CHECKPOINT");
}
