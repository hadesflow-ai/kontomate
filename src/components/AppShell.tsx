import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { Menu } from "lucide-react";
import { Sheet, SheetContent, SheetTrigger, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { useAuth } from "@/contexts/AuthContext";
import { useFinance } from "@/lib/api";
import { NAV_FOOTER, navItemAt, navPageAt, visibleSections, type NavItem } from "@/lib/nav";
import { useNavFilter } from "@/lib/nav-visibility";
import { APP_NAME } from "@/lib/app";
import { t } from "@/i18n";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { HideValuesToggle } from "@/components/HideValuesToggle";
import { StaleNotice } from "@/components/StaleNotice";
import { UnseenDot } from "@/components/UnseenDot";
import { MAIN_ID, focusMain } from "@/lib/focus-main";

const SIDEBAR_WIDTH = "w-64"; // 16rem / 256px — must match the md:pl-64 content offset

/** Row height: 44 px in the phone drawer and on touch screens, 36 px next to a mouse, so the whole menu fits the window. */
const rowHeight = (inDrawer?: boolean) => (inDrawer ? "h-11" : "h-9 [@media(pointer:coarse)]:h-11");

/** inDrawer: leaves room on the right for the drawer's own close button. */
function Brand({ inDrawer }: { inDrawer?: boolean }) {
  return (
    <div className={cn("flex items-center gap-3 pl-4 h-16 border-b border-sidebar-border shrink-0", inDrawer ? "pr-14" : "pr-2")}>
      <Logo />
      <div className="flex min-w-0 flex-1 flex-col leading-tight gap-0.5">
        <span className="font-bold text-foreground text-lg leading-none tracking-tight">{APP_NAME}</span>
        <span className="eyebrow">{t("app.subtitle")}</span>
      </div>
      <ThemeToggle />
    </div>
  );
}

function MenuLink({ item, pathname, inDrawer, onNavigate, children }: {
  item: NavItem; pathname: string; inDrawer?: boolean; onNavigate?: () => void; children?: ReactNode;
}) {
  const Icon = item.icon;
  const current = navItemAt(pathname) === item;
  return (
    <Link
      to={item.route}
      onClick={onNavigate}
      // "true" on another page of the group: the entry is the current one, its own address isn't.
      aria-current={current ? (pathname === item.route ? "page" : "true") : undefined}
      className={cn(
        "relative flex w-full items-center gap-3 rounded-md px-3 text-sm transition-colors", rowHeight(inDrawer),
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:ring-inset",
        current
          ? "bg-sidebar-accent text-foreground font-semibold before:absolute before:left-0 before:top-2 before:bottom-2 before:w-1 before:rounded-full before:bg-foreground"
          : "font-medium text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
      )}
    >
      <Icon className="h-5 w-5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{t(item.title)}</span>
      {children}
    </Link>
  );
}

function UnreadBadge() {
  // New alerts come from the background jobs, so ask now and then; every change in the app asks again anyway.
  const { data } = useFinance<{ unread: number }>("notifications.list", { limit: 1 }, { refetchInterval: 5 * 60_000 });
  const unread = Number(data?.unread ?? 0);
  if (!unread) return null;
  return (
    <span className="stat-number min-w-5 shrink-0 rounded-full bg-foreground px-1.5 text-center text-[11px] leading-5 text-background">
      <span aria-hidden>{unread > 99 ? "99+" : unread}</span>
      <span className="sr-only">{t("nav.unread", { count: unread })}</span>
    </span>
  );
}

function MainMenu({ inDrawer, onNavigate }: { inDrawer?: boolean; onNavigate?: () => void }) {
  const { pathname } = useLocation();
  const sections = visibleSections(useNavFilter());
  const list = useRef<HTMLDivElement>(null);
  const entries = sections.reduce((n, s) => n + s.items.length, 0);

  // On a low window the list scrolls: keep the current entry in view.
  useEffect(() => {
    const show = () => list.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
    show();
    window.addEventListener("resize", show);
    return () => window.removeEventListener("resize", show);
  }, [pathname, entries]);

  const link = (item: NavItem) => (
    <MenuLink key={item.route} item={item} pathname={pathname} inDrawer={inDrawer} onNavigate={onNavigate}>
      {item.route === "/alerts" && <UnreadBadge />}
      {item.tabs?.some((tab) => tab.route === "/releases") && <UnseenDot />}
    </MenuLink>
  );

  return (
    <nav aria-label={t("common.menu")} className="flex min-h-0 flex-1 flex-col">
      <div ref={list} className="modern-scrollbar flex-1 overflow-y-auto p-3">
        {sections.map((section, i) => (
          <div key={section.items[0].route} className={cn(i > 0 && !section.title && "mt-3 border-t border-sidebar-border pt-3")}>
            {section.title && <p className="eyebrow px-3 pb-1.5 pt-4">{t(section.title)}</p>}
            {section.items.map(link)}
          </div>
        ))}
      </div>
      <div className="shrink-0 border-t border-sidebar-border p-3">
        {NAV_FOOTER.map(link)}
        <HideValuesToggle variant="row" className={rowHeight(inDrawer)} />
      </div>
    </nav>
  );
}

interface AppShellProps {
  children: ReactNode;
}

/**
 * Global navigation chrome, and the one <main> around every page:
 *  • desktop (≥768px): permanent fixed left sidebar; page content gets md:pl-64
 *  • mobile (<768px): top-right ☰ opens a right-slide drawer (shadcn Sheet)
 *  • the page's name in the window title, said to screen readers when it changes
 *  • a link past the menu, the first thing the Tab key reaches
 */
export function AppShell({ children }: AppShellProps) {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const page = navPageAt(pathname);
  const name = page ? t(page.title) : "404";
  useEffect(() => { document.title = `${name} · ${APP_NAME}`; }, [name]);

  if (!user) return <>{children}</>;

  return (
    <>
      <a href={`#${MAIN_ID}`} onClick={(e) => { e.preventDefault(); focusMain(); }}
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-foreground focus:px-4 focus:py-2.5 focus:text-sm focus:font-semibold focus:text-background focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background">
        {t("common.skipToContent")}
      </a>
      <p className="sr-only" aria-live="polite">{name}</p>

      {/* Desktop sidebar */}
      <aside
        className={cn(
          "hidden md:flex flex-col fixed top-0 left-0 h-full z-40 bg-sidebar border-r border-sidebar-border",
          SIDEBAR_WIDTH,
        )}
      >
        <Brand />
        <MainMenu />
      </aside>

      {/* Mobile hamburger + drawer */}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <button
            type="button"
            aria-label={t("common.menu")}
            className="md:hidden data-[state=open]:invisible fixed top-3 right-3 z-[45] h-11 w-11 flex items-center justify-center rounded-md bg-card/95 backdrop-blur border border-border text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Menu className="h-6 w-6" />
          </button>
        </SheetTrigger>
        <SheetContent side="right" aria-describedby={undefined} className="sheet-safe w-72 p-0 flex flex-col gap-0 bg-sidebar border-sidebar-border">
          <SheetTitle className="sr-only">{t("common.menu")}</SheetTitle>
          <Brand inDrawer />
          <MainMenu inDrawer onNavigate={() => setOpen(false)} />
        </SheetContent>
      </Sheet>

      {/* Page content — shifted right of the desktop sidebar */}
      <main id={MAIN_ID} tabIndex={-1} className="md:pl-64 min-h-screen focus:outline-none">{children}</main>
      {/* Above the message field on the assistant's page */}
      <StaleNotice className={pathname === "/assistant" ? "bottom-28" : undefined} />
    </>
  );
}

export default AppShell;
