// A fixed day for tests that depend on the date: PGlite reads the time from Date.now(). Import it before openTestDb.
//   at("2026-12-20T12:00:00Z")   the clock runs on from there   (noon UTC is the same day in every zone we test)
const real = Date.now.bind(Date);
let shift = 0;
Date.now = () => real() + shift;
export const at = (iso) => { shift = Date.parse(iso) - real(); };
