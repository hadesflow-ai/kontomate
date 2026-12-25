// Shared by scripts/sql-tests/*.test.mjs: a fresh in-memory database with the app's SQL, opened as the app does
// (restricted role, user 1). Each test file runs in its own process, all at the same time (scripts/test-sql-all.mjs).
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (name) => fs.readFileSync(path.join(repo, "db", `${name}.sql`), "utf8");

let failures = 0;
let checks = 0;

/** Compares two values (objects by content). Only failures print, so a run stays readable. */
export function check(label, got, want = true) {
  checks += 1;
  if (isDeepStrictEqual(got, want)) return true;
  failures += 1;
  console.log(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
  return false;
}

/** Last line of every test file: prints the result and sets the exit code. */
export function finish(name) {
  console.log(failures ? `✗ ${name}: ${failures} of ${checks} checks failed` : `✓ ${name}: ${checks} checks`);
  process.exit(failures ? 1 : 0);
}

/**
 * A new database. timeZone: the computer's time zone, as openDb sets it (TEST_TZ overrides the default UTC).
 * finance / internal call the API and throw on an error; failsWith returns the error code of a call.
 */
export async function openTestDb({ timeZone = process.env.TEST_TZ || "UTC" } = {}) {
  const pg = new PGlite();
  await pg.query("SELECT set_config('TimeZone', $1, false)", [timeZone]);
  for (const name of ["base-schema", "kontomate-schema", "kontomate-api"]) await pg.exec(read(name));
  await pg.query("INSERT INTO users (username, password_hash, role, name, salt) VALUES ('me', '-', 'owner', 'Me', '-')");
  await pg.exec("SET ROLE kontomate_app");
  await pg.query("SELECT set_config('app.user_id', '1', false)");

  const all = async (sql, params = []) => (await pg.query(sql, params)).rows;
  const one = async (sql, params = []) => (await all(sql, params))[0];
  const api = (fn) => async (method, params = {}) => (await one(`SELECT api.${fn}($1, $2::jsonb, 1) AS r`, [method, JSON.stringify(params)])).r;
  const finance = api("finance");
  const internal = api("internal");
  const failsWith = async (method, params = {}) => {
    try { await finance(method, params); return null; } catch (e) { return e.message; }
  };
  return { pg, all, one, finance, internal, failsWith };
}

/** A day relative to today in the database's time zone: day(db, -3) → '2026-12-22'. */
export const day = async (db, offset = 0) => (await db.one("SELECT (current_date + $1::int)::text AS d", [offset])).d;
