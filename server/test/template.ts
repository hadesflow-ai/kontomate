/** The app folder that tests copy (folders.ts), made once per `npm run test:server`: a database with the demo data. */
import fs from "node:fs";
import path from "node:path";
import { SCHEMA } from "../app";
import { openDb } from "../db";

const dir = process.argv[2];
fs.mkdirSync(dir, { recursive: true });
const db = await openDb({ dataDir: path.join(dir, "data"), schema: SCHEMA });
await db.finance("demo.load");
await db.close();
fs.writeFileSync(path.join(dir, "version"), "test");
process.exit(0);
