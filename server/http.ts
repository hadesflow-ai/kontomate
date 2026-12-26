/**
 * The local web server: serves the built app (dist/) and its /api/* on 127.0.0.1 only.
 *
 * Nobody else may use it, not even other web pages open on this computer:
 * - it listens on the loopback address only, never on the network;
 * - /api/* needs this start's token, which the app window gets once through /__open?t=<token> and then keeps
 *   in an HttpOnly, SameSite=Strict cookie (a web page elsewhere can't read or send it);
 * - the Host header must be this server (stops DNS-rebinding pages), and a write's Origin, when sent, too.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { runRoute, type Body, type Handler } from "./routes";

const COOKIE = "kontomate_local";
const MAX_BODY = 15 * 1024 * 1024; // statement files and photos arrive as base64 JSON
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm", ".data": "application/octet-stream", ".webp": "image/webp", ".jpg": "image/jpeg",
};

export interface ServerOptions {
  routes: Record<string, Handler>;
  /** The built app (vite build → dist/). */
  staticDir: string;
  token: string;
  /** 0 = any free port. */
  port?: number;
  /** Development only: the Vite dev server that proxies to this one (npm run dev). */
  devOrigin?: string;
  log?: (msg: string) => void;
}

export interface LocalServer {
  url: string;
  /** Opens the app with the token (once per window); the server then sets the cookie and redirects to /. */
  openUrl: string;
  port: number;
  close(): Promise<void>;
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function cookie(req: http.IncomingMessage, name: string): string {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}

function readBody(req: http.IncomingMessage): Promise<Body> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("too_large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        const v = text ? JSON.parse(text) : {};
        resolve(v && typeof v === "object" && !Array.isArray(v) ? v : {});
      } catch { reject(Object.assign(new Error("invalid_json"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

/** The policy in the page's meta tag, as a header: only there it can say that nobody may put the page in a frame. */
const policyOf = (html: string) => `${/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] ?? "object-src 'none';"} frame-ancestors 'none';`;

export function startServer({ routes, staticDir, token, port = 0, devOrigin, log = console.log }: ServerOptions): Promise<LocalServer> {
  const root = path.resolve(staticDir);
  let origin = "";

  const send = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
    res.end(JSON.stringify(body));
  };

  const serveStatic = (urlPath: string, res: http.ServerResponse) => {
    let file: string;
    try { file = path.join(root, decodeURIComponent(urlPath)); } catch { res.writeHead(400).end(); return; }
    // Inside root only: an encoded "..%2F" must not reach a sibling folder whose name starts the same (dist-electron).
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(404).end(); return; }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // SPA: unknown paths without a file extension get the app (React Router).
      if (/\.[a-z0-9]+$/i.test(urlPath)) { res.writeHead(404).end(); return; }
      file = path.join(root, "index.html");
    }
    const ext = path.extname(file).toLowerCase();
    const html = ext === ".html" ? fs.readFileSync(file, "utf8") : null;
    res.writeHead(200, {
      "Content-Type": TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": urlPath.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      ...(html === null ? {} : { "Content-Security-Policy": policyOf(html) }),
    });
    if (html === null) fs.createReadStream(file).pipe(res); else res.end(html);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", origin || "http://127.0.0.1");
      // Only requests addressed to this server (DNS rebinding).
      const host = String(req.headers.host ?? "");
      if (host !== new URL(origin).host && host !== `localhost:${new URL(origin).port}`) { res.writeHead(421).end(); return; }

      if (url.pathname === "/__open") {
        if (!safeEqual(url.searchParams.get("t") ?? "", token)) { res.writeHead(403).end("Forbidden"); return; }
        res.writeHead(302, {
          "Set-Cookie": `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`,
          Location: "/", "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        if (!safeEqual(cookie(req, COOKIE), token)) return send(res, 401, { error: "unauthorized" });
        const reqOrigin = req.headers.origin;
        if (reqOrigin && reqOrigin !== origin && reqOrigin !== origin.replace("127.0.0.1", "localhost") && reqOrigin !== devOrigin) return send(res, 403, { error: "forbidden" });
        const handler = routes[`${req.method} ${url.pathname}`];
        if (!handler) return send(res, 404, { error: "not_found" });
        const body = req.method === "POST" ? await readBody(req) : {};
        const [status, data] = await runRoute(handler, body, (m) => log(m));
        return send(res, status, data);
      }

      if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405).end(); return; }
      serveStatic(url.pathname, res);
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      if (!res.headersSent) send(res, status, { error: (e as Error).message || "internal_error" });
      if (status === 500) log(`server error: ${(e as Error)?.stack ?? e}`);
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const p = (server.address() as AddressInfo).port;
      origin = `http://127.0.0.1:${p}`;
      log(`KontoMate is running on ${origin}`);
      resolve({
        url: origin,
        openUrl: `${origin}/__open?t=${encodeURIComponent(token)}`,
        port: p,
        // An answer that is still waiting (for a bank, a file dialog) doesn't keep the app from closing.
        close: () => new Promise((r) => {
          server.close(() => r());
          setTimeout(() => server.closeAllConnections(), 1_000).unref();
        }),
      });
    });
  });
}
