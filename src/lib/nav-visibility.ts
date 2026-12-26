/** The menu follows what the user said they track in the welcome guide (Car, Property, Portfolio and its tabs), unless "Show all sections" is on. */
import { useLocation } from "react-router";
import { useAiStatus } from "@/lib/ai-status";
import { useFinance } from "@/lib/api";
import type { Settings } from "@/lib/finance-types";
import { navItemAt, visibleTabs, type NavFilter, type NavItem, type NavTab } from "@/lib/nav";
import type { OnboardingStatus, Track } from "@/lib/onboarding";

/**
 * A page tied to a track is hidden when the guide saved tracks (at least one) without it. Never saved or none
 * ticked (the step was skipped) shows everything. Hidden pages stay reachable by URL.
 */
export function navItemVisible(page: { track?: Track | Track[] }, tracks: Track[] | undefined, showAll: boolean): boolean {
  if (!page.track || showAll || !tracks || tracks.length === 0) return true;
  const wanted = Array.isArray(page.track) ? page.track : [page.track];
  return wanted.some((x) => tracks.includes(x));
}

/** What to show in the menu and the tabs: the tracks the guide saved, "Show all sections", and whether AI is set up. */
export function useNavFilter(): NavFilter {
  const onboarding = useFinance<OnboardingStatus>("onboarding.status");
  const settings = useFinance<Settings>("settings.get");
  const ai = useAiStatus();
  const tracks = onboarding.data?.state?.tracks;
  const showAll = settings.data?.settings?.nav_show_all === true;
  return (page) => (!page.needsAi || ai.data?.configured === true) && navItemVisible(page, tracks, showAll);
}

/** The menu entry of the open page with its tabs; null when the page doesn't share its entry with others. */
export function useNavGroup(): { item: NavItem; tabs: NavTab[] } | null {
  const { pathname } = useLocation();
  const visible = useNavFilter();
  const item = navItemAt(pathname);
  const tabs = item ? visibleTabs(item, visible, pathname) : [];
  return item && tabs.length > 1 ? { item, tabs } : null;
}
