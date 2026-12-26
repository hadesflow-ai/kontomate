import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { CheckCircle2, KeyRound, Loader2, Sparkles, Trash2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, NativeSelect, Panel } from "@/components/finance/ui";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import { AI_KEY, aiCall, useAiStatus } from "@/lib/ai-status";
import { t, tMaybe } from "@/i18n";

/**
 * Settings → AI: the user's own AI service and key (server/ai/config.ts). The key goes to the local server once
 * and never comes back: the page only sees its last 4 characters.
 */

const DEFAULT_MODEL = "anthropic/claude-haiku-5.5";

/** Shown on the Assistant and Import pages while no AI is set up. */
export function AiNeededNotice({ feature }: { feature: "assistant" | "import" }) {
  const status = useAiStatus();
  if (!status.data || status.data.configured) return null;
  return (
    <div role="status" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 card-soft sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <span className="icon-tile mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-secondary text-foreground"><Sparkles className="h-5 w-5" aria-hidden /></span>
        <div>
          <p className="font-medium">{t("ai.neededTitle")}</p>
          <p className="text-sm text-muted-foreground">{t(feature === "assistant" ? "ai.neededAssistant" : "ai.neededImport")}</p>
          {feature === "import" && (
            <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="text-muted-foreground">{t("ai.altLead")}</span>
              <Link to="/connections" className="font-medium underline underline-offset-2">{t("ai.altBank")}</Link>
              <Link to="/accounts" className="font-medium underline underline-offset-2">{t("ai.altManual")}</Link>
            </p>
          )}
        </div>
      </div>
      <Button asChild variant="outline"><Link to="/settings#ai"><KeyRound /> {t("ai.setUp")}</Link></Button>
    </div>
  );
}

export function AiPanel() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const status = useAiStatus();
  const s = status.data;
  const [provider, setProvider] = useState<"openrouter" | "custom">("openrouter");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<null | "save" | "test" | "remove">(null);

  useEffect(() => {
    if (!s) return;
    setProvider(s.provider);
    setBaseUrl(s.provider === "custom" ? s.base_url : "");
    setModel(s.model === DEFAULT_MODEL ? "" : s.model);
  }, [s]);

  const run = async (kind: "save" | "test" | "remove", body: Record<string, unknown>) => {
    setBusy(kind);
    setError("");
    try {
      const r = await aiCall(body);
      if (kind === "test") {
        toast({ title: t("ai.testOk") });
      } else {
        qc.setQueryData(AI_KEY, r);
        setKey("");
        toast({ title: t(kind === "save" ? "ai.saved" : "ai.removed") });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : t("api.unavailable");
      if (kind === "test") toast({ title: t("ai.testFailed"), description: msg, variant: "destructive" });
      else setError(msg);
    } finally {
      setBusy(null);
    }
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    void run("save", { action: "set", provider, base_url: provider === "custom" ? baseUrl : undefined, model, key });
  };

  if (!s) return null;
  const sameProvider = s.provider === provider;
  return (
    <section>
      <Panel title={t("ai.title")} description={t("ai.text")}>
        <details className="mb-4 rounded-lg border border-border p-3 text-sm">
          <summary className="cursor-pointer font-medium">{t("ai.sent")}</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
            {(["ai.sentFile", "ai.sentSort", "ai.sentChat", "ai.sentReport"] as const).map((k) => <li key={k}>{t(k)}</li>)}
          </ul>
          <p className="mt-2 text-muted-foreground">{t("ai.sentMask")}</p>
        </details>
        {s.configured && (
          <p className="mb-4 flex items-center gap-2 text-sm">
            <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
            <span>{t("ai.on", { provider: s.provider === "openrouter" ? "OpenRouter" : s.base_url, model: s.model })}</span>
          </p>
        )}
        <form onSubmit={save} className="max-w-lg space-y-4">
          <Field id="ai-provider" label={t("ai.provider")}>
            <NativeSelect id="ai-provider" value={provider} onChange={(e) => setProvider(e.target.value as "openrouter" | "custom")}>
              <option value="openrouter">{t("ai.openrouter")}</option>
              <option value="custom">{t("ai.custom")}</option>
            </NativeSelect>
          </Field>
          {provider === "custom" && (
            <Field id="ai-url" label={t("ai.baseUrl")} hint={t("ai.baseUrlHint")}>
              <Input id="ai-url" inputMode="url" placeholder="http://localhost:11434/v1" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
            </Field>
          )}
          <Field id="ai-key" label={t("ai.key")}
            hint={s.key_hint && sameProvider ? t("ai.keySaved", { hint: s.key_hint }) : provider === "custom" ? t("ai.keyOptional") : t("ai.keyHint")}>
            <Input id="ai-key" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)}
              placeholder={s.key_hint && sameProvider ? s.key_hint : provider === "openrouter" ? "sk-or-…" : ""} />
          </Field>
          <details className="rounded-lg border border-border p-3" open={!!model}>
            <summary className="cursor-pointer text-sm font-medium">{t("ai.advanced")}</summary>
            <div className="mt-3">
              <Field id="ai-model" label={t("ai.model")} hint={t("ai.modelHint", { model: DEFAULT_MODEL })}>
                <Input id="ai-model" spellCheck={false} placeholder={DEFAULT_MODEL} value={model} onChange={(e) => setModel(e.target.value)} />
              </Field>
            </div>
          </details>
          <p className="text-xs text-muted-foreground">{t(s.secure_storage ? "ai.secureStorage" : "ai.plainStorage")}</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="outline" disabled={!!busy}>{busy === "save" && <Loader2 className="animate-spin" />} {t("ai.save")}</Button>
            {s.configured && (
              <>
                <Button type="button" variant="outline" disabled={!!busy} onClick={() => run("test", { action: "test" })}>
                  {busy === "test" ? <Loader2 className="animate-spin" /> : <Sparkles />} {t("ai.test")}
                </Button>
                <Button type="button" variant="ghost" disabled={!!busy} onClick={() => run("remove", { action: "remove" })}>
                  {busy === "remove" ? <Loader2 className="animate-spin" /> : <Trash2 />} {t("ai.remove")}
                </Button>
              </>
            )}
          </div>
        </form>
        <AiLimits />
      </Panel>
    </section>
  );
}

type UsageKind = { kind: "assistant" | "import" | "categorize"; used: number; limit: number; default: number; lifted_today: boolean };

/** Daily limits: guardrails on the user's own AI credit. Reaching one asks before going on (src/lib/ai-limit.ts). */
function AiLimits() {
  const { toast } = useToast();
  const status = useFinance<{ kinds: UsageKind[] }>("usage.status");
  const setLimits = useFinanceMutation<{ kinds: UsageKind[] }>("usage.set_limits");
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const kinds = status.data?.kinds ?? [];

  useEffect(() => {
    if (status.data) setValues(Object.fromEntries(status.data.kinds.map((k) => [k.kind, String(k.limit)])));
  }, [status.data]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    try {
      await setLimits.mutateAsync({ limits: Object.fromEntries(kinds.map((k) => [k.kind, values[k.kind] === "" ? null : Number(values[k.kind])])) });
      toast({ title: t("ai.limitsSaved") });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("api.unavailable"));
    }
  };

  if (!kinds.length) return null;
  return (
    <form onSubmit={save} className="mt-6 max-w-lg space-y-4 border-t border-border pt-5">
      <div>
        <h3 className="font-semibold">{t("ai.limitsTitle")}</h3>
        <p className="text-sm text-muted-foreground">{t("ai.limitsText")}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {kinds.map((k) => (
          <Field key={k.kind} className="flex flex-col [&>label]:flex [&>label]:flex-1 [&>label]:items-end" id={`ai-limit-${k.kind}`} label={tMaybe(`ai.limitKind.${k.kind}`) ?? k.kind}
            hint={k.lifted_today ? t("ai.limitLifted", { used: k.used }) : t("ai.limitUsed", { used: k.used, limit: k.limit })}>
            <Input id={`ai-limit-${k.kind}`} type="number" inputMode="numeric" min={1} max={10000} step={1} placeholder={String(k.default)}
              value={values[k.kind] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [k.kind]: e.target.value }))} />
          </Field>
        ))}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" variant="outline" disabled={setLimits.isPending}>{setLimits.isPending && <Loader2 className="animate-spin" />} {t("ai.limitsSave")}</Button>
    </form>
  );
}
