/**
 * API client for the KontoMate routes.
 *
 *   finance("dashboard.overview")           → api.finance() in the local database
 *   useFinance("budget.month", { month })   → React Query, cached per user + method + params
 *                                             (AuthContext clears the cache when the user changes)
 *   useFinanceMutation("goals.upsert")      → refreshes every finance query on success
 *
 * Errors carry a translated message in ApiError.message (server error codes → "error.<code>", src/lib/errors.ts).
 */
import { useMutation, useQuery, useQueryClient, type UseQueryOptions } from "@tanstack/react-query";
import { config } from "@/lib/config";
import { useAuth } from "@/contexts/AuthContext";
import { t } from "@/i18n";
import { translateApiError } from "@/lib/errors";

export class ApiError extends Error {
  /** The server's error code as sent ("quota_reached:assistant"), when there was one. */
  constructor(message: string, public status: number, public code?: string) {
    super(message);
  }
}

/** Fired when the server answers 423: the app lock (src/components/AppLock.tsx) shows the lock screen. */
export const LOCKED_EVENT = "kontomate:locked";

const unwrap = (data: unknown) => (Array.isArray(data) && data.length === 1 ? data[0] : data);

async function parse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // not JSON (e.g. an empty answer)
  }
  data = unwrap(data);
  if (!res.ok) {
    const message = (data as { error?: string } | null)?.error;
    if (res.status === 401) throw new ApiError(t("api.sessionExpired"), 401);
    if (res.status === 423) window.dispatchEvent(new Event(LOCKED_EVENT));
    if (res.status === 413) throw new ApiError(t("api.tooLarge"), 413);
    throw new ApiError(translateApiError(message) || t("api.unavailable"), res.status, message ?? undefined);
  }
  return data as T;
}

export async function apiPost<T = unknown>(url: string, body: unknown, timeoutMs = config.api.timeout): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return await parse<T>(res);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ApiError(t("api.timeout"), 408);
    }
    if (error instanceof ApiError) throw error;
    throw new ApiError(t("api.offline"), 0);
  } finally {
    clearTimeout(timer);
  }
}

export async function apiGet<T = unknown>(url: string): Promise<T> {
  try {
    return await parse<T>(await fetch(url));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(t("api.offline"), 0);
  }
}

export async function apiUpload<T = unknown>(url: string, form: FormData, timeoutMs = 120_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await parse<T>(await fetch(url, { method: "POST", body: form, signal: controller.signal }));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(t("api.uploadFailed"), 0);
  } finally {
    clearTimeout(timer);
  }
}

export function finance<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return apiPost<T>(config.routes.finance, { method, params });
}

/** Answers worth what the prices are worth: a page that stays open follows the price job (every 15 minutes, server/jobs.ts). */
const FOLLOWS_PRICES = new Set(["dashboard.overview", "portfolio.holdings", "accounts.list", "goals.list", "recurring.list", "plan.summary", "markets.watchlist"]);
export const refreshEvery = (method: string): number | false => (FOLLOWS_PRICES.has(method) ? 5 * 60_000 : false);

export function useFinance<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  options: Omit<UseQueryOptions<T, ApiError>, "queryKey" | "queryFn"> = {},
) {
  // Keyed by user too: a cached answer can only ever be served to the user it was fetched for.
  const { user } = useAuth();
  return useQuery<T, ApiError>({
    queryKey: ["finance", user?.id ?? null, method, params],
    queryFn: () => finance<T>(method, params),
    staleTime: 30_000,
    refetchInterval: refreshEvery(method),
    retry: (count, error) => error.status >= 500 && count < 2,
    ...options,
  });
}

/** Mutation through /api/finance; every finance query refreshes afterwards. */
export function useFinanceMutation<T = unknown, P extends Record<string, unknown> = Record<string, unknown>>(method: string) {
  const qc = useQueryClient();
  return useMutation<T, ApiError, P>({
    mutationFn: (params: P) => finance<T>(method, params),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["finance"] });
    },
  });
}

/** Refresh everything after a non-finance call changed data (sync, import, bank connect). */
export function useRefreshFinance() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ["finance"] });
}
