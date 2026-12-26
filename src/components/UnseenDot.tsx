import { useEffect, useState } from "react";
import { releasesUnseen } from "@/lib/releases-seen";
import { t } from "@/i18n";

/** A dot until the latest release notes were opened: on Help in the menu and on its "What's new" tab. */
export function UnseenDot() {
  const [unseen, setUnseen] = useState(releasesUnseen);
  useEffect(() => {
    const update = () => setUnseen(releasesUnseen());
    window.addEventListener("releases-seen", update);
    return () => window.removeEventListener("releases-seen", update);
  }, []);
  if (!unseen) return null;
  return (
    <span className="h-2 w-2 shrink-0 rounded-full bg-foreground">
      <span className="sr-only">{t("releases.unseen")}</span>
    </span>
  );
}
