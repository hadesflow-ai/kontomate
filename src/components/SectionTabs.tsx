import { useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";
import { UnseenDot } from "@/components/UnseenDot";
import { isAt, type NavItem, type NavTab } from "@/lib/nav";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/** The pages of one menu entry as tabs under the page header. Links, because each page keeps its own address. */
export function SectionTabs({ item, tabs }: { item: NavItem; tabs: NavTab[] }) {
  const { pathname } = useLocation();
  const open = useRef<HTMLAnchorElement>(null);
  // On a narrow window the row scrolls sideways: show the open tab.
  useEffect(() => { open.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [pathname]);
  return (
    <nav aria-label={t(item.title)} className="no-scrollbar overflow-x-auto px-1 md:pl-16">
      <ul className="flex">
        {tabs.map((tab) => {
          const current = isAt(tab.route, pathname);
          return (
            <li key={tab.route}>
              <Link
                ref={current ? open : undefined}
                to={tab.route}
                aria-current={current ? "page" : undefined}
                className={cn(
                  "relative flex h-11 items-center gap-1.5 whitespace-nowrap rounded-sm px-3 text-sm font-medium transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  current
                    ? "text-foreground after:absolute after:inset-x-3 after:bottom-1 after:h-0.5 after:rounded-full after:bg-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t(tab.tab ?? tab.title)}
                {tab.route === "/releases" && <UnseenDot />}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
