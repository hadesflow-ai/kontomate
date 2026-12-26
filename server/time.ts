/**
 * The user's calendar: days and months in the computer's time zone, as it is now. Node reads the zone once, at its
 * start, so after a flight it has to be looked up again (server/jobs.ts does, after a sleep and once an hour).
 */
import { execFile } from "node:child_process";

/** TZ given at the start (tests, a server): that is the zone then, whatever the computer says. */
const given = process.env.TZ;
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const two = (n: number) => String(n).padStart(2, "0");

export const localMonth = (d = new Date()) => `${d.getFullYear()}-${two(d.getMonth() + 1)}`;
export const localDay = (d = new Date()) => `${localMonth(d)}-${two(d.getDate())}`;
export const lastMonth = (d = new Date()) => localMonth(new Date(d.getFullYear(), d.getMonth() - 1, 1));

/** Reads the computer's time zone again; this process's clock follows it. */
export async function readZone(): Promise<void> {
  if (given) return;
  if (process.platform !== "win32") {
    delete process.env.TZ; // this alone makes Node read the system's zone again
    return;
  }
  // On Windows only a new process sees the change.
  const now = await new Promise<string>((resolve) => {
    execFile(process.execPath, ["-p", "Intl.DateTimeFormat().resolvedOptions().timeZone"],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 20_000, windowsHide: true },
      (e, out) => resolve(e ? "" : String(out).trim()));
  });
  if (!now || now === "Etc/Unknown" || now === zone()) return;
  process.env.TZ = now; // sets this process's clock…
  delete process.env.TZ; // …without handing the zone on to the processes it starts
}
