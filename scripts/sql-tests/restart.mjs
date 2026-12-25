// The next app start: the SQL files run again over the data that is there (they must change nothing twice, and bring
// data written by an older version up to date).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "db");
export async function restart(db) {
  await db.pg.exec("RESET ROLE");
  for (const name of ["base-schema", "kontomate-schema", "kontomate-api"]) await db.pg.exec(fs.readFileSync(path.join(dir, `${name}.sql`), "utf8"));
  await db.pg.exec("SET ROLE kontomate_app");
}
