// Shared by the tests of balances, imports and bank syncs.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const realNow = Date.now.bind(Date);

/** Moves the clock (PGlite's now() and current_date follow Date.now) to noon UTC of a day; time goes on from there. */
export function setNow(iso) {
  const start = Date.parse(`${iso}T12:00:00Z`);
  const began = realNow();
  Date.now = () => start + (realNow() - began);
}

/** The files part of an import: one statement with a hash made from its name. */
export const file = (name) => [{ sha256: createHash("sha256").update(name).digest("hex"), name, rows: 0 }];

export const row = (date, amount, description, more = {}) => ({ date, amount, description, ...more });

/** One account as accounts.list shows it. */
export const account = async (db, id) => (await db.finance("accounts.list")).items.find((a) => a.id === id);
export const balance = async (db, id) => (await account(db, id))?.balance ?? null;

/** Runs SQL past row-level security, as the app does at start. */
export async function asAdmin(db, run) {
  await db.pg.exec("RESET ROLE");
  await db.pg.query("SELECT set_config('app.user_id', '', false)");
  try { return await run(); } finally {
    await db.pg.exec("SET ROLE kontomate_app");
    await db.pg.query("SELECT set_config('app.user_id', '1', false)");
  }
}

/** The SQL files the app runs at every start. */
export const startAgain = (db) => asAdmin(db, async () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db");
  for (const name of ["base-schema", "kontomate-schema", "kontomate-api"]) await db.pg.exec(fs.readFileSync(path.join(dir, `${name}.sql`), "utf8"));
});

/** Undoes the import of a file by its name. */
export const undoFile = async (db, name, more = {}) =>
  db.finance("imports.undo", { id: (await db.one("SELECT id FROM imported_files WHERE file_name = $1", [name])).id, ...more });
