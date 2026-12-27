/**
 * Version 0.1.2 on a throwaway folder, with its own SQL from the git tag, for the tests of updating from it and of going
 * back to it. Without the tag (a shallow checkout) they have nothing to test and end here.
 */
import { PGlite } from "@electric-sql/pglite";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { SCHEMA } from "../app";
import { openDb, type Db } from "../db";
import { DiskFiles } from "../storage";
import { check } from "./harness";
import { root } from "./folders";

const from = (file: string) => { try { return execFileSync("git", ["show", `v0.1.2:db/${file}.sql`], { maxBuffer: 1e8, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
const oldSql = ["base-schema", "kontomate-schema", "kontomate-api"].map(from);
if (oldSql.some((sql) => !sql)) { console.log("skipped: the tag v0.1.2 isn't here"); process.exit(0); }

// Noon on 20 December: the same day in UTC, in which 0.1.2 counts, and here.
const real = Date.now.bind(Date), shift = Date.parse("2026-12-20T12:00:00Z") - real();
Date.now = () => real() + shift;

export type Row = Record<string, unknown>;
export type Version = Pick<Db, "finance" | "internal" | "all" | "close">;
export const same = (name: string, got: unknown, want: unknown) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

/** 0.1.2 on this folder: its files at every start, no marks. */
export async function openOld(dataDir: string): Promise<Version & { backup: () => Promise<Blob> }> {
  const pg = new PGlite({ dataDir });
  for (const sql of oldSql) await pg.exec(sql);
  await pg.exec(`INSERT INTO users (id, username, password_hash, role, name, salt) VALUES (1, 'me', '-', 'owner', 'Me', '-') ON CONFLICT (id) DO NOTHING;
    SET ROLE kontomate_app; SELECT set_config('app.user_id', '1', false);`);
  const call = (f: string) => async (method: string, params: Row = {}) => (await pg.query<{ r: unknown }>(`SELECT api.${f}($1, $2::jsonb, 1) AS r`, [method, JSON.stringify(params)])).rows[0].r;
  return { finance: call("finance"), internal: call("internal"), all: async <T>(sql: string, params?: unknown[]) => (await pg.query<T>(sql, params)).rows, close: () => pg.close(), backup: () => pg.dumpDataDir("gzip") };
}

/** A folder that either version can open. */
export const folder = (name: string) => {
  const dataDir = path.join(root, name);
  return { now: (backup?: Blob) => openDb({ dataDir, files: (d) => new DiskFiles(d), loadDataDir: backup, schema: SCHEMA }), old: () => openOld(dataDir) };
};
