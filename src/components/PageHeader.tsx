import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SectionTabs } from "@/components/SectionTabs";
import { useNavGroup } from "@/lib/nav-visibility";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

interface PageHeaderProps {
  /** Page title. A page that shares its menu entry with others shows the entry's name instead: its tabs say which one is open. */
  title: string;
  /** Optional muted subtitle, shown from lg up: below, the actions leave it a few words. */
  subtitle?: string;
  /** Optional right-aligned actions (e.g. a refresh button). */
  right?: ReactNode;
  /** Where the back arrow navigates. Defaults to home. */
  backTo?: string;
}

/**
 * Standard sticky page header: back-arrow + title only (no logo/icon).
 * Height `h-16` matches the AppShell sidebar brand block, so the header and the
 * sidebar top align on desktop. Reserves right space (`pr-16`) below `md` so it
 * never collides with the global mobile hamburger (fixed top-right).
 * Pages of one menu entry (src/lib/nav.ts) get their tabs below it; they scroll away with the page.
 */
export function PageHeader({ title, subtitle, right, backTo = "/" }: PageHeaderProps) {
  const navigate = useNavigate();
  const group = useNavGroup();
  // Below lg, actions on the right (month picker, sync, add) move to a row under the title only when they
  // don't fit beside it (the title's flex basis is its own width), so the title isn't squeezed to a few
  // letters: from md up the menu takes 256 px. From lg up it is one 64 px row.
  return (
    <>
      <header className={cn("sticky top-0 z-30 flex items-center bg-background/80 backdrop-blur-md backdrop-saturate-150 border-b border-border",
        right ? "min-h-16 lg:h-16" : "h-16")}>
        <div className={cn("w-full flex items-center gap-3 pl-3 pr-16 md:px-6", right && "flex-wrap gap-y-1 py-2 lg:flex-nowrap lg:py-0")}>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => navigate(backTo)}
            className="rounded-md text-muted-foreground hover:bg-accent hover:text-foreground shrink-0"
            aria-label={t("common.back")}
          >
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div className={cn("min-w-0", right ? "flex-auto lg:flex-1" : "flex-1")}>
            <h1 className="font-semibold tracking-[-0.02em] text-foreground text-lg sm:text-xl truncate leading-tight">
              {group ? t(group.item.title) : title}
            </h1>
            {subtitle && (
              <p className="hidden lg:block text-xs text-muted-foreground truncate leading-tight mt-0.5">
                {subtitle}
              </p>
            )}
          </div>
          {right && <div className="ml-auto flex shrink-0 items-center justify-end gap-2">{right}</div>}
        </div>
      </header>
      {group && <SectionTabs {...group} />}
    </>
  );
}

export default PageHeader;
