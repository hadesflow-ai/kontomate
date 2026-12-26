import { useQuery } from "@tanstack/react-query";
import { apiPost } from "@/lib/api";
import { config } from "@/lib/config";

/** What an AI app needs to reach KontoMate, and what it can use (server/mcp). */
export interface McpInfo {
  available: boolean;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  writes: boolean;
  tools: { name: string; title: string; write: boolean }[];
}

export const MCP_KEY = ["mcp-info"];

export function useMcpInfo() {
  return useQuery({ queryKey: MCP_KEY, queryFn: () => apiPost<McpInfo>(config.routes.mcp, { action: "info" }) });
}
