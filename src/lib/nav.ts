// The app's navigation: the menu (sidebar and phone drawer), the tabs under a page's header, and the page names.
// One menu entry per group; the pages of a group keep their own addresses (links, notifications and bookmarks still
// work) and share tabs. Titles are translation keys (src/i18n).
import {
  Bell, Building2, Car, CirclePlus, FileText, Home, Landmark, LifeBuoy, MessageSquare, PieChart, PiggyBank, Repeat, Settings, Target, type LucideIcon,
} from "lucide-react";
import type { MessageKey } from "@/i18n";
import type { Track } from "@/lib/onboarding";

export interface NavPage {
  /** The page's name, in the menu and in the window title. */
  title: MessageKey;
  route: string;
  /** Hidden when the welcome guide saved tracks without this one (see nav-visibility.ts). The page stays reachable by URL. */
  track?: Track | Track[];
  /** Hidden until an AI service is set up. */
  needsAi?: boolean;
}

export interface NavTab extends NavPage {
  /** A shorter name for the tab, where the group's name above it already says the rest. */
  tab?: MessageKey;
}

export interface NavItem extends NavPage {
  icon: LucideIcon;
  /** The pages of the group; the first one is at the entry's own address. */
  tabs?: NavTab[];
}

export interface NavSection {
  /** Group label. Without one, a little space sets the group apart. */
  title?: MessageKey;
  items: NavItem[];
}

export const NAV_SECTIONS: NavSection[] = [
  {
    items: [
      { title: "nav.dashboard", route: "/", icon: Home },
      { title: "nav.alerts", route: "/alerts", icon: Bell },
      { title: "nav.assistant", route: "/assistant", icon: MessageSquare, needsAi: true },
    ],
  },
  {
    title: "nav.money",
    items: [
      { title: "nav.accounts", route: "/accounts", icon: Landmark },
      {
        title: "nav.budget", route: "/budget", icon: PiggyBank, tabs: [
          { title: "nav.budget", tab: "nav.tab.thisMonth", route: "/budget" },
          { title: "nav.plan", route: "/plan" },
        ],
      },
      { title: "nav.subscriptions", route: "/subscriptions", icon: Repeat },
      { title: "nav.goals", route: "/goals", icon: Target },
    ],
  },
  {
    title: "nav.investments",
    items: [
      {
        title: "nav.portfolio", route: "/portfolio", icon: PieChart, tabs: [
          { title: "nav.portfolio", tab: "nav.tab.assets", route: "/portfolio", track: ["investments", "crypto", "gold_cash"] },
          { title: "nav.recurring", tab: "nav.tab.recurring", route: "/recurring", track: ["investments", "crypto"] },
          { title: "nav.markets", route: "/markets", track: ["investments", "crypto"] },
        ],
      },
    ],
  },
  {
    title: "nav.homeCar",
    items: [
      { title: "nav.property", route: "/property", icon: Building2, track: "property" },
      { title: "nav.car", route: "/car", icon: Car, track: "car" },
    ],
  },
  {
    items: [
      { title: "nav.reports", route: "/reports", icon: FileText },
      {
        title: "nav.addData", route: "/import", icon: CirclePlus, tabs: [
          { title: "nav.import", route: "/import" },
          { title: "nav.connections", route: "/connections" },
          // Opens the "Add an account" dialog on Accounts.
          { title: "nav.tab.byHand", route: "/accounts?add=1" },
        ],
      },
    ],
  },
];

/** Below the menu, always in view. */
export const NAV_FOOTER: NavItem[] = [
  { title: "nav.settings", route: "/settings", icon: Settings },
  {
    title: "nav.help", route: "/support", icon: LifeBuoy, tabs: [
      { title: "nav.help", tab: "nav.tab.articles", route: "/support" },
      { title: "nav.feedback", route: "/feedback" },
      { title: "nav.releases", route: "/releases" },
    ],
  },
];

export type NavFilter = (page: NavPage) => boolean;

/** Whether an address is this page or one below it. A route with a query (a dialog on another page) is never a page. */
export const isAt = (route: string, pathname: string) => pathname === route || (route !== "/" && pathname.startsWith(`${route}/`));

const ALL_ITEMS = [...NAV_SECTIONS.flatMap((s) => s.items), ...NAV_FOOTER];

/** The menu entry a page belongs to. */
export const navItemAt = (pathname: string): NavItem | undefined =>
  ALL_ITEMS.find((i) => (i.tabs ?? [i]).some((p) => isAt(p.route, pathname)));

/** The page at an address; its title names the window. */
export const navPageAt = (pathname: string): NavPage | undefined =>
  ALL_ITEMS.flatMap((i): NavPage[] => i.tabs ?? [i]).find((p) => isAt(p.route, pathname));

/** The menu without hidden entries (a group shows while one of its pages does) and without sections left empty. */
export const visibleSections = (visible: NavFilter): NavSection[] =>
  NAV_SECTIONS.map((s) => ({ ...s, items: s.items.filter((i) => (i.tabs ?? [i]).some(visible)) })).filter((s) => s.items.length > 0);

/** The tabs of an entry without hidden pages, except the one that is open. */
export const visibleTabs = (item: NavItem, visible: NavFilter, pathname: string): NavTab[] =>
  (item.tabs ?? []).filter((p) => visible(p) || isAt(p.route, pathname));
