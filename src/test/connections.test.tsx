// Connections: the statement import first, the bank setup folded away, platforms as short rows, one yellow button.
import type { QueryClient } from "@tanstack/react-query";
import { check, done } from "../../server/test/harness";
import { activate } from "@/lib/test/languages";
import type { Connection } from "@/lib/finance-types";
import Connections from "@/pages/Connections";
import { pageHtml, textOf } from "./pages";

await activate("en");
const missing = (text: string, ...parts: string[]) => parts.filter((p) => !text.includes(p));
/** The yellow buttons and links of a page. */
const yellow = (html: string) => [...html.matchAll(/<(?:button|a)\b[^>]*class="([^"]*)"[^>]*>(.*?)<\/(?:button|a)>/gs)].filter((m) => /(^|\s)bg-primary(\s|$)/.test(m[1])).map((m) => m[2].replace(/<[^>]+>/g, "").trim());

const conn = (over: Partial<Connection>): Connection => ({ id: 1, provider: "enable_banking", external_id: "s1", name: "Test Bank", status: "active", institution: "Test Bank", country: "DE", last_synced_at: "2026-12-25T10:00:00Z", last_error: null, accounts: [], ...over });
const status = { secure_storage: true, platforms: [] as unknown[], enable_banking: null as unknown, redirect_url: "https://127.0.0.1:47615/bank-callback", bank_pending: false, last_bank: null };
const page = (items: Connection[], over: Partial<typeof status> = {}) => {
  const html = pageHtml(<Connections />, [["connections.list", { items }]], "/connections", (client: QueryClient) => { client.setQueryData(["connections-status"], { ...status, ...over }); });
  return { html, text: textOf(html), yellow: yellow(html) };
};
const app = { app_id: "00000000-0000-0000-0000-000000000000", hint: "0000", updated_at: "2026-12-01T10:00:00Z" };

// ---- nothing connected yet
const empty = page([]);
const order = ["The quick way: import a statement", "Bank accounts", "Connect a bank, about 10 minutes", "Exchanges and brokers", "Binance"].map((p) => empty.text.indexOf(p));
check("the statement import comes first, then banks, then platforms", order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), { order, text: empty.text });
check("the import says that it takes an AI key", empty.text.includes("It needs your AI key, but no bank setup."), empty.text);
check("the technical bank setup is folded away", !/\.pem|Production|bank-callback|Application ID/.test(empty.text), empty.text);
check("no steps for the platforms on the page", !/API Management|Flex Query|ECDSA/.test(empty.text), empty.text);
check("the import is the one yellow button", empty.yellow.length === 1 && empty.yellow[0].includes("Import a statement"), empty.yellow);
check("each platform's button says which one it connects", (empty.html.match(/aria-label="Connect (Binance|Trading 212|Interactive Brokers|eToro|Kraken|Coinbase|Bybit)"/g) ?? []).length === 7, empty.html.match(/aria-label="Connect [^"]*"/g));

// ---- a bank whose access ran out, and a platform
const used = page([conn({ status: "expired" }), conn({ id: 2, provider: "kraken", external_id: "k", name: "Kraken", institution: null })], { enable_banking: app, platforms: [{ provider: "kraken", hint: "ab12", updated_at: "2026-12-01T10:00:00Z" }] });
check("an expired bank asks to reconnect, in yellow", missing(used.text, "Test Bank", "Access has expired", "Reconnect").length === 0 && used.yellow.length === 1 && used.yellow[0].includes("Reconnect"), used.yellow);
check("with a bank set up the import card is gone", !used.text.includes("The quick way"), used.text);
check("connected platforms come first, with their key", used.text.indexOf("Kraken") < used.text.indexOf("Binance") && used.text.includes("Your key …ab12"), used.text);
const fine = page([conn({})], { enable_banking: app });
check("when all works, nothing is yellow", fine.yellow.length === 0, fine.yellow);
const ready = page([], { enable_banking: app });
check("set up but no bank yet: connecting one is the yellow button", ready.yellow.length === 1 && ready.yellow[0].includes("Connect a bank"), ready.yellow);

done();
