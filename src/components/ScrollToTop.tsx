import { useState, useEffect } from "react";
import { ArrowUp } from "lucide-react";
import { focusMain } from "@/lib/focus-main";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/** Floating "back to top" button in the corner, once the page is scrolled 300 px. Hidden, it is no tab stop either. */
export function ScrollToTop() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const handleScroll = () => setVisible(window.scrollY > 300);
    window.addEventListener("scroll", handleScroll, { passive: true });
    handleScroll();
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    // The button is about to disappear: the keyboard goes on at the top of the page.
    focusMain();
  };

  return (
    <button
      type="button"
      onClick={scrollToTop}
      aria-label={t("common.scrollTop")}
      className={cn(
        "fixed bottom-6 right-6 z-30 flex h-11 w-11 items-center justify-center rounded-full border border-foreground/20 bg-card text-foreground shadow-md",
        "transition-[opacity,visibility] duration-200 hover:border-foreground/40 motion-reduce:transition-none",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        // Shown, it inherits: behind the app lock the whole page is invisible, and this has to be too.
        visible ? "opacity-100" : "invisible opacity-0",
      )}
    >
      <ArrowUp className="h-5 w-5" aria-hidden />
    </button>
  );
}
