/**
 * The user's own AI connection (Settings → AI): provider, model and API key, kept in <appDir>/ai.json.
 *
 * The key is encrypted with the operating system's key store when the desktop app runs (Electron safeStorage:
 * DPAPI on Windows, Keychain on macOS, libsecret on Linux), so a copy of the data folder alone doesn't reveal it.
 * `npm run serve` has no key store: there the key is kept as it is, in a file only this user can read, and the
 * Settings page says so. The key never goes back to the browser: only its last 4 characters.
 */
import fs from "node:fs";
import { writeFileSafe } from "../files";

export type Provider = "openrouter" | "custom";

export const OPENROUTER_URL = "https://openrouter.ai/api/v1";
/** The model every AI feature used in the hosted app (owner decision 26.11.2026). */
export const DEFAULT_MODEL = "anthropic/claude-haiku-5.5";

/** Encrypts the key at rest; `secure` false = stored as plain text. */
export interface KeyCodec {
  secure: boolean;
  encrypt(plain: string): string;
  decrypt(stored: string): string;
}

export const PLAIN_CODEC: KeyCodec = { secure: false, encrypt: (s) => s, decrypt: (s) => s };

export interface AiConfig { provider: Provider; base_url: string; model: string; key: string }

export interface AiStatus {
  configured: boolean;
  provider: Provider;
  base_url: string;
  model: string;
  key_hint: string | null;
  secure_storage: boolean;
}

interface Stored { provider: Provider; base_url: string; model: string; key: string; secure: boolean }

export class AiConfigError extends Error {}

const URL_RE = /^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/;

/**
 * Plain http is fine for a model on this computer or the home network (Ollama, LM Studio), but to any other host it
 * would send the key and the user's financial data unencrypted: such an address must use https.
 */
export function insecureAiUrl(baseUrl: string): boolean {
  let u: URL;
  try { u = new URL(baseUrl); } catch { return true; }
  if (u.protocol === "https:") return false;
  if (u.protocol !== "http:") return true;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || /\.(localhost|local|lan|internal|home\.arpa)$/.test(host)) return false;
  if (!host.includes(".") && !host.includes(":")) return false; // a machine name on the home network
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return !(a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127)); // 100.64/10: Tailscale and other private overlays
  }
  if (host.includes(":")) return !(host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host));
  return true;
}

export interface AiSettings {
  status(): AiStatus;
  /** The full config for a call; null without a key (or a custom URL, which may need none). */
  get(): AiConfig | null;
  set(input: { provider?: unknown; base_url?: unknown; model?: unknown; key?: unknown }): AiStatus;
  remove(): AiStatus;
}

export function createAiSettings(file: string, codec: KeyCodec = PLAIN_CODEC): AiSettings {
  let stored: Stored | null = null;
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as Stored;
    if (v && (v.provider === "openrouter" || v.provider === "custom")) stored = v;
  } catch { /* not set up */ }

  const key = (): string => {
    if (!stored?.key) return "";
    try { return stored.secure ? codec.decrypt(stored.key) : stored.key; } catch { return ""; }
  };
  const save = () => {
    if (stored) writeFileSafe(file, JSON.stringify(stored, null, 2));
    else fs.rmSync(file, { force: true });
  };
  const status = (): AiStatus => {
    const k = key();
    const provider = stored?.provider ?? "openrouter";
    return {
      configured: !!stored && (!!k || provider === "custom"),
      provider,
      base_url: stored?.base_url ?? OPENROUTER_URL,
      model: stored?.model ?? DEFAULT_MODEL,
      key_hint: k ? `…${k.slice(-4)}` : null,
      secure_storage: codec.secure,
    };
  };

  return {
    status,
    get() {
      const s = status();
      return s.configured ? { provider: s.provider, base_url: s.base_url, model: s.model, key: key() } : null;
    },
    set(input) {
      const provider: Provider = input.provider === "custom" ? "custom" : "openrouter";
      const baseUrl = provider === "openrouter" ? OPENROUTER_URL : String(input.base_url ?? "").trim().replace(/\/+$/, "");
      if (!URL_RE.test(baseUrl) || baseUrl.length > 300) throw new AiConfigError("ai_invalid_url");
      if (insecureAiUrl(baseUrl)) throw new AiConfigError("ai_insecure_url");
      const model = String(input.model ?? "").trim() || DEFAULT_MODEL;
      if (model.length > 120 || /\s/.test(model)) throw new AiConfigError("ai_invalid_model");
      // An empty key keeps the saved one (the page never sees it); "-" is not special.
      let k = typeof input.key === "string" ? input.key.trim() : "";
      if (k.length > 500 || /\s/.test(k)) throw new AiConfigError("ai_invalid_key");
      if (!k && stored?.provider === provider) k = key();
      if (!k && provider === "openrouter") throw new AiConfigError("ai_key_missing");
      stored = { provider, base_url: baseUrl, model, key: k ? (codec.secure ? codec.encrypt(k) : k) : "", secure: codec.secure };
      save();
      return status();
    },
    remove() {
      stored = null;
      save();
      return status();
    },
  };
}
