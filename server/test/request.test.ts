/**
 * The shared request helper against a small server on this computer: time and size limits, redirects, one more try
 * for a read that broke. And what the connectors and the AI client make of it.
 * Run: npm run test:server
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AiError, createAi } from "../ai/client";
import { call } from "../connections/call";
import type { ApiError } from "../connections/errors";
import { request, RequestError, type RequestOptions } from "../request";
import { check, done } from "./harness";

const seen: { path: string; host: string; method: string; auth: string }[] = [];
const count = (path: string) => seen.filter((s) => s.path === path).length;
let sent = 0;
const server = http.createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  seen.push({ path, host: req.headers.host ?? "", method: req.method ?? "", auth: req.headers.authorization ?? "" });
  const chunk = Buffer.alloc(64 * 1024, 120);
  const more = () => { if (sent < 200 && !res.destroyed) { sent++; res.write(chunk, () => setTimeout(more, 1)); } else res.end(); };
  switch (path) {
    case "/silent": case "/v1/silent/chat/completions": return;
    case "/half": res.write("{"); return;
    case "/big": return more();
    case "/broken-once": case "/broken-post": case "/broken-read": if (count(path) === 1) { req.socket.destroy(); return; } break;
    case "/broken": case "/v1/broken/chat/completions": req.socket.destroy(); return;
    case "/500": res.statusCode = 500; res.end('{"msg":"down"}'); return;
    case "/moved": res.writeHead(302, { Location: "/ok?after=1" }); res.end(); return;
    case "/moved-post": res.writeHead(307, { Location: "/ok" }); res.end(); return;
    case "/circle": res.writeHead(302, { Location: "/circle" }); res.end(); return;
    case "/away": case "/v1/away/chat/completions": res.writeHead(307, { Location: `http://localhost:${port}/stolen` }); res.end(); return;
    case "/letters": { const b = Buffer.from('{"t":"Плащане"}'); res.write(b.subarray(0, 8)); setTimeout(() => res.end(b.subarray(8)), 20); return; }
  }
  res.end(JSON.stringify({ ok: true }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address() as AddressInfo;
const at = (path: string) => `http://127.0.0.1:${port}${path}`;
const key = { headers: { Authorization: "Bearer secret" } };
const ask = async (path: string, init?: Parameters<typeof request>[1], o?: RequestOptions) => {
  const from = Date.now();
  try {
    const a = await request(at(path), init, o);
    return { status: a.status, data: a.json<Record<string, unknown>>(), error: "", ms: Date.now() - from };
  } catch (e) {
    return { status: 0, data: null, error: e instanceof RequestError ? e.reason : String(e), ms: Date.now() - from };
  }
};

let r = await ask("/silent", key, { timeoutMs: 300 });
check("a server that never answers: given up at the time limit, not asked again", r.error === "timeout" && r.ms < 2000 && count("/silent") === 1, r);
r = await ask("/half", key, { timeoutMs: 300 });
check("…also one that stops in the middle of its answer", r.error === "timeout" && r.ms < 2000, r);
r = await ask("/big", {}, { maxBytes: 500_000 });
check("an answer over the size limit is dropped on the way", r.error === "bad_answer" && sent < 200, { r, sent });
r = await ask("/letters");
check("letters split over two packets", r.data?.t === "Плащане", r);

r = await ask("/broken-once");
check("a read that breaks once is tried again", r.data?.ok === true && count("/broken-once") === 2, r);
r = await ask("/broken");
check("…only once", r.error === "unreachable" && count("/broken") === 2, { r, n: count("/broken") });
r = await ask("/broken-post", { method: "POST", body: "x" });
check("a POST isn't tried again: it may have arrived", r.error === "unreachable" && count("/broken-post") === 1, r);
let signed = 0;
r = await ask("/broken-read", () => ({ method: "POST", body: `nonce=${++signed}` }), { retry: true });
check("…unless it only reads; then it is signed anew", r.data?.ok === true && signed === 2, { r, signed });
r = await ask("/500");
check("a server error is an answer, not a broken connection", r.status === 500 && r.data?.msg === "down" && count("/500") === 1, r);

r = await ask("/moved", key);
check("a redirect on the same host is followed", r.data?.ok === true && seen.at(-1)?.path === "/ok", r);
r = await ask("/moved-post", { ...key, method: "POST", body: "x" });
check("…a POST stays a POST", r.data?.ok === true && seen.at(-1)?.method === "POST", { r, last: seen.at(-1) });
r = await ask("/away", key);
check("a redirect to another host isn't: the key stays here", r.status === 307 && count("/stolen") === 0, { r, seen: seen.slice(-2) });
r = await ask("/circle");
check("redirects in a circle end", r.status === 302 && count("/circle") < 6, { r, n: count("/circle") });

// --- The connectors' and the AI client's errors ----------------------------------------------------------------------
const failing = (path: string, o?: RequestOptions) => call("Kraken", at(path), {}, o).then(() => null, (e: ApiError) => e);
let e = await failing("/silent", { timeoutMs: 200 });
check("a platform that hangs: a code with its name, marked as temporary", e?.message === "service_timeout:Kraken" && e.temporary === true && e.status === 502, e);
e = await failing("/broken");
check("…one that can't be reached", e?.message === "service_unreachable:Kraken" && e.temporary === true, e);
const ai = async (path: string, timeoutMs = 5000) => {
  try {
    await createAi({ provider: "custom", base_url: at(`/v1/${path}`), model: "m", key: "secret" }).chat({ messages: [{ role: "user", content: "x" }], timeoutMs });
    return "";
  } catch (x) { return x instanceof AiError ? x.code : String(x); }
};
check("the AI service: too slow, not reachable, sent elsewhere", (await ai("silent", 200)) === "ai_timeout" && (await ai("broken")) === "ai_unreachable" && (await ai("away")) === "ai_failed" && count("/stolen") === 0, seen.slice(-3));
check("…a question is never paid for twice", count("/v1/broken/chat/completions") === 1, null);

server.closeAllConnections();
server.close();
done();
