import { useQuery } from "@tanstack/react-query";
import { apiPost } from "@/lib/api";
import { config } from "@/lib/config";

/** electron/updater.ts; "unsupported" in development, npm run serve and a .deb install. */
export interface UpdateStatus {
  version?: string;
  enabled?: boolean;
  state: "idle" | "unsupported" | "checking" | "latest" | "available" | "downloading" | "ready" | "error";
  mode?: "install" | "notify";
  available?: string;
  progress?: number;
  checked_at?: string;
  error?: string;
  releases_url?: string;
}

export const UPDATE_KEY = ["update-status"];
export const updateCall = (body: Record<string, unknown>) => apiPost<UpdateStatus>(config.routes.update, body);

export function useUpdateStatus() {
  return useQuery({
    queryKey: UPDATE_KEY,
    queryFn: () => updateCall({ action: "status" }),
    // While something is happening, ask again every few seconds.
    refetchInterval: (query) => (["checking", "downloading"].includes(query.state.data?.state ?? "") ? 3000 : false),
  });
}
