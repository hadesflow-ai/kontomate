// Small building blocks shared by the KontoMate pages. All use the house tokens.
import type { ReactNode } from "react";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { formatEur, formatMoney, formatPct, formatPeriod, shiftPeriod, toNumber } from "@/lib/format";
import PageHeader from "@/components/PageHeader";
import { t } from "@/i18n";

/** Standard page: sticky header + content column. */
export function Page({ title, subtitle, right, children, wide }: { title: string; subtitle?: string; right?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <>
      <PageHeader title={title} subtitle={subtitle} right={right} />
      <main className={cn("mx-auto w-full px-4 pb-16 pt-6 sm:px-6 lg:px-8", wide ? "max-w-7xl" : "max-w-6xl")}>{children}</main>
    </>
  );
}

/** Card panel with an optional heading row (exchange-app style: bold title, no divider). */
export function Panel({ title, description, action, children, className, bodyClassName }: {
  title?: ReactNode; description?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string;
}) {
  return (
    <section className={cn("card-soft rounded-lg border border-border bg-card", className)}>
      {(title || action) && (
        <header className="flex flex-wrap items-start justify-between gap-3 px-4 pt-4 sm:px-5">
          <div className="min-w-0">
            {title && <h2 className="text-[17px] font-semibold leading-tight">{title}</h2>}
            {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </header>
      )}
      <div className={cn("p-4 sm:p-5", bodyClassName)}>{children}</div>
    </section>
  );
}

/** Money in mono, coloured only when it represents a gain/loss. */
export function Money({ value, currency = "EUR", tone, sign, className }: {
  value: unknown; currency?: string; tone?: "auto" | "none"; sign?: boolean; className?: string;
}) {
  const n = toNumber(value);
  const color = tone === "auto" && n !== null ? (n > 0 ? "text-success" : n < 0 ? "text-destructive" : "") : "";
  return <span className={cn("stat-number whitespace-nowrap", color, className)}>{formatMoney(value, currency, { sign })}</span>;
}


/** +3,2% with an arrow; icon + sign, so it never relies on colour alone. */
export function Change({ pct, eur, className }: { pct?: number | null; eur?: number | null; className?: string }) {
  const n = toNumber(pct ?? eur);
  if (n === null) return <span className={cn("text-sm text-muted-foreground", className)}>—</span>;
  const up = n >= 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={cn("inline-flex items-center gap-1 stat-number text-sm", up ? "text-success" : "text-destructive", className)}>
      <Icon className="h-4 w-4" aria-hidden />
      {eur !== undefined && eur !== null && <span>{formatEur(eur, { sign: true })}</span>}
      {pct !== undefined && pct !== null && <span>{eur !== undefined && eur !== null ? `(${formatPct(pct)})` : formatPct(pct)}</span>}
    </span>
  );
}

/** +2,31% as a filled green/red pill, like an exchange price list. Sign + colour. */
export function ChangePill({ pct, suffix, className }: { pct: number | null | undefined; suffix?: string; className?: string }) {
  const n = toNumber(pct);
  if (n === null) return <span className={cn("text-xs text-muted-foreground", className)}>—</span>;
  return (
    <span className={cn(
      "inline-flex min-w-[4.5rem] items-center justify-center rounded-sm px-2 py-1 text-xs stat-number",
      n >= 0 ? "bg-success text-success-foreground" : "bg-destructive text-destructive-foreground",
      className,
    )}>
      {formatPct(n)}{suffix ? ` ${suffix}` : ""}
    </span>
  );
}

export function Stat({ label, value, hint, icon: Icon, className }: { label: string; value: ReactNode; hint?: ReactNode; icon?: React.ElementType; className?: string }) {
  return (
    <div className={cn("card-soft rounded-lg border border-border bg-card px-4 py-3.5", className)}>
      <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
        {Icon && <span className="icon-tile h-7 w-7 bg-secondary text-foreground"><Icon className="h-4 w-4" aria-hidden /></span>}
        {label}
      </div>
      <div className="stat-number mt-1.5 text-2xl tracking-[-0.02em]">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

export function EmptyState({ icon: Icon, title, text, action }: { icon?: React.ElementType; title: string; text?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      {Icon && (
        <span className="icon-tile mb-1 h-12 w-12 bg-secondary text-foreground">
          <Icon className="h-6 w-6" aria-hidden />
        </span>
      )}
      <p className="font-semibold">{title}</p>
      {text && <p className="max-w-md text-sm text-muted-foreground">{text}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message = error instanceof Error ? error.message : t("common.loadErrorText");
  return (
    <div role="alert" className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      <AlertTriangle className="h-6 w-6 text-destructive" aria-hidden />
      <p className="font-semibold">{t("common.loadErrorTitle")}</p>
      <p className="max-w-md text-sm text-muted-foreground">{message}</p>
      {onRetry && (
        <Button variant="outline" size="sm" className="mt-2" onClick={onRetry}>
          <RefreshCw /> {t("common.retry")}
        </Button>
      )}
    </div>
  );
}

export function LoadingRows({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("space-y-2", className)} aria-busy="true" aria-label={t("common.loading")}>
      {Array.from({ length: rows }).map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}
    </div>
  );
}

/** Wraps the three query states so pages only write the happy path. */
export function QueryState<T>({ query, children, loading, empty, isEmpty }: {
  query: { data: T | undefined; isLoading: boolean; error: unknown; refetch: () => unknown };
  children: (data: T) => ReactNode;
  loading?: ReactNode;
  empty?: ReactNode;
  isEmpty?: (data: T) => boolean;
}) {
  if (query.isLoading) return <>{loading ?? <LoadingRows />}</>;
  // Only without data: a refresh that fails keeps what is on screen, and any form open in it.
  if (query.data === undefined) return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  if (empty && isEmpty?.(query.data)) return <>{empty}</>;
  return <>{children(query.data)}</>;
}

export function MonthPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex items-center gap-1">
      <Button variant="ghost" size="icon" aria-label={t("common.prevMonth")} onClick={() => onChange(shiftPeriod(value, -1))}>
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <span className="min-w-[8.5rem] text-center text-sm font-semibold capitalize">{formatPeriod(value)}</span>
      <Button variant="ghost" size="icon" aria-label={t("common.nextMonth")} onClick={() => onChange(shiftPeriod(value, 1))}>
        <ChevronRight className="h-4 w-4" />
      </Button>
    </div>
  );
}

/** Destructive action behind a confirmation dialog. */
export function ConfirmAction({ trigger, title, description, confirmLabel, onConfirm, pending }: {
  trigger: ReactNode; title: string; description: string; confirmLabel: string; onConfirm: () => void; pending?: boolean;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} className="bg-destructive text-destructive-foreground hover:brightness-110">
            {pending && <Loader2 className="h-4 w-4 animate-spin" />} {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Label + control + helper/error text, wired for screen readers. */
export function Field({ id, label, hint, error, required, children, className }: {
  id: string; label: string; hint?: string; error?: string; required?: boolean; children: ReactNode; className?: string;
}) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <label htmlFor={id} className="text-sm font-medium">
        {label} {required && <span className="text-muted-foreground" aria-hidden>*</span>}
        {required && <span className="sr-only">{t("common.required")}</span>}
      </label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-xs text-destructive">{error}</p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

/** Native select styled like the house inputs (keyboard-friendly, no custom ARIA needed). */
export function NativeSelect({ className, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        "flex h-10 w-full rounded-sm border border-input bg-background px-3 py-2 text-sm text-foreground",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

/** Budget bars turn amber then red as the limit nears; goal bars (goal) turn green when reached. */
export function ProgressBar({ value, max, className, label, goal }: { value: number; max: number; className?: string; label: string; goal?: boolean }) {
  const pct = max > 0 ? Math.min((value / max) * 100, 100) : 0;
  const over = max > 0 && value > max;
  if (goal) {
    return (
      <div className={cn("h-2 w-full overflow-hidden rounded-full bg-muted", className)} role="progressbar" aria-label={label}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <div className={cn("h-full rounded-full", pct >= 100 ? "bg-success" : "bg-primary")} style={{ width: `${pct}%` }} />
      </div>
    );
  }
  return (
    <div className={cn("h-2 w-full overflow-hidden rounded-full bg-muted", className)} role="progressbar" aria-label={label}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
      <div className={cn("h-full rounded-full", over ? "bg-destructive" : pct >= 85 ? "bg-warning" : "bg-primary")} style={{ width: `${pct}%` }} />
    </div>
  );
}
