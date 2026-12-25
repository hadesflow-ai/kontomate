/**
 * The local database: PGlite (Postgres compiled to WebAssembly) running the same db/*.sql as the old hosted
 * server, with its data in a folder on this computer.
 *
 * - The schema files are idempotent, so every start runs them all: a newer app version upgrades the data in place
 *   (a backup is taken first, see backup.ts).
 * - One user: id 1, always. Row-level security stays on (the SQL expects it), so every query runs as the restricted
 *   role kontomate_app with app.user_id = 1, exactly as the hosted API did.
 * - "Today" and "this month" are the user's: the database counts in the computer's time zone (online demo: the
 *   browser's), not in UTC.
 * - Business logic stays in SQL: api.finance(method, params, user) for the app, api.internal() for the server side.
 */
import { PGlite, type PGliteOptions } from "@electric-sql/pglite";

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
    // All or nothing: after a failed upgrade the data is as it was, and the version before still opens it.
    await pg.transaction(async (tx) => {
      for (const sql of schema) await tx.exec(sql);
      // The one local user. The password columns are unused (no login); the app lock has its own setting.
      await tx.query(
        `INSERT INTO users (id, username, password_hash, role, name, salt)
         VALUES ($1, 'me', '-', 'owner', 'Me', '-') ON CONFLICT (id) DO NOTHING`,
        [USER_ID],
      );
      await tx.query("SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST((SELECT max(id) FROM users), 1))");
    });
  } catch (e) {
    await pg.close().catch(() => {});
    throw new OpenError(isDamage(e) ? "open" : "schema", e);
  }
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
    followZone: () => setLocalZone(pg),
    close: () => pg.close(),
  };
}

/** An error the app can show: api.fail('<code>') raises P0001 with the code as its message. */
export function apiErrorCode(e: unknown): string | null {
  const err = e as { code?: string; message?: string };
  return err?.code === "P0001" && err.message ? err.message : null;
}
