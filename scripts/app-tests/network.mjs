// Loaded before the server (node --import). All the internet it finds is this computer and two price lists that never
// change, so no test depends on a price or asks a stranger for one.
const COINS = { bitcoin: 52_340.5, ethereum: 1_875.25, "pax-gold": 3_421.44, "kinesis-silver": 38.88 };
const LISTS = {
  "api.frankfurter.dev": () => ({ rates: { USD: 1.1, GBP: 0.85, CHF: 0.95 } }),
  "api.coingecko.com": (url) => Object.fromEntries(url.searchParams.get("ids").split(",").filter((id) => COINS[id]).map((id) => [id, { eur: COINS[id], eur_24h_change: 1.25 }])),
};
const real = globalThis.fetch;
globalThis.fetch = async (to, init) => {
  const url = new URL(to?.url ?? to);
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return real(to, init);
  if (LISTS[url.hostname]) return Response.json(LISTS[url.hostname](url));
  throw new TypeError(`fetch failed: ${url.hostname} doesn't exist in the tests`);
};

process.on("message", () => process.emit("SIGTERM")); // harness.mjs: close the server as Ctrl+C does
process.on("disconnect", () => process.exit()); // the tests were killed
