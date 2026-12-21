import { useQuery } from "@tanstack/react-query";
import { apiPost } from "@/lib/api";
import { config } from "@/lib/config";

/** The user's own AI service (server/ai/config.ts): the page only ever sees the last 4 characters of the key. */
export interface AiStatus {
  configured: boolean;
  provider: "openrouter" | "custom";
  base_url: string;
  model: string;
  key_hint: string | null;
  secure_storage: boolean;
}

export const AI_KEY = ["ai-status"];
export const aiCall = (body: Record<string, unknown>) => apiPost<AiStatus>(config.routes.ai, body, 60_000);

export function useAiStatus() {
  return useQuery({ queryKey: AI_KEY, queryFn: () => aiCall({ action: "status" }), staleTime: 60_000 });
}
