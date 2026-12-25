/**
 * How KontoMate asks a bank, a platform or the AI service:
 *   - a time limit for the whole answer, so a server that hangs can't hold up the sync;
 *   - a size limit;
 *   - a redirect is followed only on the same host, so a key never travels to another one;
 *   - a read that breaks on the way (connection reset, DNS) is tried once more. With `init` as a function each try is
 *     signed anew.
 * An HTTP error is an answer like any other. Only no usable answer at all throws (RequestError).
 */
export class RequestError extends Error {
  constructor(public reason: "unreachable" | "timeout" | "bad_answer", detail?: string) { super(detail ? `${reason}: ${detail}` : reason); }
}

export interface Answer {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
  /** The body as JSON; null when it isn't. */
  json<T>(): T | null;
}

export interface RequestOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** Whether a broken connection is tried again. Default: only for a GET; true for a POST that only reads. */
  retry?: boolean;
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 25 * 1024 * 1024;
const RETRY_WAIT_MS = 500;
const MAX_REDIRECTS = 3;

export async function request(url: string, init: RequestInit | (() => RequestInit | Promise<RequestInit>) = {}, o: RequestOptions = {}): Promise<Answer> {
  for (let attempt = 1; ; attempt++) {
    const req = typeof init === "function" ? await init() : init;
    try {
      return await once(url, req, o);
    } catch (e) {
      const again = attempt === 1 && e instanceof RequestError && e.reason === "unreachable" && (o.retry ?? isGet(req));
      if (!again) throw e;
      await new Promise((r) => setTimeout(r, RETRY_WAIT_MS));
    }
  }
}

const isGet = (init: RequestInit) => (init.method ?? "GET") === "GET";

async function once(url: string, init: RequestInit, { timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, fetch: f = fetch }: RequestOptions): Promise<Answer> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    for (let hop = 0; ; hop++) {
      const res = await f(url, { ...init, signal, redirect: "manual" });
      const next = hop < MAX_REDIRECTS ? sameHost(res, url, init) : null;
      if (!next) return await body(res, maxBytes);
      await res.body?.cancel();
      url = next;
    }
  } catch (e) {
    if (e instanceof RequestError) throw e;
    if (signal.aborted) throw new RequestError("timeout");
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    throw new RequestError("unreachable", cause ?? (e as Error).message);
  }
}

/** Where a redirect leads, if that is the same host and as well encrypted; null otherwise, and the answer stays a 3xx. */
function sameHost(res: Response, from: string, init: RequestInit): string | null {
  // After 301 to 303 a POST would go on as a GET.
  if (!(isGet(init) ? [301, 302, 303, 307, 308] : [307, 308]).includes(res.status)) return null;
  try {
    const a = new URL(from), b = new URL(res.headers.get("location") ?? "", from);
    return b.host === a.host && (b.protocol === a.protocol || b.protocol === "https:") ? b.href : null;
  } catch {
    return null;
  }
}

async function body(res: Response, maxBytes: number): Promise<Answer> {
  const decoder = new TextDecoder();
  let text = "", size = 0;
  const reader = res.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > maxBytes) {
      await reader?.cancel();
      throw new RequestError("bad_answer", "too big");
    }
    text += decoder.decode(part.value, { stream: true });
  }
  text += decoder.decode();
  return {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    text,
    json: <T>() => { try { return JSON.parse(text) as T; } catch { return null; } },
  };
}
