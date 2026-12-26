import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info } from "lucide-react";
import { cn } from "@/lib/utils";

const TONES = {
  error: { icon: AlertTriangle, box: "border-destructive/40 bg-destructive/10", mark: "text-destructive" },
  warning: { icon: AlertTriangle, box: "border-warning/40 bg-warning/10", mark: "text-warning" },
  success: { icon: CheckCircle2, box: "border-success/40 bg-success/10", mark: "text-success" },
  info: { icon: Info, box: "border-border bg-secondary", mark: "text-muted-foreground" },
};

/** A message that stays on the page next to what it is about (a toast is gone before it is read). An error is read out at once. */
export function Notice({ tone = "warning", title, children, action, className }: {
  tone?: keyof typeof TONES; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string;
}) {
  const { icon: Icon, box, mark } = TONES[tone];
  return (
    <div role={tone === "error" ? "alert" : "status"} className={cn("flex items-start gap-3 rounded-lg border p-3 text-sm text-foreground", box, className)}>
      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", mark)} aria-hidden />
      {/* On a phone the button stands under the text, which keeps its full width. */}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-3 sm:flex-row">
        <div className="min-w-0 space-y-1 sm:flex-1">
          {title && <p className="font-medium">{title}</p>}
          {children}
        </div>
        {action}
      </div>
    </div>
  );
}
