// Single source of truth for the app navigation (sidebar + mobile drawer + home tiles).
// Sections render in order; items are role-filtered and sections with no
// visible items are hidden. The first (title-less) section is the pinned
// Dashboard. Logout is handled by AppShell, not listed here. Titles are translation keys (src/i18n).
//

import {
  Home, MessageSquare, Landmark, PiggyBank, Wallet, Repeat, Car, Building2, PieChart, CalendarClock, LineChart, Target,
  Bell, FileText, Upload, Link2, Settings, LifeBuoy, MessageSquareHeart, Sparkles, type LucideIcon,
} from "lucide-react";
import type { UserRole } from "@/contexts/AuthContext";
import type { MessageKey } from "@/i18n";
import type { Track } from "@/lib/onboarding";

export interface NavItem {
  /** Translation key — render with t(item.title). */
  title: MessageKey;
  route: string;
  icon: LucideIcon;
  roles: UserRole[];
  /** Coming-soon: shown but dimmed, badged "Soon", and not navigable. */
  locked?: boolean;
  /** Hidden from the menu when the welcome guide saved tracks without this one (see nav-visibility.ts). The page stays reachable by URL. */
  track?: Track | Track[];
  /** Hidden from the menu until an AI service is set up (the dashboard button leads to the setup instead). */
  needsAi?: boolean;
}

export interface NavSection {
  /** Group label (translation key). Omit for the pinned top group (Dashboard). */
  title?: MessageKey;
  items: NavItem[];
}

const OWNER: UserRole[] = ["owner"];

export const NAV_SECTIONS: NavSection[] = [
  {
    items: [
      { title: "nav.dashboard", route: "/", icon: Home, roles: OWNER },
      { title: "nav.assistant", route: "/assistant", icon: MessageSquare, roles: OWNER, needsAi: true },
    ],
  },
  {
    title: "nav.money",
    items: [
      { title: "nav.accounts", route: "/accounts", icon: Landmark, roles: OWNER },
      { title: "nav.import", route: "/import", icon: Upload, roles: OWNER },
      { title: "nav.connections", route: "/connections", icon: Link2, roles: OWNER },
      { title: "nav.budget", route: "/budget", icon: PiggyBank, roles: OWNER },
      { title: "nav.plan", route: "/plan", icon: Wallet, roles: OWNER },
      { title: "nav.goals", route: "/goals", icon: Target, roles: OWNER },
      { title: "nav.subscriptions", route: "/subscriptions", icon: Repeat, roles: OWNER },
      { title: "nav.property", route: "/property", icon: Building2, roles: OWNER, track: "property" },
      { title: "nav.car", route: "/car", icon: Car, roles: OWNER, track: "car" },
    ],
  },
  {
    title: "nav.investments",
    items: [
      { title: "nav.portfolio", route: "/portfolio", icon: PieChart, roles: OWNER, track: ["investments", "crypto", "gold_cash"] },
      { title: "nav.recurring", route: "/recurring", icon: CalendarClock, roles: OWNER, track: ["investments", "crypto"] },
      { title: "nav.markets", route: "/markets", icon: LineChart, roles: OWNER, track: ["investments", "crypto"] },
    ],
  },
  {
    title: "nav.alertsReports",
    items: [
      { title: "nav.alerts", route: "/alerts", icon: Bell, roles: OWNER },
      { title: "nav.reports", route: "/reports", icon: FileText, roles: OWNER },
    ],
  },
  {
    title: "nav.data",
    items: [
      { title: "nav.settings", route: "/settings", icon: Settings, roles: OWNER },
    ],
  },
  {
    title: "nav.help",
    items: [
      { title: "nav.support", route: "/support", icon: LifeBuoy, roles: OWNER },
      { title: "nav.feedback", route: "/feedback", icon: MessageSquareHeart, roles: OWNER },
      { title: "nav.releases", route: "/releases", icon: Sparkles, roles: OWNER },
    ],
  },
];
