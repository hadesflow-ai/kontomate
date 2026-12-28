/**
 * Everything KontoMate stores about the user as one object, for the download in Settings. The database can't build it
 * from tens of thousands of payments in one piece, so it hands it out in parts (api.f_data__export).
 */
import { USER_ID, type Db } from "./db";

type Row = Record<string, unknown>;

export function exportAll(db: Db): Promise<Row> {
  // One transaction: nothing else runs in between, so the parts fit together.
  return db.pg.transaction(async (tx) => {
    const part = async <T>(params: Row) =>
      (await tx.query<{ r: T }>("SELECT api.finance('data.export', $1::jsonb, $2) AS r", [JSON.stringify(params), USER_ID])).rows[0].r;
    const { tables, ...all } = await part<Row & { tables: string[] }>({});
    for (const table of tables) {
      const rows: Row[] = [];
      for (let next = await part<Row[]>({ table, skip: 0 }); next.length; next = await part<Row[]>({ table, skip: rows.length })) {
        for (const row of next) rows.push(row);
      }
      all[table] = rows;
    }
    // In the order Postgres gives the keys of a JSON object: the shortest first.
    return Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)));
  });
}
