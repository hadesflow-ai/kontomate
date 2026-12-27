/**
 * The local database: PGlite (Postgres compiled to WebAssembly) running the same db/*.sql as the old hosted
 * server, with its data in a folder on this computer.
 *
 * - The schema files are idempotent. A start runs them all when they differ from what this database had last (a new
 *   app version, an older backup put back) or when an older version ran its own since, in one transaction; a copy is
 *   taken first, see app.ts. Otherwise it skips them: each run leaves old versions of every function behind and takes time.
 * - One user: id 1, always. Row-level security stays on (the SQL expects it), so every query runs as the restricted
 *   role kontomate_app with app.user_id = 1, exactly as the hosted API did.
 * - "Today" and "this month" are the user's: the database counts in the computer's time zone (online demo: the
 *   browser's), not in UTC.
 * - Business logic stays in SQL: api.finance(method, params, user) for the app, api.internal() for the server side.
 */
import { PGlite, protocol, type PGliteOptions } from "@electric-sql/pglite";

export const USER_ID = 1;

/** The SQL files, in order. Passed in by the caller (bundled as text), so this module needs no file paths. */
export type SchemaSql = string[];

export interface Db {
  pg: PGlite;
  /** First row of a query (or undefined). */
  one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  finance(method: string, params?: Record<string, unknown>): Promise<unknown>;
  internal(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** One statement as the owner of the tables, on its own (VACUUM needs both) and with no other query in between. */
  asOwner(sql: string): Promise<void>;
  /** Follows the computer's time zone, which may have changed since the start. */
  followZone(): Promise<void>;
  close(): Promise<void>;
}

export interface OpenOptions {
  /** Folder for the data; undefined = in memory (demo, tests). */
  dataDir?: string;
  /** A backup tarball to start from (restore). */
  loadDataDir?: Blob | File;
  /** How the files in dataDir are written (server/storage.ts); not in the browser. */
  files?: (dataDir: string) => NonNullable<PGliteOptions["fs"]>;
  /** A copy being put back: it must hold KontoMate's data already, or restore_invalid_file. */
  mustHaveData?: boolean;
  schema: SchemaSql;
  log?: (msg: string) => void;
}

/** Why the database can't be used: its files are damaged ("open"), or this version's SQL fails on the data ("schema"). */
export class OpenError extends Error {
  constructor(readonly stage: "open" | "schema", readonly reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}
/** Postgres' codes for broken files (XX…, 58…), or no code at all: Postgres itself gave up. */
const isDamage = (e: unknown) => /^(XX|58|$)/.test(String((e as { code?: unknown })?.code ?? ""));

/** Changes whenever the SQL files do. */
async function idOf(schema: SchemaSql): Promise<string> {
  const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(schema.join("\0")));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What the last run of the SQL files noted: which files, and the functions it left. Nothing in a new database. */
async function marksOf(pg: PGlite): Promise<{ schema_applied?: string; schema_functions?: string }> {
  const marks = await pg.query<{ key: string; value: string }>(
    "SELECT key, value #>> '{}' AS value FROM app_settings WHERE key IN ('schema_applied', 'schema_functions')").catch(() => null);
  return Object.fromEntries(marks?.rows.map((m) => [m.key, m.value]) ?? []);
}
/** Changes whenever other functions are put in place, which 0.1.2 does at every start without a note. */
const functionsOf = async (pg: Pick<PGlite, "query">) => (await pg.query<{ id: string | null }>(
  "SELECT md5(string_agg(md5(prosrc), '' ORDER BY oid::regprocedure::text)) AS id FROM pg_proc WHERE pronamespace = to_regnamespace('api')")).rows[0].id;

async function setLocalZone(pg: PGlite): Promise<void> {
  const minutes = -new Date().getTimezoneOffset(), size = Math.abs(minutes);
  const hours = [Math.floor(size / 60), size % 60].map((n) => String(n).padStart(2, "0")).join(":");
  // For a zone Postgres doesn't know, or knows with outdated rules: today's difference to UTC. In this notation of
  // Postgres the name comes first and the sign is the other way round.
  const fixed = `<${minutes < 0 ? "-" : "+"}${hours.replace(":", "")}>${minutes < 0 ? "+" : "-"}${hours}`;
  for (const zone of [Intl.DateTimeFormat().resolvedOptions().timeZone, fixed]) {
    try {
      await pg.query("SELECT set_config('TimeZone', $1, false)", [zone]);
      const db = (await pg.query<{ m: number }>("SELECT extract(timezone FROM now())::int / 60 AS m")).rows[0].m;
      if (db === minutes) return;
    } catch { /* unknown: the difference will do */ }
  }
}

export async function openDb({ dataDir, loadDataDir, files, mustHaveData, schema, log = () => {} }: OpenOptions): Promise<Db> {
  const t0 = Date.now();
  let pg: PGlite;
  try {
    pg = new PGlite({ ...(dataDir && files ? { fs: files(dataDir) } : { dataDir }), loadDataDir });
    await pg.waitReady;
  } catch (e) {
    throw new OpenError("open", e);
  }
  try {
    if (mustHaveData && !(await pg.query<{ ok: boolean }>("SELECT to_regclass('public.transactions') IS NOT NULL AS ok")).rows[0].ok) {
      throw new Error("restore_invalid_file");
    }
    await setLocalZone(pg);
    // Only for data on disk: a database in memory is always new, and the online demo may have no crypto.subtle.
    const id = dataDir && schema.length ? await idOf(schema) : null;
    const marks = id ? await marksOf(pg) : {};
    const wentBack = !!marks.schema_functions && marks.schema_functions !== await functionsOf(pg);
    // All or nothing: after a failed upgrade the data is as it was, and the version before still opens it.
    if (schema.length && (!id || marks.schema_applied !== id || wentBack)) await pg.transaction(async (tx) => {
      if (wentBack) await tx.query("SELECT set_config('app.went_back', 'on', true)"); // for api.leva_to_euro
      for (const sql of schema) await tx.exec(sql);
      // The one local user. The password columns are unused (no login); the app lock has its own setting.
      await tx.query(
        `INSERT INTO users (id, username, password_hash, role, name, salt)
         VALUES ($1, 'me', '-', 'owner', 'Me', '-') ON CONFLICT (id) DO NOTHING`,
        [USER_ID],
      );
      await tx.query("SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST((SELECT max(id) FROM users), 1))");
      if (wentBack) {
        log("an older version ran on this data: putting right what it stored differently");
        await tx.query("SELECT set_config('app.user_id', $1, true)", [String(USER_ID)]);
        await tx.query("SELECT api.after_older_version()");
      }
      if (id) await tx.query(`INSERT INTO app_settings (key, value) VALUES ('schema_applied', to_jsonb($1::text)), ('schema_functions', to_jsonb($2::text))
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`, [id, await functionsOf(tx)]);
    });
  } catch (e) {
    await pg.close().catch(() => {});
    throw new OpenError(isDamage(e) ? "open" : "schema", e);
  }
  // The write-ahead log that is no longer needed is deleted instead of kept for reuse: it would carry old rows, also
  // deleted ones, into every backup.
  if (dataDir) await pg.exec("SET wal_recycle = off");
  await pg.exec("SET ROLE kontomate_app");
  await pg.query("SELECT set_config('app.user_id', $1, false)", [String(USER_ID)]);
  log(`database ready in ${Date.now() - t0} ms${dataDir ? ` (${dataDir})` : " (in memory)"}`);

  const all = async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
  const one = async <T>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0];
  return {
    pg,
    all,
    one,
    finance: async (method, params = {}) =>
      (await one<{ r: unknown }>("SELECT api.finance($1, $2::jsonb, $3) AS r", [method, JSON.stringify(params), USER_ID]))?.r,
    internal: async (method, params = {}) =>
      (await one<{ r: unknown }>("SELECT api.internal($1, $2::jsonb, $3) AS r", [method, JSON.stringify(params), USER_ID]))?.r,
    asOwner: (sql) => pg._runExclusiveTransaction(() => pg._runExclusiveQuery(async () => {
      const run = async (q: string) => { await pg.execProtocol(protocol.serialize.query(q)); };
      await run("RESET ROLE");
      try { await run(sql); } finally { await run("SET ROLE kontomate_app"); }
    })),
    followZone: () => setLocalZone(pg),
    // Not in the middle of a query of a job or a request that is still at work.
    close: () => pg._runExclusiveTransaction(() => pg._runExclusiveQuery(() => pg.close())),
  };
}

/** An error the app can show: api.fail('<code>') raises P0001 with the code as its message. */
export function apiErrorCode(e: unknown): string | null {
  const err = e as { code?: string; message?: string };
  return err?.code === "P0001" && err.message ? err.message : null;
}
