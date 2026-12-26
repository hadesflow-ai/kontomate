// Settings → Updates (electron/updater.ts): the version, the on/off switch, "Check now", and "Restart to update" once a
// download is ready. macOS (unsigned) only links to the download page. Hidden where updates aren't possible
// (development, npm run serve, a .deb install).
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Panel } from "@/components/finance/ui";
import { ActionRow } from "@/components/ActionRow";
import { useToast } from "@/hooks/use-toast";
import { formatDate } from "@/lib/format";
import { UPDATE_KEY, updateCall, useUpdateStatus } from "@/lib/update-status";
import { t } from "@/i18n";

export function UpdatePanel() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const s = useUpdateStatus().data;
  if (!s || s.state === "unsupported") return null;

  const post = async (body: Record<string, unknown>) => {
    setBusy(true);
    try { qc.setQueryData(UPDATE_KEY, await updateCall(body)); } catch (e) {
      toast({ title: t("settings.failed"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    } finally { setBusy(false); }
  };

  const line = (() => {
    switch (s.state) {
      case "checking": return t("update.checking");
      case "latest": return t("update.latest", { date: s.checked_at ? formatDate(s.checked_at, true) : "" });
      case "available": return t("update.available", { version: s.available ?? "" });
      case "downloading": return t("update.downloading", { version: s.available ?? "", progress: s.progress ?? 0 });
      case "ready": return t("update.ready", { version: s.available ?? "" });
      case "error": return t("update.error");
      default: return t("update.idle");
    }
  })();

  return (
    <Panel title={t("update.title")} description={t("update.text", { version: s.version ?? "" })}>
      <ul className="divide-y divide-border">
        <ActionRow title={t("update.auto")} text={s.mode === "notify" ? t("update.autoTextMac") : t("update.autoText")}>
          <Switch checked={!!s.enabled} disabled={busy} aria-label={t("update.auto")}
            onCheckedChange={(on) => void post({ action: "set", enabled: on })} />
        </ActionRow>
        <ActionRow title={t("update.status")} text={<span role="status">{line}</span>}>
          <div className="flex flex-wrap gap-2">
            {s.state === "ready" && (
              <Button onClick={() => void post({ action: "install" })} disabled={busy}><RotateCcw /> {t("update.restart")}</Button>
            )}
            {s.state === "available" && s.mode === "notify" && s.releases_url && (
              <Button asChild><a href={s.releases_url} target="_blank" rel="noreferrer"><Download /> {t("update.download")}</a></Button>
            )}
            <Button variant="outline" onClick={() => void post({ action: "check" })} disabled={busy || s.state === "checking" || s.state === "downloading"}>
              {busy || s.state === "checking" ? <Loader2 className="animate-spin" /> : <RefreshCw />} {t("update.checkNow")}
            </Button>
          </div>
        </ActionRow>
      </ul>
    </Panel>
  );
}
