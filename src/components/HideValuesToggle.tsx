import { Eye, EyeOff } from "lucide-react";
import { usePrivacy } from "@/lib/privacy";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/**
 * Show / hide all amounts. "icon" = the eye next to a balance; "row" = a labelled menu item.
 * Its name says what a click does, so no aria-pressed: "Show amounts, pressed" would say the opposite.
 */
export function HideValuesToggle({ variant = "icon", className }: { variant?: "icon" | "row"; className?: string }) {
  const { hidden, toggle } = usePrivacy();
  const Icon = hidden ? EyeOff : Eye;
  const label = hidden ? t("privacy.show") : t("privacy.hide");

  if (variant === "row") {
    return (
      <button
        type="button"
        onClick={toggle}
        className={cn(
          "w-full flex items-center gap-3 rounded-md px-3 h-11 text-sm font-medium text-left text-muted-foreground transition-colors",
          "hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:ring-inset",
          className,
        )}
      >
        <Icon className="h-5 w-5 shrink-0" aria-hidden />
        {label}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors",
        "hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      <Icon className="h-[18px] w-[18px]" aria-hidden />
    </button>
  );
}

export default HideValuesToggle;
