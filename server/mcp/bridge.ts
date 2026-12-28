/**
 * The MCP bridge: what an AI app (Claude Desktop, Claude Code, Codex, Cursor…) starts as `KontoMate --mcp`. It speaks
 * MCP over stdio and forwards each tool call to the running KontoMate on this computer (POST /api/mcp with the
 * install's local token), so the database is only ever opened by the app itself (PGlite allows one process).
 *
 * The bridge holds no data and no keys. It finds the app through <appDir>/server.json (port) and <appDir>/token. If
 * KontoMate isn't running, it starts it and waits for it; if the app is locked, the tool answers so.
 * Nothing goes to stdout but MCP messages: notes go to stderr.
 */
import fs from "node:fs";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { inUse } from "../in-use";

export interface BridgeOptions {
  /** The app folder; asked for at each call, since the user may move the data while the AI app stays open. */
  appDir: string | (() => string);
  version: string;
  /** Starts KontoMate when it isn't running (the desktop app opens its window). */
  launch?: () => void;
  /** How long to wait for a started app, ms. */
  startTimeout?: number;
}

export class BridgeError extends Error {}

const MESSAGES: Record<string, string> = {
  not_running: "KontoMate isn't running, and it could not be started. Open KontoMate on this computer and try again.",
  app_locked: "KontoMate is locked. Unlock it in the app window, then try again.",
  mcp_writes_off: "Changes from AI apps are off. The owner can allow them in KontoMate: Settings → Connect to AI apps → Allow changes.",
  unauthorized: "KontoMate refused the request: this bridge belongs to a different KontoMate install or data folder.",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createBridgeClient({ appDir, launch, startTimeout = 60_000 }: BridgeOptions) {
  let launched = false;
  const folder = () => (typeof appDir === "string" ? appDir : appDir());

  const target = (): { url: string; token: string } | null => {
    try {
      const { port } = JSON.parse(fs.readFileSync(path.join(folder(), "server.json"), "utf8")) as { port: number };
      const token = fs.readFileSync(path.join(folder(), "token"), "utf8").trim();
      return Number.isInteger(port) && token ? { url: `http://127.0.0.1:${port}/api/mcp`, token } : null;
    } catch {
      return null;
    }
  };

  const post = async (t: { url: string; token: string }, body: unknown) => {
    const res = await fetch(t.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${encodeURIComponent(t.token)}` },
      body: JSON.stringify(body),
    });
    launched = false; // it runs; when it is closed or crashes later, it may be started again
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new BridgeError(String(data.error ?? `http_${res.status}`));
    return data;
  };

  /** Calls the app; starts it first if nothing answers, but not again and again when it can't start. */
  return async function call(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const t = target();
    if (t) {
      try {
        return await post(t, body);
      } catch (e) {
        if (e instanceof BridgeError) {
          // Every start of the app has its own token: it may have started again since the file was read.
          const now = target();
          if (e.message !== "unauthorized" || !now || now.token === t.token) throw e;
          return post(now, body);
        }
        // Connection refused: server.json is stale (the app crashed or is closing).
      }
    }
    // One that is starting right now only needs a moment; a second one would be turned away.
    if (!inUse(folder())) {
      if (!launch || launched) throw new BridgeError("not_running");
      launched = true;
      try { fs.rmSync(path.join(folder(), "server.json"), { force: true }); } catch { /* fine */ }
      launch();
    }
    const until = Date.now() + startTimeout;
    while (Date.now() < until) {
      await sleep(500);
      const next = target();
      if (!next) continue;
      try {
        return await post(next, body);
      } catch (e) {
        if (e instanceof BridgeError) throw e;
      }
    }
    throw new BridgeError("not_running");
  };
}

export const bridgeMessage = (code: string) => MESSAGES[code] ?? `KontoMate answered: ${code}`;

export async function runBridge(opts: BridgeOptions): Promise<void> {
  const call = createBridgeClient(opts);
  const server = new Server({ name: "kontomate", version: opts.version }, {
    capabilities: { tools: {} },
    instructions: "KontoMate is the owner's personal finance app on this computer: bank accounts, transactions, budget, "
      + "investments, crypto, gold, goals. Use its tools to answer questions about the owner's money with real numbers. "
      + "It states facts and never gives investment advice. Tools that change data exist only if the owner allowed them.",
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const { tools } = (await call({ action: "tools" })) as { tools: { name: string; title: string; description: string; inputSchema: Record<string, unknown>; write: boolean }[] };
      return {
        tools: tools.map((t) => ({
          name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema as { type: "object" },
          annotations: { title: t.title, readOnlyHint: !t.write, destructiveHint: false, openWorldHint: false },
        })),
      };
    } catch (e) {
      // No list without the app: the client shows no tools rather than failing to connect.
      process.stderr.write(`KontoMate MCP: ${e instanceof Error ? e.message : e}\n`);
      return { tools: [] };
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      const data = await call({ action: "call", name: req.params.name, arguments: req.params.arguments ?? {} });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    } catch (e) {
      const code = e instanceof Error ? e.message : String(e);
      return { isError: true, content: [{ type: "text" as const, text: bridgeMessage(code) }] };
    }
  });

  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.on("end", resolve);
    process.stdin.on("close", resolve);
  });
  await server.close();
}
