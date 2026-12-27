// Loaded before the server (node --import): of the whole network it reaches this computer only, so no test depends on
// a price or asks a stranger for one.
const real = globalThis.fetch;
globalThis.fetch = (url, init) => (["127.0.0.1", "localhost"].includes(new URL(url?.url ?? url).hostname)
  ? real(url, init) : Promise.reject(new TypeError("fetch failed: the tests are offline")));
