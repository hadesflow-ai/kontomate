/**
 * A small client for OpenAI-compatible chat completions: OpenRouter by default, or any server that speaks the same
 * API (LM Studio, Ollama's /v1, a company gateway). Only what KontoMate needs: messages with images, tool calls,
 * and JSON answers checked against a schema (with one repair attempt).
 *
 * Errors become the app's codes: ai_key_invalid, ai_no_credit, ai_rate_limited, ai_model_unknown, ai_unreachable,
 * ai_timeout, ai_failed, ai_bad_answer (no JSON) and ai_answer_cut (the model stopped at its length limit).
 */
import type { AiConfig } from "./config";
import { request, RequestError, type Answer } from "../request";
import { shortNote } from "./redact";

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
  /** `answer`: with ai_answer_cut, the part that came. */
  constructor(public code: string, detail?: string, public answer?: string) { super(detail ? `${code}: ${shortNote(detail)}` : code); }
}

export interface Ai {
  /** `cut`: the model stopped at its length limit, so the answer has no end. */
  chat(o: ChatOptions): Promise<{ content: string; toolCalls: ToolCall[]; cut?: boolean }>;
  /** A JSON answer: the schema is described in the prompt, the answer parsed, and fixed once if it doesn't parse. */
  json<T>(o: ChatOptions & { schema: unknown }): Promise<T>;
}

type FetchLike = typeof fetch;
const TIMEOUT_MS = 120_000;

export function createAi(cfg: AiConfig, f: FetchLike = fetch): Ai {
  const url = `${cfg.base_url}/chat/completions`;

  async function chat({ messages, tools, temperature = 0, maxTokens, timeoutMs = TIMEOUT_MS }: ChatOptions) {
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

    let res: Answer;
    try {
      res = await request(url, { method: "POST", headers, body: JSON.stringify(body) }, { timeoutMs, fetch: f });
    } catch (e) {
      const reason = e instanceof RequestError ? e.reason : "unreachable";
      throw new AiError(({ unreachable: "ai_unreachable", timeout: "ai_timeout", bad_answer: "ai_failed" } as const)[reason], (e as Error).message);
    }
    const data = res.json<{
      error?: { message?: string; code?: unknown };
      choices?: { finish_reason?: string | null; message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
    }>() ?? {}; // an HTML error page
    if (!res.ok || data.error) {
      const said = String(data.error?.message ?? res.text);
      const detail = cfg.key ? said.split(cfg.key).join("[key]") : said;
      const status = res.ok ? Number(data.error?.code) || 500 : res.status;
      if (status === 401 || status === 403) throw new AiError("ai_key_invalid", detail);
      if (status === 402) throw new AiError("ai_no_credit", detail);
      if (status === 429) throw new AiError("ai_rate_limited", detail);
      if (status === 404 || (status === 400 && /model/i.test(detail))) throw new AiError("ai_model_unknown", detail);
      throw new AiError("ai_failed", `${status} ${detail}`);
    }
    const choice = data.choices?.[0];
    if (!choice?.message) throw new AiError("ai_failed", "no answer");
    return { content: choice.message.content ?? "", toolCalls: choice.message.tool_calls ?? [], cut: choice.finish_reason === "length" };
  }

  async function json<T>(o: ChatOptions & { schema: unknown }): Promise<T> {
    const rule = `Answer with one JSON object only, no other text and no code fence, matching this JSON schema:\n${JSON.stringify(o.schema)}`;
    const messages: Message[] = o.messages.map((m, i) => (i === 0 && m.role === "system" ? { ...m, content: `${m.content}\n\n${rule}` } : m));
    if (messages[0]?.role !== "system") messages.unshift({ role: "system", content: rule });
    const until = Date.now() + (o.timeoutMs ?? TIMEOUT_MS); // for both questions
    const ask = async (more: Message[]) => {
      const answer = await chat({ ...o, messages: [...messages, ...more], timeoutMs: Math.max(until - Date.now(), 1000) });
      const parsed = asObject(parseJson(answer.content), o.schema);
      // Asking a model to repeat an answer that was too long only gets a shorter one, with rows missing.
      if (parsed === undefined && (answer.cut || looksCut(answer.content))) throw new AiError("ai_answer_cut", undefined, answer.content);
      return { content: answer.content, parsed };
    };
    const first = await ask([]);
    if (first.parsed !== undefined) return first.parsed as T;
    const fixed = await ask([{ role: "assistant", content: first.content },
      { role: "user", content: "That was not valid JSON for the schema. Send the same answer again as one valid JSON object, nothing else." }]);
    if (fixed.parsed === undefined) throw new AiError("ai_bad_answer");
    return fixed.parsed as T;
  }

  return { chat, json };
}

/** JSON that begins but doesn't end: some servers don't say that they stopped at the limit. */
const looksCut = (text: string) => /^\s*(?:```(?:json)?\s*)?[[{]/i.test(text) && !/[\]}]\s*(?:```\s*)?$/.test(text);

/** The answer as the schema's object: a bare list, or a list under another name, goes where the schema has its one list. */
function asObject(value: unknown, schema: unknown): unknown {
  const { required = [], properties = {} } = schema as { required?: string[]; properties?: Record<string, { type?: unknown }> };
  const list = required.length === 1 && properties[required[0]]?.type === "array" ? required[0] : null;
  if (Array.isArray(value)) return list ? { [list]: value } : undefined;
  if (!list || !value || Array.isArray((value as Record<string, unknown>)[list])) return value;
  const lists = Object.values(value).filter(Array.isArray);
  return lists.length === 1 ? { ...(value as Record<string, unknown>), [list]: lists[0] } : undefined;
}

/** The JSON in a model's answer: plain, in a ```json fence, or the outermost {…} or […]. */
export function parseJson(text: string): unknown {
  const tries = [text.trim()];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) tries.push(fence[1].trim());
  for (const [open, close] of text.indexOf("[") >= 0 && text.indexOf("[") < text.indexOf("{") ? ["[]", "{}"] : ["{}", "[]"]) {
    const a = text.indexOf(open), b = text.lastIndexOf(close);
    if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  }
  for (const t of tries) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === "object") return v;
    } catch { /* next */ }
  }
  return undefined;
}
