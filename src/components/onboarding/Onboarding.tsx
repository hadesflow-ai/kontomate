import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import {
  Bitcoin, BookOpen, Building2, Car, Check, CheckCircle2, ChevronLeft, ChevronRight, Circle, Coins, FlaskConical, KeyRound, Landmark, Link2, Loader2, Lock, PieChart, PiggyBank, Plug,
  ShieldCheck, Sparkles, Trash2, Upload, X, type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmAction, Field, Panel } from "@/components/finance/ui";
import { LanguageSelect } from "@/components/LanguageSelect";
import { HowItWorks } from "@/components/HowItWorks";
import { ActionRow } from "@/components/ActionRow";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useToast } from "@/hooks/use-toast";
import { useAiStatus } from "@/lib/ai-status";
import { useFinanceMutation, useRefreshFinance } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { TRACKS, useSaveOnboarding, type OnboardingState, type OnboardingStatus, type Track } from "@/lib/onboarding";
import { cn } from "@/lib/utils";
import { t, type MessageKey } from "@/i18n";
import { amountError, invalidProps, parseNum } from "@/lib/validate";

/** The guide's steps, in order; the stepper shows these labels. */
const STEPS: MessageKey[] = ["onboarding.stepWelcome", "onboarding.stepTracks", "onboarding.stepSource", "onboarding.stepGoal"];
const TOTAL = STEPS.length;
/** Set when the guide is opened by hand, so it takes the focus once it appears (the button that opened it goes away). */
let focusGuideOnMount = false;
const TRACK_ICON: Record<Track, LucideIcon> = {
  bank: Landmark, investments: PieChart, crypto: Bitcoin, gold_cash: Coins, car: Car, property: Building2, budget: PiggyBank,
};

function useDemoLoad(onDone?: () => void) {
  const { toast } = useToast();
  const m = useFinanceMutation("demo.load");
  const run = () => m.mutate({}, {
    onSuccess: () => {
      toast({ title: t("onboarding.demoLoaded"), description: t("onboarding.demoLoadedText") });
      onDone?.();
    },
    onError: (e) => toast({ title: e.message, variant: "destructive" }),
  });
  return { run, pending: m.isPending };
}

/**
 * The welcome guide: 4 steps, one question each. The stepper on top jumps to any step at any time; every step has
 * the same footer (Back, Skip where it makes sense, Next). Its place is saved on the server so it resumes where it
 * was left (also on another device). It shows on an empty account, or when opened again by hand (`reopened`).
 * Closing it keeps the "Start here" panel / the Getting started checklist, both of which can open it again.
 */
export function WelcomeGuide({ status }: { status: OnboardingStatus }) {
  const navigate = useNavigate();
  const { toast } = useToast();
  const refresh = useRefreshFinance();
  const saveOnboarding = useSaveOnboarding();
  const { user } = useAuth();
  const ai = useAiStatus();
  const aiMissing = !!ai.data && !ai.data.configured;
  const [state, setState] = useState<OnboardingState>(() => ({ step: 0, tracks: [], ...status.state }));
  const step = Math.min(Math.max(state.step ?? 0, 0), TOTAL - 1);
  const tracks = state.tracks ?? [];
  // Steps seen in this visit, ticked in the stepper; resuming at step n counts the ones before it as seen.
  const [visited, setVisited] = useState<number[]>(() => Array.from({ length: step + 1 }, (_, i) => i));
  const sectionRef = useRef<HTMLElement>(null);
  const firstRender = useRef(true);

  // Keyboard and screen-reader users land on the new step's heading; also when the guide was just opened by hand.
  useEffect(() => {
    const focusHeading = () => sectionRef.current?.querySelector<HTMLElement>("#onb-title")?.focus();
    if (firstRender.current) {
      firstRender.current = false;
      if (focusGuideOnMount) {
        focusGuideOnMount = false;
        focusHeading();
      }
      return;
    }
    focusHeading();
  }, [step]);


  const update = (next: OnboardingState) => {
    setState(next);
    void saveOnboarding(next);
  };
  const go = (s: number) => {
    setVisited((v) => (v.includes(s) ? v : [...v, s]));
    update({ ...state, step: s });
  };
  const finish = async (toastDone = true) => {
    const next = { ...state, step, done: true, reopened: false };
    setState(next);
    await saveOnboarding(next);
    if (toastDone) toast({ title: t("onboarding.done"), description: t("onboarding.doneText") });
    refresh();
  };
  const demo = useDemoLoad(() => void finish(false));

  // Leaving for another page keeps the place: back on the dashboard, the guide opens at the next step (selected in
  // the stepper), because the saved step also goes into the cached status the dashboard mounts the guide from.
  const leaveTo = (to: string) => {
    void saveOnboarding({ ...state, step: Math.min(step + 1, TOTAL - 1) });
    navigate(to);
  };

  return (
    <section ref={sectionRef} className="scroll-mt-4 rounded-lg border border-border bg-card" aria-labelledby="onb-title">
      <div className="flex items-start gap-2 px-4 pt-4 sm:gap-3 sm:px-5">
        <nav className="min-w-0 flex-1" aria-label={t("onboarding.stepsNav")}>
          {/* Four equal cells, each the same shape (number, label, line to the next), so no step moves when another
              becomes current: the current step changes only colours, never widths (04.12.2026; the earlier pill grew
              the current step and pushed the others along). Phones show numbers only (each step's heading says what
              it is); from lg every label shows, cut short inside its cell, full text in the tooltip. */}
          <ol className="grid grid-cols-4 gap-2">
            {STEPS.map((key, i) => {
              const current = i === step;
              const seen = !current && visited.includes(i);
              return (
                <li key={key} className="flex min-w-0 items-center gap-2">
                  <button type="button" onClick={() => go(i)} aria-current={current ? "step" : undefined} title={t(key)}
                    className={cn("tap-target group flex min-w-0 items-center gap-2 rounded-full text-sm font-medium transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
                      current ? "text-foreground" : "text-muted-foreground hover:text-foreground")}>
                    <span aria-hidden="true" className={cn("stat-number flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs transition-colors",
                      current ? "border-primary bg-primary text-primary-foreground"
                        : seen ? "border-success bg-success/10 text-success" : "border-border bg-card group-hover:border-foreground/30")}>
                      {seen ? <Check className="h-4 w-4" /> : i + 1}
                    </span>
                    <span className="sr-only">{t("onboarding.stepOf", { step: i + 1, total: TOTAL })}: </span>
                    <span className="sr-only lg:not-sr-only lg:truncate">{t(key)}</span>
                    {seen && <span className="sr-only"> ({t("onboarding.stepSeen")})</span>}
                  </button>
                  {i < TOTAL - 1 && (
                    <span aria-hidden="true" className={cn("h-px min-w-3 flex-1 transition-colors", i < step ? "bg-primary" : "bg-border")} />
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
        <button type="button" onClick={() => void finish(false)} aria-label={t("onboarding.close")} title={t("onboarding.close")}
          className="tap-target -mr-1 mt-1 rounded-md p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="p-4 sm:p-5">
        {step === 0 && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
              <div className="min-w-0 space-y-3">
                <h2 id="onb-title" tabIndex={-1} className="text-2xl font-bold leading-tight focus:outline-none">{t("onboarding.welcomeTitle")}</h2>
                <p className="max-w-prose text-muted-foreground">{t("onboarding.welcomeText")}</p>
                <p className="flex items-start gap-2 text-sm">
                  <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-success" />
                  <span>{t("onboarding.readOnly")}</span>
                </p>
                <div className="flex flex-wrap gap-2 pt-2">
                  <Button size="lg" onClick={() => go(1)}>{t("onboarding.start")}</Button>
                  {status.demo.can_load && (
                    <Button size="lg" variant="outline" onClick={demo.run} disabled={demo.pending}>
                      {demo.pending ? <Loader2 className="animate-spin" /> : <FlaskConical />} {t("onboarding.tryDemo")}
                    </Button>
                  )}
                </div>
                {status.demo.can_load && <p className="text-sm text-muted-foreground">{t("onboarding.tryDemoText")}</p>}
              </div>
              <div className="space-y-3 rounded-md bg-secondary p-4">
                <p className="text-sm font-medium">{t("onboarding.languageTheme")}</p>
                <div className="flex items-center gap-2">
                  <LanguageSelect />
                  <ThemeToggle className="bg-card" />
                </div>
                <p className="text-sm text-muted-foreground">{t("onboarding.currency")}</p>
              </div>
            </div>
            <HowItWorks bare />
            <StepFooter>
              <NextButton onClick={() => go(1)} />
            </StepFooter>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            <div>
              <h2 id="onb-title" tabIndex={-1} className="text-xl font-bold focus:outline-none">{t("onboarding.tracksTitle")}</h2>
              <p className="text-sm text-muted-foreground">{t("onboarding.tracksText")}</p>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
              {TRACKS.map((k) => {
                const Icon = TRACK_ICON[k];
                const on = tracks.includes(k);
                return (
                  <button key={k} type="button" aria-pressed={on}
                    onClick={() => setState({ ...state, tracks: on ? tracks.filter((x) => x !== k) : [...tracks, k] })}
                    className={cn("relative flex flex-col items-center gap-2 rounded-lg border px-2 py-4 text-sm font-medium transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      on ? "border-primary bg-primary/10" : "border-border hover:bg-accent")}>
                    {on && <Check className="absolute right-2 top-2 h-4 w-4 text-primary" aria-hidden="true" />}
                    <Icon className="h-6 w-6" aria-hidden="true" />
                    {t(`onboarding.track.${k}` as MessageKey)}
                  </button>
                );
              })}
            </div>
            <StepFooter onBack={() => go(0)} onSkip={() => go(2)}>
              <NextButton onClick={() => go(2)} />
            </StepFooter>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <div>
              <h2 id="onb-title" tabIndex={-1} className="text-xl font-bold focus:outline-none">{t("onboarding.sourceTitle")}</h2>
              <p className="text-sm text-muted-foreground">{t("onboarding.sourceText")}</p>
            </div>
            <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {sourcesFor(tracks, aiMissing).map((s) => (
                <li key={s.key} className="flex items-center gap-3 rounded-lg border border-border p-3">
                  <span className="icon-tile bg-secondary"><s.icon className="h-5 w-5" aria-hidden="true" /></span>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{t(s.title)}</p>
                    <p className="text-sm text-muted-foreground">{t(s.text)}</p>
                  </div>
                  <Button size="sm" variant="outline" onClick={() => leaveTo(s.to)}>{t("onboarding.open")}</Button>
                </li>
              ))}
            </ul>
            {/* "Do it later" is this step's Next: opening a source leaves the page, so there is no separate Skip. */}
            <StepFooter onBack={() => go(1)}>
              <NextButton onClick={() => go(3)} label={t("onboarding.later")} />
            </StepFooter>
          </div>
        )}

        {step === 3 && <GoalStep onBack={() => go(2)} onFinish={() => void finish()} onBudget={() => { void finish(false); navigate("/budget"); }} />}
      </div>
    </section>
  );
}

/** The same footer on every step: Back on the left (not on the first step), then Skip where it fits, then the main action. */
function StepFooter({ onBack, onSkip, children }: { onBack?: () => void; onSkip?: () => void; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
      {onBack && (
        <Button type="button" variant="ghost" onClick={onBack}>
          <ChevronLeft aria-hidden="true" /> {t("onboarding.back")}
        </Button>
      )}
      <div className="ml-auto flex flex-wrap justify-end gap-2">
        {onSkip && <Button type="button" variant="ghost" onClick={onSkip}>{t("onboarding.skip")}</Button>}
        {children}
      </div>
    </div>
  );
}

function NextButton({ onClick, label }: { onClick: () => void; label?: string }) {
  return (
    <Button type="button" onClick={onClick}>
      {label ?? t("onboarding.next")} <ChevronRight aria-hidden="true" />
    </Button>
  );
}

interface Source { key: string; icon: LucideIcon; title: MessageKey; text: MessageKey; to: string }

/** The likeliest first account first: what the user ticked, a bank before platforms; everything when nothing is ticked. */
function sourcesFor(tracks: Track[], aiMissing: boolean): Source[] {
  const bank: Source = { key: "bank", icon: Upload, title: "onboarding.source.import", text: aiMissing ? "onboarding.source.importTextNoAi" : "onboarding.source.importText", to: "/import?kind=transactions" };
  const all: [Track[], Source][] = [
    [["bank", "budget"], bank],
    [["bank"], { key: "connect-bank", icon: Landmark, title: "onboarding.source.connectBank", text: "onboarding.source.connectBankText", to: "/connections" }],
    [["investments", "crypto"], { key: "connect-platform", icon: Link2, title: "onboarding.source.connectPlatform", text: "onboarding.source.connectPlatformText", to: "/connections" }],
    [["investments", "crypto"], { key: "platform", icon: Plug, title: "onboarding.source.platform", text: "onboarding.source.platformText", to: "/import?kind=holdings" }],
    [["gold_cash"], { key: "manual", icon: Coins, title: "onboarding.source.manual", text: "onboarding.source.manualText", to: "/portfolio" }],
    [["property"], { key: "property", icon: Building2, title: "onboarding.source.property", text: "onboarding.source.propertyText", to: "/property" }],
    [["car"], { key: "car", icon: Car, title: "onboarding.source.car", text: "onboarding.source.carText", to: "/car" }],
  ];
  const picked = all.filter(([ts]) => ts.some((x) => tracks.includes(x))).map(([, s]) => s);
  return picked.length ? picked : all.map(([, s]) => s);
}

function GoalStep({ onBack, onFinish, onBudget }: { onBack: () => void; onFinish: () => void; onBudget: () => void }) {
  const { toast } = useToast();
  const [goal, setGoal] = useState({ name: t("onboarding.goalName"), amount: "5000" });
  const save = useFinanceMutation("goals.upsert");
  const amount = parseNum(goal.amount);
  const amountErr = amountError(goal.amount, { positive: true });
  const valid = goal.name.trim().length > 0 && Number.isFinite(amount) && amount > 0 && !amountErr;
  const submit = () => save.mutate({ name: goal.name.trim(), target_amount: amount, metric: "cash" }, {
    onSuccess: onFinish,
    onError: (e) => toast({ title: e.message, variant: "destructive" }),
  });
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) submit(); }}>
      <div>
        <h2 id="onb-title" tabIndex={-1} className="text-xl font-bold focus:outline-none">{t("onboarding.goalTitle")}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{t("onboarding.goalText")}</p>
      </div>
      <div className="grid max-w-xl grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Field id="onb-goal-name" label={t("plan.name")}>
          <Input id="onb-goal-name" maxLength={100} value={goal.name} onChange={(e) => setGoal({ ...goal, name: e.target.value })} />
        </Field>
        <Field id="onb-goal-amount" label={t("goals.target")} error={amountErr}>
          <Input id="onb-goal-amount" inputMode="decimal" className="stat-number" value={goal.amount} {...invalidProps("onb-goal-amount", amountErr)}
            onChange={(e) => setGoal({ ...goal, amount: e.target.value })} />
        </Field>
      </div>
      <button type="button" onClick={onBudget} className="tap-target text-sm text-primary underline-offset-4 hover:underline">
        {t("onboarding.orBudget")}
      </button>
      <OptionalExtras />
      {/* Last step: Finish ends the guide without a goal; the main button saves the goal and finishes. */}
      <StepFooter onBack={onBack}>
        <Button type="button" variant="ghost" onClick={onFinish}>{t("onboarding.finish")}</Button>
        <Button type="submit" disabled={!valid || save.isPending}>
          {save.isPending ? <Loader2 className="animate-spin" /> : <Check aria-hidden="true" />} {t("onboarding.goalSave")}
        </Button>
      </StepFooter>
    </form>
  );
}

/** The last step's "Optional, any time": an AI key, the app lock, AI apps over MCP. Each opens its Settings panel. */
function OptionalExtras() {
  const items: { icon: LucideIcon; title: MessageKey; text: MessageKey; to: string }[] = [
    { icon: Sparkles, title: "onboarding.extra.ai", text: "onboarding.extra.aiText", to: "/settings#ai" },
    { icon: Lock, title: "onboarding.extra.lock", text: "onboarding.extra.lockText", to: "/settings#lock" },
    { icon: KeyRound, title: "onboarding.extra.mcp", text: "onboarding.extra.mcpText", to: "/settings#mcp" },
  ];
  return (
    <div className="border-t border-border pt-4">
      <p className="text-sm font-medium">{t("onboarding.extrasTitle")}</p>
      <ul className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-3">
        {items.map(({ icon: Icon, title, text, to }) => (
          <li key={to}>
            <Link to={to} className="flex h-full gap-3 rounded-lg border border-border p-3 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Icon className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0">
                <span className="block font-medium">{t(title)}</span>
                <span className="block text-muted-foreground">{t(text)}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Buttons for the "Start here" panel once the guide was closed: try the demo, or open the guide again. */
export function StartHereExtras({ status }: { status: OnboardingStatus }) {
  const openGuide = useOpenGuide(status);
  const demo = useDemoLoad();
  return (
    <div className="flex flex-wrap justify-center gap-2">
      {status.demo.can_load && (
        <Button variant="outline" onClick={demo.run} disabled={demo.pending}>
          {demo.pending ? <Loader2 className="animate-spin" /> : <FlaskConical />} {t("onboarding.tryDemo")}
        </Button>
      )}
      <Button variant="ghost" onClick={openGuide}>{t("onboarding.openGuide")}</Button>
    </div>
  );
}

/**
 * Opens the welcome guide again from its first step. `reopened` lets it show on an account that already has data
 * (the dashboard otherwise shows it only while the account is empty); finishing or closing clears it.
 */
function useOpenGuide(status: OnboardingStatus) {
  const saveOnboarding = useSaveOnboarding();
  const { user } = useAuth();
  return () => {
    focusGuideOnMount = true;
    void saveOnboarding({ ...status.state, step: 0, done: false, reopened: true });
  };
}

const CHECKS: { key: keyof OnboardingStatus["checklist"]; to: string }[] = [
  { key: "source", to: "/import?kind=transactions" },
  { key: "investment", to: "/portfolio" },
  { key: "goal_or_budget", to: "/goals" },
  { key: "assistant", to: "/assistant" },
];

/** Getting started: four first steps, ticked from the user's own data; hidden for good when done or dismissed. */
export function GettingStarted({ status }: { status: OnboardingStatus }) {
  const saveOnboarding = useSaveOnboarding();
  const openGuide = useOpenGuide(status);
  const done = CHECKS.filter((c) => status.checklist[c.key]).length;
  if (done === CHECKS.length) return null;
  return (
    <Panel title={t("onboarding.checklistTitle")} description={t("onboarding.checklistProgress", { done, total: CHECKS.length })}
      action={
        <div className="flex flex-wrap items-center justify-end gap-1">
          <Button variant="ghost" size="sm" onClick={openGuide}>
            <BookOpen aria-hidden="true" /> {t("onboarding.openGuideShort")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void saveOnboarding({ ...status.state, checklist_hidden: true })}>
            {t("onboarding.hideChecklist")}
          </Button>
        </div>
      }>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {CHECKS.map((c) => {
          const ok = status.checklist[c.key];
          const label = t(`onboarding.check.${c.key}` as MessageKey);
          return (
            <li key={c.key}>
              {ok ? (
                <span className="flex items-center gap-2 rounded-md border border-border px-3 py-2.5 text-sm text-muted-foreground line-through">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-success" aria-hidden="true" /> {label}
                </span>
              ) : (
                <Link to={c.to} className="flex items-center gap-2 rounded-md border border-border px-3 py-2.5 text-sm font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <Circle className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" /> {label}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function RemoveDemoButton({ variant = "outline" }: { variant?: "outline" | "default" }) {
  const { toast } = useToast();
  const clear = useFinanceMutation("demo.clear");
  return (
    <ConfirmAction
      trigger={<Button size="sm" variant={variant} disabled={clear.isPending}>{clear.isPending ? <Loader2 className="animate-spin" /> : <Trash2 />} {t("onboarding.demoRemove")}</Button>}
      title={t("onboarding.demoRemoveConfirm")} description={t("onboarding.demoRemoveConfirmText")} confirmLabel={t("onboarding.demoRemove")}
      pending={clear.isPending}
      onConfirm={() => clear.mutate({}, {
        onSuccess: () => toast({ title: t("onboarding.demoRemoved") }),
        onError: (e) => toast({ title: e.message, variant: "destructive" }),
      })} />
  );
}

/** Shown on the dashboard while the demo is loaded, so nobody mistakes it for their own money. */
export function DemoBanner() {
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/60 bg-primary/10 px-4 py-3">
      <p className="flex items-center gap-2 text-sm font-medium">
        <FlaskConical className="h-5 w-5 shrink-0" aria-hidden="true" /> {t("onboarding.demoBanner")}
      </p>
      <RemoveDemoButton variant="default" />
    </div>
  );
}

/** Settings → Your data: try or remove the demo. Nothing shows once the account has data of its own. */
export function DemoDataSettings({ status }: { status: OnboardingStatus }) {
  const demo = useDemoLoad();
  if (!status.demo.loaded && !status.demo.can_load) return null;
  return (
    <ActionRow title={t("onboarding.settingsTitle")} text={status.demo.loaded ? t("onboarding.settingsLoaded") : t("onboarding.settingsCanLoad")}>
      {status.demo.loaded ? <RemoveDemoButton /> : (
        <Button variant="outline" onClick={demo.run} disabled={demo.pending}>
          {demo.pending ? <Loader2 className="animate-spin" /> : <FlaskConical />} {t("onboarding.tryDemo")}
        </Button>
      )}
    </ActionRow>
  );
}

/** Settings → Your data: the welcome guide can always be opened again, even with the checklist hidden or done. */
export function GuideSettings({ status }: { status: OnboardingStatus }) {
  const openGuide = useOpenGuide(status);
  const navigate = useNavigate();
  return (
    <ActionRow title={t("onboarding.guideSettingsTitle")} text={t("onboarding.guideSettingsText")}>
      <Button variant="outline" onClick={() => { openGuide(); navigate("/"); }}>
        <BookOpen aria-hidden="true" /> {t("onboarding.openGuideShort")}
      </Button>
    </ActionRow>
  );
}
