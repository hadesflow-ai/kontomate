import { Building2, Car, Coins, Landmark, Link2, Plug, Upload, Wallet, type LucideIcon } from "lucide-react";
import type { MessageKey } from "@/i18n";
import type { Track } from "@/lib/onboarding";

export interface Source { key: string; icon: LucideIcon; title: MessageKey; text: MessageKey; to: string }

/** By hand: no file, no bank and no key needed, so it is the first choice for everybody (also for cash at home). */
const BY_HAND: Source = { key: "account", icon: Wallet, title: "onboarding.source.account", text: "onboarding.source.accountText", to: "/accounts?add=1" };

/** Ways to add the first account: by hand, then what fits the ticked tracks, a bank before platforms; everything when nothing is ticked. */
export function sourcesFor(tracks: Track[], aiMissing: boolean): Source[] {
  const all: [Track[], Source][] = [
    [["bank", "budget"], { key: "bank", icon: Upload, title: "onboarding.source.import", text: aiMissing ? "onboarding.source.importTextNoAi" : "onboarding.source.importText", to: "/import?kind=transactions" }],
    [["bank"], { key: "connect-bank", icon: Landmark, title: "onboarding.source.connectBank", text: "onboarding.source.connectBankText", to: "/connections" }],
    [["investments", "crypto"], { key: "connect-platform", icon: Link2, title: "onboarding.source.connectPlatform", text: "onboarding.source.connectPlatformText", to: "/connections" }],
    [["investments", "crypto"], { key: "platform", icon: Plug, title: "onboarding.source.platform", text: "onboarding.source.platformText", to: "/import?kind=holdings" }],
    [["gold_cash"], { key: "manual", icon: Coins, title: "onboarding.source.manual", text: "onboarding.source.manualText", to: "/portfolio" }],
    [["property"], { key: "property", icon: Building2, title: "onboarding.source.property", text: "onboarding.source.propertyText", to: "/property" }],
    [["car"], { key: "car", icon: Car, title: "onboarding.source.car", text: "onboarding.source.carText", to: "/car" }],
  ];
  const picked = all.filter(([ts]) => ts.some((x) => tracks.includes(x))).map(([, s]) => s);
  return [BY_HAND, ...(picked.length ? picked : all.map(([, s]) => s))];
}
