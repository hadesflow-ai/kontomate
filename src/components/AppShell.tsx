import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useLocation } from "react-router";
import { Sheet, SheetContent, SheetTrigger, SheetTitle } from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Menu, Lock } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAuth, type UserRole } from "@/contexts/AuthContext";
import { NAV_SECTIONS } from "@/lib/nav";
import { useNavFilter } from "@/lib/nav-visibility";
import { APP_NAME } from "@/lib/app";
import { t } from "@/i18n";
import { LanguageSelect } from "@/components/LanguageSelect";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { HideValuesToggle } from "@/components/HideValuesToggle";
import { StaleNotice } from "@/components/StaleNotice";
import { BUILD_ID } from "@/content/releases";
import { releasesUnseen } from "@/lib/releases-seen";

const SIDEBAR_WIDTH = "w-64"; // 16rem / 256px — must match the md:pl-64 content offset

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

/** Language, hide amounts, and the build line at the bottom of the menu. */
function SidebarFooter() {
  return (
    <div className="p-3 border-t border-sidebar-border shrink-0 space-y-0.5">
      <LanguageSelect variant="row" />
      <HideValuesToggle variant="row" />
      <BuildLine />
    </div>
  );
}

/** The exact deploy (build ddmmyyyyhhmm, Sofia) and a link to What's new, with a dot until the latest notes are seen. */
function BuildLine() {
  const [unseen, setUnseen] = useState(releasesUnseen);
  useEffect(() => {
    const update = () => setUnseen(releasesUnseen());
    window.addEventListener("releases-seen", update);
    return () => window.removeEventListener("releases-seen", update);
  }, []);
  return (
    <Link to="/releases" className="flex items-center justify-between gap-2 rounded-md px-3 pt-2 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <span className="flex items-center gap-1.5">
        {t("releases.whatsNew")}
        {unseen && <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-label={t("releases.unseen")} />}
      </span>
      <span className="font-mono">{t("releases.buildShort", { build: BUILD_ID })}</span>
    </Link>
  );
}

interface NavListProps {
  role: UserRole;
  pathname: string;
  onNavigate: (route: string) => void;
}

function NavList({ role, pathname, onNavigate }: NavListProps) {
  const visible = useNavFilter(role === "owner");
  const sections = NAV_SECTIONS.map((section) => ({
    ...section,
    items: section.items.filter((item) => item.roles.includes(role) && visible(item)),
  })).filter((section) => section.items.length > 0);

  return (
    <nav className="flex-1 overflow-y-auto modern-scrollbar p-3 flex flex-col gap-0.5">
      {sections.map((section, idx) => (
        <div key={section.title ?? `top-${idx}`}>
          {section.title && (
            <div className="px-3 pt-5 pb-2">
              <span className="eyebrow">{t(section.title)}</span>
            </div>
          )}
          {section.items.map((item) => {
            const Icon = item.icon;
            const locked = !!item.locked;
            const isActive = !locked && (pathname === item.route || pathname.startsWith(item.route + "/"));
            return (
              <button
                key={item.route}
                type="button"
                disabled={locked}
                aria-disabled={locked}
                aria-current={isActive ? "page" : undefined}
                onClick={() => {
                  if (!locked) onNavigate(item.route);
                }}
                className={cn(
                  "relative w-full flex items-center gap-3 rounded-md px-3 h-11 text-sm text-left transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:ring-inset",
                  locked
                    ? "text-muted-foreground/60 cursor-not-allowed"
                    : isActive
                      ? "bg-sidebar-accent text-foreground font-semibold before:absolute before:left-0 before:top-2 before:bottom-2 before:w-1 before:rounded-full before:bg-foreground"
                      : "font-medium text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
                )}
              >
                <Icon className={cn("w-5 h-5 shrink-0", isActive && "text-foreground")} />
                <span className="flex-1 truncate">{t(item.title)}</span>
                {locked && (
                  <Badge variant="secondary" className="gap-1 text-[10px] px-1.5 py-0">
                    <Lock className="w-2.5 h-2.5" />
                    {t("common.soon")}
                  </Badge>
                )}
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

interface AppShellProps {
  children: ReactNode;
}

/**
 * Global navigation chrome:
 *  • desktop (≥768px): permanent fixed left sidebar; page content gets md:pl-64
 *  • mobile (<768px): top-right ☰ opens a right-slide drawer (shadcn Sheet)
 */
export function AppShell({ children }: AppShellProps) {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  if (!user) return <>{children}</>;
  const role = user.role;

  return (
    <>
      {/* Desktop sidebar */}
      <aside
        className={cn(
          "hidden md:flex flex-col fixed top-0 left-0 h-full z-40 bg-sidebar border-r border-sidebar-border",
          SIDEBAR_WIDTH,
        )}
      >
        <Brand />
        <NavList role={role} pathname={location.pathname} onNavigate={(r) => navigate(r)} />
        <SidebarFooter />
      </aside>

      {/* Mobile hamburger + drawer */}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <button
            type="button"
            aria-label={t("common.menu")}
            className="md:hidden data-[state=open]:invisible fixed top-3 right-3 z-[45] h-10 w-10 flex items-center justify-center rounded-md bg-card/95 backdrop-blur border border-border text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Menu className="h-6 w-6" />
          </button>
        </SheetTrigger>
        <SheetContent side="right" className="sheet-safe w-72 p-0 flex flex-col gap-0 bg-sidebar border-sidebar-border">
          <SheetTitle className="sr-only">{t("common.menu")}</SheetTitle>
          <Brand inDrawer />
          <NavList
            role={role}
            pathname={location.pathname}
            onNavigate={(r) => {
              setOpen(false);
              navigate(r);
            }}
          />
          <SidebarFooter />
        </SheetContent>
      </Sheet>

      {/* Page content — shifted right of the desktop sidebar */}
      <div className="md:pl-64 min-h-screen">{children}</div>
      {/* Above the message field on the assistant's page */}
      <StaleNotice className={location.pathname === "/assistant" ? "bottom-28" : undefined} />
    </>
  );
}

export default AppShell;
