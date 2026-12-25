import type { Env } from "../types";
/**
 * Interactive Brokers via Flex Web Service (read-only, token + query id).
 * The Activity Flex Query must include: Account Information, Open Positions (Summary),
 * Cash Report and Cash Transactions; format XML; period "Last 365 Calendar Days" (income is
 * de-duplicated by transactionID, so the overlap between syncs is harmless). See DEPLOYMENT.md.
 */
import { ApiError } from "../errors";
import { call } from "../call";
import { shortNote } from "../../ai/redact";
import type { AssetClass, SyncBatch, SyncHolding, SyncIncome } from "../types";
import { num } from "../types";

const FLEX = "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService";

export function ibkrConfigured(env: Env): boolean {
  return !!(env.IBKR_FLEX_TOKEN && env.IBKR_FLEX_QUERY_ID);
}

const decodeXml = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Attributes of every <Tag …/> element (Flex XML is attribute-only for the rows we need). */
function elements(xml: string, tag: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  const re = new RegExp(`<${tag}\\s([^>]*?)\\/?>`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const attrs: Record<string, string> = {};
    const are = /([A-Za-z_][\w.-]*)="([^"]*)"/g;
    let a: RegExpExecArray | null;
    while ((a = are.exec(m[1]))) attrs[a[1]] = decodeXml(a[2]);
    out.push(attrs);
  }
  return out;
}

const textOf = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const NAME = "Interactive Brokers";
/** Where the answer says the report will be, if that is Interactive Brokers: the address gets the token. */
function ownAddress(url: string | null): string | null {
  try {
    const u = new URL(url ?? "");
    return u.protocol === "https:" && u.hostname.endsWith(".interactivebrokers.com") ? `${u.origin}${u.pathname}` : null;
  } catch {
    return null;
  }
}

async function fetchStatement(env: Env): Promise<string> {
  const send = await call(NAME, `${FLEX}/SendRequest?t=${encodeURIComponent(env.IBKR_FLEX_TOKEN as string)}&q=${encodeURIComponent(env.IBKR_FLEX_QUERY_ID as string)}&v=3`, {
    headers: { "User-Agent": "KontoMate (+https://kontomate.com)" },
  });
  const sendXml = send.text;
  if (textOf(sendXml, "Status") !== "Success") {
    throw new ApiError(textOf(sendXml, "ErrorMessage") ? `IBKR Flex: ${shortNote(textOf(sendXml, "ErrorMessage") as string)}` : "ibkr_refused", 502);
  }
  const ref = textOf(sendXml, "ReferenceCode");
  const url = ownAddress(textOf(sendXml, "Url")) ?? `${FLEX}/GetStatement`;

  // The statement is generated asynchronously; poll for up to ~40 s.
  for (let attempt = 0; attempt < 10; attempt++) {
    await sleep(attempt === 0 ? 2000 : 4000);
    const res = await call(NAME, `${url}?t=${encodeURIComponent(env.IBKR_FLEX_TOKEN as string)}&q=${ref}&v=3`, {
      headers: { "User-Agent": "KontoMate (+https://kontomate.com)" },
    });
    const xml = res.text;
    if (xml.includes("<FlexQueryResponse")) return xml;
    const code = textOf(xml, "ErrorCode");
    if (code && !["1019", "1018"].includes(code)) {
      throw new ApiError(`IBKR Flex: ${shortNote(textOf(xml, "ErrorMessage") || code)}`, 502);
    }
  }
  throw new ApiError("ibkr_timeout", 504);
}

function assetClass(category: string, description: string, subCategory = ""): AssetClass {
  switch (category) {
    // subCategory is "ETF" for funds like VWCE, whose description ("VANG FTSE AW USDA") doesn't say so.
    case "STK": return subCategory.toUpperCase() === "ETF" || /\b(ETF|UCITS|ETC)\b/i.test(description) ? "etf" : "stock";
    case "FUND": return "fund";
    case "BOND": return "bond";
    case "CRYPTO": return "crypto";
    default: return "other";
  }
}

export async function fetchIbkr(env: Env): Promise<SyncBatch> {
  const xml = await fetchStatement(env);
  const statement = elements(xml, "FlexStatement")[0] ?? {};
  const info = elements(xml, "AccountInformation")[0] ?? {};
  const accountId = statement.accountId || info.accountId || "ibkr";
  const base = info.currency || "EUR";

  const holdings: SyncHolding[] = elements(xml, "OpenPosition")
    .filter((p) => p.levelOfDetail !== "LOT" && p.assetCategory !== "CASH" && num(p.position) !== 0)
    .map((p) => ({
      asset: {
        symbol: p.symbol,
        name: p.description || p.symbol,
        asset_class: assetClass(p.assetCategory, p.description ?? "", p.subCategory ?? ""),
        currency: p.currency,
        isin: p.isin || null,
        price_source: "provider" as const,
      },
      quantity: num(p.position),
      avg_cost: p.costBasisPrice ? num(p.costBasisPrice) : null,
      cost_currency: p.currency,
      provider_price: num(p.markPrice),
      provider_price_currency: p.currency,
      provider_value: num(p.positionValue),
      provider_value_currency: p.currency,
    }));

  // Cash: the BASE_SUMMARY row is the total in the base currency.
  const cashRows = elements(xml, "CashReportCurrency");
  const baseRow = cashRows.find((c) => c.currency === "BASE_SUMMARY");
  const cash = baseRow ? num(baseRow.endingCash) : cashRows.filter((c) => c.currency === base).reduce((s, c) => s + num(c.endingCash), 0);

  const income: SyncIncome[] = elements(xml, "CashTransaction")
    .filter((c) => /Dividends|Payment In Lieu|Broker Interest Received/i.test(c.type ?? "") && num(c.amount) > 0)
    .map((c) => ({
      external_id: c.transactionID || `${c.symbol}-${c.dateTime}-${c.amount}`,
      kind: /Interest/i.test(c.type) ? "interest" as const : "dividend" as const,
      amount: num(c.amount),
      currency: c.currency,
      paid_at: (c.settleDate || c.dateTime || "").replace(/^(\d{4})(\d{2})(\d{2}).*/, "$1-$2-$3").slice(0, 10),
      symbol: c.symbol || null,
    }))
    .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.paid_at));

  return {
    provider: "ibkr",
    connection: { external_id: "default", name: "Interactive Brokers", institution: "Interactive Brokers" },
    accounts: [{
      external_id: accountId,
      name: `IBKR ${accountId}`,
      kind: "broker",
      currency: base,
      balance: { amount: cash, currency: base },
      holdings,
      replace_holdings: true,
      income,
    }],
  };
}
