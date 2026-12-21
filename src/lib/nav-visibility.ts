/** The menu follows what the user said they track in the welcome guide (Car, Property, Portfolio, Recurring, Markets), unless "Show all sections" is on. */
import { useAiStatus } from "@/lib/ai-status";
import { useFinance } from "@/lib/api";
import type { Settings } from "@/lib/finance-types";
import type { OnboardingStatus, Track } from "@/lib/onboarding";

/**
 * A menu item tied to a track is hidden when the guide saved tracks (at least one) without it. Never saved or none
 * ticked (the step was skipped) shows everything. Hidden pages stay reachable by URL.
 */
export function navItemVisible(item: { track?: Track | Track[] }, tracks: Track[] | undefined, showAll: boolean): boolean {
  if (!item.track || showAll || !tracks || tracks.length === 0) return true;
  const wanted = Array.isArray(item.track) ? item.track : [item.track];
  return wanted.some((x) => tracks.includes(x));
}

/** Owner only: the tracks the guide saved and the "Show all sections" setting. Other roles see their whole menu. */
export function useNavFilter(enabled: boolean): (item: { track?: Track | Track[]; needsAi?: boolean }) => boolean {
  const onboarding = useFinance<OnboardingStatus>("onboarding.status", {}, { enabled });
  const settings = useFinance<Settings>("settings.get", {}, { enabled });
  const ai = useAiStatus();
  const tracks = onboarding.data?.state?.tracks;
  const aiMissing = enabled && !!ai.data && !ai.data.configured;
  const showAll = settings.data?.settings?.nav_show_all === true;
  return (item) => !(item.needsAi && aiMissing) && navItemVisible(item, tracks, showAll);
}
