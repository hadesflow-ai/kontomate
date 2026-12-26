import { useEffect, useRef, useState } from "react";
import { Check, ImagePlus, Loader2, Mic, Send, Sparkles, Square, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiPost, apiUpload, useFinance, useFinanceMutation, useRefreshFinance } from "@/lib/api";
import { config } from "@/lib/config";
import { AiNeededNotice } from "@/components/AiSettings";
import { withAiLimit } from "@/lib/ai-limit";
import { useAiStatus } from "@/lib/ai-status";
import type { ChatMessage } from "@/lib/finance-types";
import { formatMoney, formatPrice, formatRelative, maskAmounts } from "@/lib/format";
import { displayName } from "@/lib/seed-names";
import { ConfirmAction, ErrorState, LoadingRows } from "@/components/finance/ui";
import { Markdown } from "@/components/finance/Markdown";
import PageHeader from "@/components/PageHeader";
import { cn } from "@/lib/utils";
import { imageToJpegBase64 } from "@/lib/image";
import { getLanguage, t, type MessageKey } from "@/i18n";

const SUGGESTIONS: MessageKey[] = [
  "assistant.s1", "assistant.s2", "assistant.s3", "assistant.s4",
];

interface Attachment { name: string; mime: string; data: string; preview: string }

/** Photos are re-encoded (max 1600 px, JPEG) — receipts stay readable, payloads stay small. */
async function toAttachment(file: File): Promise<Attachment> {
  const { data, blob } = await imageToJpegBase64(file);
  return { name: file.name.replace(/\.\w+$/, ".jpg"), mime: "image/jpeg", data, preview: URL.createObjectURL(blob) };
}

const Assistant = () => {
  const history = useFinance<{ items: ChatMessage[] }>("chat.history", { limit: 100 }, { staleTime: Infinity });
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [sending, setSending] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const { toast } = useToast();
  const refresh = useRefreshFinance();
  // Without an AI key there is nobody to ask: the notice says how to set one up, and an old conversation stays readable.
  const ready = useAiStatus().data?.configured !== false;

  useEffect(() => { if (history.data) setMessages(history.data.items); }, [history.data]);
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages.length, sending]);

  const send = async (raw?: string) => {
    const message = (raw ?? text).trim();
    if ((!message && !attachments.length) || sending) return;
    const files = attachments;
    const mine: ChatMessage = {
      id: `local-${Date.now()}`, created_at: new Date().toISOString(), role: "user",
      content: message || t("assistant.photo"), attachments: files.map((a) => ({ name: a.name, mime: a.mime, preview: a.preview })),
    };
    setMessages((m) => [...m, mine]);
    setText("");
    setAttachments([]);
    setSending(true);
    try {
      const res = await withAiLimit(() => apiPost<{ reply: string }>(config.routes.assistant, {
        message, language: getLanguage(), attachments: files.map(({ name, mime, data }) => ({ name, mime, data })),
      }, 120_000));
      setMessages((m) => [...m, { id: `reply-${Date.now()}`, created_at: new Date().toISOString(), role: "assistant", content: res.reply || "…", attachments: null }]);
      refresh(); // the assistant may have proposed a change (shown above the message box for the user to confirm)
    } catch (error) {
      setMessages((m) => m.filter((x) => x.id !== mine.id));
      setText(message);
      setAttachments(files);
      toast({ title: t("assistant.noReply"), description: error instanceof Error ? error.message : "", variant: "destructive" });
    } finally {
      setSending(false);
    }
  };

  const toggleRecording = async () => {
    if (recording) { recorder.current?.stop(); return; }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast({ title: t("assistant.noVoice"), description: t("assistant.noVoiceText"), variant: "destructive" });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
        if (blob.size < 1500) return; // tap without speech
        setTranscribing(true);
        try {
          const ext = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm";
          const form = new FormData();
          form.append("audio", blob, `voice.${ext}`);
          const res = await apiUpload<{ text: string }>(config.routes.transcribe, form);
          if (res.text?.trim()) await send(res.text.trim());
          else toast({ title: t("assistant.heardNothing"), description: t("assistant.heardNothingText") });
        } catch (error) {
          toast({ title: t("assistant.voiceFailed"), description: error instanceof Error ? error.message : "", variant: "destructive" });
        } finally {
          setTranscribing(false);
        }
      };
      recorder.current = rec;
      rec.start();
      setRecording(true);
      // Safety stop after 2 minutes.
      setTimeout(() => rec.state === "recording" && rec.stop(), 120_000);
    } catch {
      toast({ title: t("assistant.noMic"), description: t("assistant.noMicText"), variant: "destructive" });
    }
  };

  const addFiles = async (files: FileList | null) => {
    if (!files) return;
    const list = Array.from(files).filter((f) => f.type.startsWith("image/")).slice(0, 4 - attachments.length);
    try {
      const converted = await Promise.all(list.map(toAttachment));
      setAttachments((a) => [...a, ...converted].slice(0, 4));
    } catch {
      toast({ title: t("assistant.photoFailed"), variant: "destructive" });
    }
  };

  // Through the mutation hook, so clearing the conversation is in the activity log like every change.
  const clearChat = useFinanceMutation("chat.clear");
  const clear = async () => {
    await clearChat.mutateAsync({});
    setMessages([]);
    history.refetch();
  };

  return (
    <div className="flex h-[100dvh] flex-col">
      <PageHeader title={t("assistant.title")} subtitle={t("assistant.subtitle")}
        right={messages.length ? (
          <ConfirmAction trigger={<Button variant="ghost" size="sm"><Trash2 /> <span className="hidden sm:inline">{t("assistant.clear")}</span></Button>}
            title={t("assistant.clearTitle")} description={t("assistant.clearText")}
            confirmLabel={t("assistant.clear")} onConfirm={clear} />
        ) : undefined} />

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex-1 overflow-y-auto modern-scrollbar" aria-live="polite">
          <div className="mx-auto w-full max-w-3xl space-y-4 px-4 py-6 sm:px-6">
            <AiNeededNotice feature="assistant" />
            {history.isLoading ? <LoadingRows rows={4} /> : history.error ? <ErrorState error={history.error} onRetry={() => history.refetch()} /> : messages.length === 0 ? ready && (
              <div className="py-6">
                <div className="flex items-center gap-3">
                  <span className="flex h-10 w-10 items-center justify-center rounded-md bg-secondary text-foreground"><Sparkles className="h-5 w-5" aria-hidden /></span>
                  <div>
                    <p className="font-semibold">{t("assistant.intro")}</p>
                    <p className="text-sm text-muted-foreground">{config.features.voiceInput ? t("assistant.introText") : t("assistant.introTextNoVoice")}</p>
                  </div>
                </div>
                <ul className="mt-5 grid gap-2 sm:grid-cols-2">
                  {SUGGESTIONS.map((s) => (
                    <li key={s}>
                      <button type="button" onClick={() => send(t(s))} className="w-full rounded-md border border-border bg-card px-3 py-2.5 text-left text-sm hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        {t(s)}
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="mt-5 text-xs text-muted-foreground">{t("assistant.disclaimer")}</p>
              </div>
            ) : (
              messages.map((m) => <Bubble key={m.id} message={m} />)
            )}
            {sending && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                <Loader2 className="h-4 w-4 animate-spin" /> {t("assistant.thinking")}
              </div>
            )}
            <div ref={bottom} />
          </div>
        </div>

        {ready ? (
          <form className="border-t border-border bg-background/95 pb-safe backdrop-blur" onSubmit={(e) => { e.preventDefault(); send(); }}>
            <div className="mx-auto w-full max-w-3xl px-4 py-3 sm:px-6">
              <PendingActions />
              {attachments.length > 0 && (
                <ul className="mb-2 flex gap-2" aria-label={t("assistant.attached")}>
                  {attachments.map((a, i) => (
                    <li key={i} className="relative">
                      <img src={a.preview} alt={a.name} className="h-16 w-16 rounded-md border border-border object-cover" />
                      <button type="button" aria-label={t("assistant.removeFile", { name: a.name })} onClick={() => setAttachments((list) => list.filter((_, j) => j !== i))}
                        className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full border border-border bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex items-end gap-2">
                <input ref={fileInput} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
                <Button type="button" variant="ghost" size="icon" aria-label={t("assistant.attach")} disabled={attachments.length >= 4 || sending} onClick={() => fileInput.current?.click()}>
                  <ImagePlus className="h-5 w-5" />
                </Button>
                <Textarea
                  aria-label={t("assistant.message")}
                  placeholder={recording ? t("assistant.listening") : transcribing ? t("assistant.transcribing") : t("assistant.ask")}
                  value={text}
                  maxLength={4000}
                  rows={1}
                  disabled={recording || transcribing}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
                  className="max-h-40 min-h-10 flex-1 resize-none"
                />
                {config.features.voiceInput && (
                  <Button type="button" variant={recording ? "destructive" : "ghost"} size="icon" disabled={transcribing || sending}
                    aria-label={recording ? t("assistant.stopRecording") : t("assistant.record")} aria-pressed={recording} onClick={toggleRecording}>
                    {transcribing ? <Loader2 className="h-5 w-5 animate-spin" /> : recording ? <Square className="h-4 w-4" /> : <Mic className="h-5 w-5" />}
                  </Button>
                )}
                <Button type="submit" size="icon" aria-label={t("assistant.send")} disabled={sending || recording || (!text.trim() && !attachments.length)}>
                  {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                </Button>
              </div>
            </div>
          </form>
        ) : <div className="mx-auto w-full max-w-3xl px-4 sm:px-6"><PendingActions /></div>}
      </div>
    </div>
  );
};

/** A change the assistant proposed (assistant.actions): nothing happens until the user confirms it. */
interface AssistantAction {
  id: number;
  method: "transactions.add" | "recurring.mark_done" | "alerts.upsert" | "facts.add";
  params: Record<string, unknown>;
  recurring_name: string | null;
  asset_symbol: string | null;
  category_name: string | null;
  /** Of the amount or the price in params. */
  currency?: string | null;
}

function describeAction(a: AssistantAction): string {
  const p = a.params;
  const currency = a.currency ?? "EUR";
  switch (a.method) {
    case "transactions.add": {
      const text = t("assistant.action.addTransaction", { amount: formatMoney(p.amount, currency, { sign: true }), description: String(p.description ?? "") });
      return a.category_name ? `${text} (${displayName(a.category_name)})` : text;
    }
    case "recurring.mark_done":
      return p.amount != null
        ? t("assistant.action.markDonePaid", { name: a.recurring_name ?? "?", amount: formatMoney(p.amount, currency) })
        : t("assistant.action.markDone", { name: a.recurring_name ?? "?" });
    case "alerts.upsert":
      return p.kind === "price_change_pct"
        ? t("assistant.action.alertMove", { symbol: a.asset_symbol ?? "?", threshold: String(p.threshold ?? "") })
        : t(p.kind === "price_below" ? "assistant.action.alertBelow" : "assistant.action.alertAbove", { symbol: a.asset_symbol ?? "?", threshold: formatPrice(p.threshold, currency) });
    case "facts.add":
      return t("assistant.action.fact", { fact: maskAmounts(String(p.fact ?? "")) });
  }
}

/**
 * What the assistant wants to change, waiting for the user (security audit lead 11): its tools only propose,
 * and the change is made here, by the user's own click.
 */
function PendingActions() {
  const q = useFinance<{ items: AssistantAction[] }>("assistant.actions");
  const confirm = useFinanceMutation("assistant.confirm");
  const dismiss = useFinanceMutation("assistant.dismiss");
  const { toast } = useToast();
  const items = q.data?.items ?? [];
  if (!items.length) return null;
  const fail = (e: Error) => toast({ title: t("settings.failed"), description: e.message, variant: "destructive" });
  return (
    <section aria-labelledby="pending-title" className="mb-3 rounded-md border border-border bg-secondary/60 p-3">
      <h2 id="pending-title" className="text-sm font-semibold">{t("assistant.pendingTitle")}</h2>
      <p className="text-xs text-muted-foreground">{t("assistant.pendingText")}</p>
      <ul className="mt-2 space-y-2">
        {items.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-card px-3 py-2">
            <span className="w-full min-w-0 break-words text-sm sm:w-auto sm:flex-1">{describeAction(a)}</span>
            <span className="flex gap-2">
              <Button size="sm" variant="outline" disabled={confirm.isPending || dismiss.isPending}
                onClick={() => confirm.mutate({ id: a.id }, { onSuccess: () => toast({ title: t("assistant.confirmed") }), onError: fail })}>
                <Check /> {t("assistant.confirm")}
              </Button>
              <Button size="sm" variant="ghost" disabled={confirm.isPending || dismiss.isPending}
                onClick={() => dismiss.mutate({ id: a.id }, { onError: fail })}>
                {t("assistant.dismiss")}
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Bubble({ message: m }: { message: ChatMessage }) {
  const mine = m.role === "user";
  return (
    <div className={cn("flex", mine ? "justify-end" : "justify-start")}>
      <div className={cn("max-w-[88%] rounded-md border px-3.5 py-2.5", mine ? "border-border bg-secondary" : "border-border bg-card")}>
        {m.attachments && m.attachments.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {m.attachments.map((a, i) => a.preview
              ? <img key={i} src={a.preview} alt={a.name} className="h-24 w-24 rounded border border-border object-cover" />
              : <span key={i} className="rounded border border-border px-2 py-1 text-xs text-muted-foreground">{a.name}</span>)}
          </div>
        )}
        {mine ? <p className="whitespace-pre-wrap text-sm">{maskAmounts(m.content)}</p> : <Markdown text={m.content} />}
        <p className="mt-1 text-[11px] text-muted-foreground">{formatRelative(m.created_at)}</p>
      </div>
    </div>
  );
}

export default Assistant;
