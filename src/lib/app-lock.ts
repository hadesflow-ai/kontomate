import { useQuery } from "@tanstack/react-query";
import { apiPost } from "@/lib/api";
import { config } from "@/lib/config";

/** The optional app lock's state (server/lock.ts), shared by the lock screen, its Settings panel and Delete all data. */
export interface LockStatus {
  enabled: boolean;
  locked: boolean;
  idle_minutes: number;
  wait_seconds: number;
  /** The data folder, shown on the lock screen: deleting lock.json there is the way back in after a forgotten password. */
  folder?: string;
}

export const LOCK_KEY = ["app-lock"];

export const lockCall = (body: Record<string, unknown>) => apiPost<LockStatus>(config.routes.lock, body);

export function useLockStatus() {
  return useQuery({ queryKey: LOCK_KEY, queryFn: () => lockCall({ action: "status" }), staleTime: 30_000 });
}
