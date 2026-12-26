// Gold and silver are listed by name: their market codes (XAU, XAG) mean little to most people and go in the small text.
import { ASSET_CLASS_LABEL } from "@/lib/format";
import { displayName } from "@/lib/seed-names";

const METALS: Record<string, string> = { XAU: "gold", XAG: "silver" };

export const isMetal = (symbol: string | null | undefined): boolean => !!symbol && symbol in METALS;

/** What an asset is called in a list: "Gold", "BTC", "VWCE". */
export const assetTitle = (symbol: string): string => (isMetal(symbol) ? ASSET_CLASS_LABEL[METALS[symbol]] : symbol);

/** The small text under it: "XAU, Tavex" or "Bitcoin, Binance". A name that only repeats the symbol is left out. */
export const assetDetail = (symbol: string, name: string | null, ...rest: (string | null)[]): string =>
  [isMetal(symbol) ? symbol : name === symbol ? null : name, ...rest].filter(Boolean).map((s) => displayName(s)).join(", ");
