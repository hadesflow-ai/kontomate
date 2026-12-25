/**
 * A small client for OpenAI-compatible chat completions: OpenRouter by default, or any server that speaks the same
 * API (LM Studio, Ollama's /v1, a company gateway). Only what KontoMate needs: messages with images, tool calls,
 * and JSON answers checked against a schema (with one repair attempt).
 *
 * Errors become the app's codes: ai_key_invalid, ai_no_credit, ai_rate_limited, ai_model_unknown, ai_unreachable,
 * ai_failed.
 */
import type { AiConfig } from "./config";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "high" | "low" | "auto" } };

export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }

export interface ChatOptions {
  messages: Message[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export class AiError extends Error {
  constructor(public code: string, detail?: string) { super(detail ? `${code}: ${detail}` : code); }
}

export interface Ai {
  chat(o: ChatOptions): Promise<{ content: string; toolCalls: ToolCall[] }>;
  /** A JSON answer: the schema is described in the prompt, the answer parsed, and fixed once if it doesn't parse. */
  json<T>(o: ChatOptions & { schema: unknown }): Promise<T>;
}

type FetchLike = typeof fetch;

export function createAi(cfg: AiConfig, f: FetchLike = fetch): Ai {
  const url = `${cfg.base_url}/chat/completions`;

  async function chat({ messages, tools, temperature = 0, maxTokens, timeoutMs = 120_000 }: ChatOptions) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.key) headers.Authorization = `Bearer ${cfg.key}`;
    if (cfg.provider === "openrouter") {
      // OpenRouter's app attribution: names the app, never the user.
      headers["HTTP-Referer"] = "https://kontomate.com";
      headers["X-Title"] = "KontoMate";
    }
    const body: Record<string, unknown> = { model: cfg.model, messages, temperature };
    if (maxTokens) body.max_tokens = maxTokens;
    if (tools?.length) body.tools = tools.map((t) => ({ type: "function", function: t }));

    let res: Response;
    try {
      res = await f(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new AiError("ai_unreachable", (e as Error).message);
    }
    const text = await res.text();
    let data: {
      error?: { message?: string; code?: unknown };
      choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
    } = {};
    try { data = JSON.parse(text); } catch { /* an HTML error page */ }
    if (!res.ok || data.error) {
      const detail = data.error?.message ?? text.slice(0, 200);
      const status = res.ok ? Number(data.error?.code) || 500 : res.status;
      if (status === 401 || status === 403) throw new AiError("ai_key_invalid", detail);
      if (status === 402) throw new AiError("ai_no_credit", detail);
      if (status === 429) throw new AiError("ai_rate_limited", detail);
      if (status === 404 || (status === 400 && /model/i.test(detail))) throw new AiError("ai_model_unknown", detail);
      throw new AiError("ai_failed", `${status} ${detail}`);
    }
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new AiError("ai_failed", "no answer");
    return { content: msg.content ?? "", toolCalls: msg.tool_calls ?? [] };
  }

  async function json<T>(o: ChatOptions & { schema: unknown }): Promise<T> {
    const rule = `Answer with one JSON object only, no other text and no code fence, matching this JSON schema:\n${JSON.stringify(o.schema)}`;
    const messages: Message[] = o.messages.map((m, i) => (i === 0 && m.role === "system" ? { ...m, content: `${m.content}\n\n${rule}` } : m));
    if (messages[0]?.role !== "system") messages.unshift({ role: "system", content: rule });
    const first = await chat({ ...o, messages });
    const parsed = parseJson(first.content);
    if (parsed !== undefined) return parsed as T;
    const fix = await chat({
      ...o,
      messages: [...messages, { role: "assistant", content: first.content },
        { role: "user", content: "That was not valid JSON for the schema. Send the same answer again as one valid JSON object, nothing else." }],
    });
    const fixed = parseJson(fix.content);
    if (fixed === undefined) throw new AiError("ai_bad_answer");
    return fixed as T;
  }

  return { chat, json };
}

/** The JSON object in a model's answer: plain, in a ```json fence, or the outermost {…}. */
export function parseJson(text: string): unknown {
  const tries = [text.trim()];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) tries.push(fence[1].trim());
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === "object") return v;
    } catch { /* next */ }
  }
  return undefined;
}
