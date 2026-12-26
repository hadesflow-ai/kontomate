/** Days are the user's own, wherever they live: shortly after midnight it is already the new day. Run: npm run test:ui-lib */
import { check, done } from "../../../server/test/harness";
import { daysAgo, isoDay, todayIso } from "@/lib/format";
import { activate } from "./languages";

const RealDate = Date;
/** Runs with the clock at that moment in that time zone. */
function at(zone: string, moment: string, run: () => void) {
  process.env.TZ = zone;
  const now = RealDate.parse(moment);
  globalThis.Date = class extends RealDate {
    constructor(...a: unknown[]) { if (a.length) super(...(a as [number])); else super(now); }
    static now() { return now; }
  } as DateConstructor;
  try { run(); } finally { globalThis.Date = RealDate; }
}

await activate("en");
at("Europe/Sofia", "2026-12-25T23:30:00Z", () => {
  check("Sofia, half past one at night: the new day", todayIso() === "2026-12-26", todayIso());
  check("30 days ago", daysAgo(30) === "2026-11-26", daysAgo(30));
});
at("America/New_York", "2026-12-26T02:00:00Z", () => {
  check("New York, nine in the evening: still the old day", todayIso() === "2026-12-25", todayIso());
  check("the first of a month as a day", isoDay(new Date(2026, 0, 1)) === "2026-01-01", isoDay(new Date(2026, 0, 1)));
});
at("Europe/Sofia", "2026-03-30T00:30:00Z", () => check("over the change to summer time", daysAgo(1) === "2026-03-29" && daysAgo(2) === "2026-03-28", [daysAgo(1), daysAgo(2)]));
done();
