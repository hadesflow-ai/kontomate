import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Routes, Route } from "react-router";
import { Suspense } from "react";
import { PageBoundary } from "@/components/PageBoundary";
import { lazyPage } from "@/lib/lazy-page";
import { createQueryClient } from "@/lib/query-client";
import { toast, toastCount } from "@/hooks/use-toast";
import { AuthProvider } from "@/contexts/AuthContext";
import { ScrollToTop } from "@/components/ScrollToTop";
import { AppShell } from "@/components/AppShell";
import { LockGate } from "@/components/AppLock";
import { AiLimitPromptHost } from "@/components/AiLimitPrompt";
import NotFound from "./pages/NotFound";
import { Loader2 } from "lucide-react";
import { usePrivacy } from "@/lib/privacy";
import { t } from "@/i18n";
import { useLanguage } from "@/i18n/provider";

// Pages load on demand: the charts and dialogs stay out of the first download.
const Dashboard = lazyPage(() => import("./pages/Dashboard"));
const Feedback = lazyPage(() => import("./pages/Feedback"));
const Support = lazyPage(() => import("./pages/Support"));
const Releases = lazyPage(() => import("./pages/Releases"));
const Assistant = lazyPage(() => import("./pages/Assistant"));
const Accounts = lazyPage(() => import("./pages/Accounts"));
const Budget = lazyPage(() => import("./pages/Budget"));
const Plan = lazyPage(() => import("./pages/Plan"));
const Subscriptions = lazyPage(() => import("./pages/Subscriptions"));
const Car = lazyPage(() => import("./pages/Car"));
const Property = lazyPage(() => import("./pages/Property"));
const Portfolio = lazyPage(() => import("./pages/Portfolio"));
const Recurring = lazyPage(() => import("./pages/Recurring"));
const Markets = lazyPage(() => import("./pages/Markets"));
const Goals = lazyPage(() => import("./pages/Goals"));
const Alerts = lazyPage(() => import("./pages/Alerts"));
const Reports = lazyPage(() => import("./pages/Reports"));
const Import = lazyPage(() => import("./pages/Import"));
const Connections = lazyPage(() => import("./pages/Connections"));
const Settings = lazyPage(() => import("./pages/Settings"));

const PageLoader = () => (
  <div className="grid min-h-[60vh] place-items-center">
    <Loader2 className="h-6 w-6 animate-spin text-primary" aria-label={t("common.loading")} />
  </div>
);

const queryClient = createQueryClient({
  show: (error) => { toast({ title: t("common.notSaved"), description: error.message, variant: "destructive" }); },
  latest: toastCount,
});

// No login and no roles: the app runs for the one person at this computer (src/contexts/AuthContext.tsx).
const App = () => {
  // Subscribing here re-renders the whole tree when amounts are hidden or shown,
  // so every formatEur() call picks up the new setting (see src/lib/privacy.tsx).
  usePrivacy();
  useLanguage(); // same for the UI language (src/i18n)
  return (
  <QueryClientProvider client={queryClient}>
    <AuthProvider>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <AiLimitPromptHost />
        <LockGate>
        <BrowserRouter>
          <AppShell>
            <PageBoundary>
            <Suspense fallback={<PageLoader />}>
            <Routes>
              {/* Old login links land on the dashboard. */}
              <Route path="/auth/*" element={<Navigate to="/" replace />} />
              <Route path="/" element={<Dashboard />} />
              <Route path="/assistant" element={<Assistant />} />
              <Route path="/accounts" element={<Accounts />} />
              <Route path="/budget" element={<Budget />} />
              <Route path="/plan" element={<Plan />} />
              <Route path="/subscriptions" element={<Subscriptions />} />
              <Route path="/car" element={<Car />} />
              <Route path="/property" element={<Property />} />
              <Route path="/portfolio" element={<Portfolio />} />
              <Route path="/recurring" element={<Recurring />} />
              <Route path="/markets" element={<Markets />} />
              <Route path="/goals" element={<Goals />} />
              <Route path="/alerts" element={<Alerts />} />
              <Route path="/reports" element={<Reports />} />
              <Route path="/connections" element={<Connections />} />
              <Route path="/import" element={<Import />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="/support" element={<Support />} />
              <Route path="/feedback" element={<Feedback />} />
              <Route path="/releases" element={<Releases />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
            </Suspense>
            </PageBoundary>
          </AppShell>
          <ScrollToTop />
        </BrowserRouter>
        </LockGate>
      </TooltipProvider>
    </AuthProvider>
  </QueryClientProvider>
  );
};

export default App;
