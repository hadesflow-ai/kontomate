import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { Check, ChevronDown, Copy, PlugZap } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { finance } from "@/lib/api";
import { MCP_KEY, useMcpInfo } from "@/lib/mcp-info";
import { Panel } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

type Client = "claude_desktop" | "claude_code" | "codex" | "cursor";
const CLIENTS: Client[] = ["claude_desktop", "claude_code", "codex", "cursor"];

/** A shell argument, quoted only when it needs it (paths with spaces). */
const shellArg = (s: string) => (/^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);
const tomlString = (s: string) => JSON.stringify(s);

/** What to paste into each AI app: they all start the same bridge (`KontoMate --mcp`). */
function snippet(client: Client, command: string, args: string[], env: Record<string, string>): string {
  const hasEnv = Object.keys(env).length > 0;
  const json = JSON.stringify({ mcpServers: { kontomate: { command, args, ...(hasEnv ? { env } : {}) } } }, null, 2);
  switch (client) {
    case "claude_desktop":
    case "cursor": return json;
    // -s user: works from any folder. '--' quoted: Windows PowerShell 5.1 drops a bare -- before a program's arguments.
    case "claude_code": return `claude mcp add -s user kontomate ${Object.entries(env).map(([k, v]) => `-e ${k}=${shellArg(v)} `).join("")}'--' ${[command, ...args].map(shellArg).join(" ")}`;
    case "codex": return `[mcp_servers.kontomate]\ncommand = ${tomlString(command)}\nargs = [${args.map(tomlString).join(", ")}]`
      + (hasEnv ? `\nenv = { ${Object.entries(env).map(([k, v]) => `${k} = ${tomlString(v)}`).join(", ")} }` : "");
  }
}

/**
 * Settings → Connect to AI apps (MCP): the config to paste into Claude Desktop, Claude Code, Codex or Cursor, what
 * they can see, and the switch that lets them also add or change data (off by default).
 */
export function McpPanel() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [client, setClient] = useState<Client>("claude_desktop");
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  // Technical, and only for people who use such an app: open on request, or when a link leads here.
  const linked = useLocation().hash === "#mcp";
  const [open, setOpen] = useState(linked);
  useEffect(() => { if (linked) setOpen(true); }, [linked]);
  const d = useMcpInfo().data;
  if (!d?.available || !d.command) return null; // the public demo has no bridge

  const text = snippet(client, d.command, d.args, d.env ?? {});
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      toast({ title: t("settings.failed"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    }
  };
  const setWrites = async (v: boolean) => {
    setSaving(true);
    try {
      await finance("settings.set", { key: "mcp_writes", value: v });
      await qc.invalidateQueries({ queryKey: MCP_KEY });
      toast({ title: v ? t("mcp.writesOn") : t("mcp.writesOff") });
    } catch (e) {
      toast({ title: t("mcp.notSaved"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };
  const reads = d.tools.filter((x) => !x.write);
  const writes = d.tools.filter((x) => x.write);

  return (
    <Panel title={t("mcp.title")} description={t("mcp.text")} bodyClassName={open ? undefined : "pt-3"}>
      <Button variant="outline" size="sm" aria-expanded={open} aria-controls="mcp-setup" onClick={() => setOpen(!open)}>
        <ChevronDown className={cn("transition-transform", open && "rotate-180")} /> {t("mcp.setUp")}
      </Button>
      {open && <div id="mcp-setup" className="mt-4 space-y-4 text-sm">
        <div role="tablist" aria-label={t("mcp.chooseApp")} className="flex flex-wrap gap-2">
          {CLIENTS.map((c) => (
            <Button key={c} role="tab" aria-selected={client === c} size="sm" variant={client === c ? "secondary" : "ghost"} onClick={() => setClient(c)}>
              {t(`mcp.client.${c}`)}
            </Button>
          ))}
        </div>
        <p className="text-muted-foreground">{t(`mcp.how.${client}`)}</p>
        <div className="relative">
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-secondary p-3 pr-12 font-mono text-xs leading-relaxed modern-scrollbar"><code>{text}</code></pre>
          <Button size="sm" variant="ghost" className="absolute right-1.5 top-1.5" onClick={copy} aria-label={t("mcp.copy")}>
            {copied ? <Check /> : <Copy />}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t("mcp.runningNote")}</p>

        <div className="flex items-start justify-between gap-4 border-t border-border pt-4">
          <div className="min-w-0">
            <label htmlFor="mcp-writes" className="font-medium">{t("mcp.writesTitle")}</label>
            <p id="mcp-writes-hint" className="mt-0.5 text-xs text-muted-foreground">{t("mcp.writesHint")}</p>
          </div>
          <Switch id="mcp-writes" aria-describedby="mcp-writes-hint" checked={d.writes} disabled={saving} onCheckedChange={setWrites} />
        </div>

        <details className="rounded-md border border-border p-3">
          <summary className="flex cursor-pointer items-center gap-2 font-medium"><PlugZap className="h-4 w-4" aria-hidden /> {t("mcp.toolsTitle", { count: d.tools.length })}</summary>
          <p className="mt-3 text-xs font-medium text-muted-foreground">{t("mcp.readTools")}</p>
          <p className="mt-1">{reads.map((x) => x.title).join(" · ")}</p>
          <p className="mt-3 text-xs font-medium text-muted-foreground">{t("mcp.writeTools")}</p>
          <p className={cn("mt-1", !d.writes && "text-muted-foreground line-through")}>{writes.map((x) => x.title).join(" · ")}</p>
        </details>
      </div>}
    </Panel>
  );
}
