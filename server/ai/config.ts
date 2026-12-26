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

/** Encrypts the user's keys at rest; `secure` false = there is no key store, so they are stored as plain text. */
export interface KeyCodec {
  secure: boolean;
  encrypt(plain: string): Promise<string>;
  /** outdated: the key store has a better key by now, so the text should be encrypted again. */
  decrypt(stored: string): Promise<{ plain: string; outdated?: boolean }>;
}

export const PLAIN_CODEC: KeyCodec = { secure: false, encrypt: async (s) => s, decrypt: async (s) => ({ plain: s }) };

/**
 * Did a key store make this text? Such a one starts with "v10", "v11" or "v12", written in base64. The marks 0.1.2 left
 * in the files can't be trusted: it set them anew with every change, also for keys saved the other way before.
 */
export const isEncrypted = (stored: string): boolean => /^djE[wxy]/.test(stored);

/** A stored key; null when it was encrypted with a key store that isn't there (now, or on this computer). */
export async function openKey(codec: KeyCodec, stored: string, secure: boolean): Promise<string | null> {
  if (!secure) return stored;
  if (!codec.secure) return null;
  try { return (await codec.decrypt(stored)).plain; } catch { return null; }
}

/**
 * A stored key encrypted as it should be now: one saved as plain text because there was no key store then, or with an
 * outdated key. Null when it is fine as it is. The file has the only copy, so the new one is read back first.
 */
export async function betterKept(codec: KeyCodec, stored: string, secure: boolean): Promise<string | null> {
  if (!codec.secure || !stored) return null;
  let plain = stored;
  if (secure) {
    const old = await codec.decrypt(stored).catch(() => null);
    if (!old?.outdated) return null;
    plain = old.plain;
  }
  const next = await codec.encrypt(plain);
  if ((await codec.decrypt(next)).plain !== plain) throw new Error("the key store gives back something else");
  return next;
}

export interface AiConfig { provider: Provider; base_url: string; model: string; key: string }

export interface AiStatus {
  configured: boolean;
  provider: Provider;
  base_url: string;
  model: string;
  key_hint: string | null;
  /** How the saved key is really stored; without one, how it would be. */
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
  status(): Promise<AiStatus>;
  /** The full config for a call; null without a key (or a custom URL, which may need none). */
  get(): Promise<AiConfig | null>;
  set(input: { provider?: unknown; base_url?: unknown; model?: unknown; key?: unknown }): Promise<AiStatus>;
  remove(): Promise<AiStatus>;
  /** At the start: encrypts a key saved as plain text, if there is a key store now. */
  protect(): Promise<void>;
}

export function createAiSettings(file: string, codec: KeyCodec = PLAIN_CODEC): AiSettings {
  let stored: Stored | null = null;
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as Stored;
    if (v && (v.provider === "openrouter" || v.provider === "custom")) stored = { ...v, secure: v.secure || isEncrypted(v.key ?? "") };
  } catch { /* not set up */ }

  const key = async (): Promise<string> => (stored?.key ? await openKey(codec, stored.key, stored.secure) : null) ?? "";
  const save = (next: Stored | null) => {
    if (next) writeFileSafe(file, JSON.stringify(next, null, 2));
    else fs.rmSync(file, { force: true });
    stored = next;
  };
  const get = async (): Promise<AiConfig | null> => {
    const s = stored, k = await key();
    return s && (k || s.provider === "custom") ? { provider: s.provider, base_url: s.base_url, model: s.model, key: k } : null;
  };
  const status = async (): Promise<AiStatus> => {
    const k = await key();
    const provider = stored?.provider ?? "openrouter";
    return {
      configured: !!stored && (!!k || provider === "custom"),
      provider,
      base_url: stored?.base_url ?? OPENROUTER_URL,
      model: stored?.model ?? DEFAULT_MODEL,
      key_hint: k ? `…${k.slice(-4)}` : null,
      secure_storage: stored?.key ? stored.secure : codec.secure,
    };
  };

  return {
    status,
    get,
    async set(input) {
      const provider: Provider = input.provider === "custom" ? "custom" : "openrouter";
      const baseUrl = provider === "openrouter" ? OPENROUTER_URL : String(input.base_url ?? "").trim().replace(/\/+$/, "");
      if (!URL_RE.test(baseUrl) || baseUrl.length > 300) throw new AiConfigError("ai_invalid_url");
      if (insecureAiUrl(baseUrl)) throw new AiConfigError("ai_insecure_url");
      const model = String(input.model ?? "").trim() || DEFAULT_MODEL;
      if (model.length > 120 || /\s/.test(model)) throw new AiConfigError("ai_invalid_model");
      // An empty key keeps the saved one (the page never sees it); "-" is not special.
      const k = typeof input.key === "string" ? input.key.trim() : "";
      if (k.length > 500 || /\s/.test(k)) throw new AiConfigError("ai_invalid_key");
      const kept = !k && stored?.provider === provider ? stored : null;
      if (!k && provider === "openrouter" && !(kept && (await key()))) throw new AiConfigError("ai_key_missing");
      const now = k ? { key: await codec.encrypt(k), secure: codec.secure } : { key: kept?.key ?? "", secure: kept?.secure ?? codec.secure };
      save({ provider, base_url: baseUrl, model, ...now });
      return status();
    },
    async remove() {
      save(null);
      return status();
    },
    async protect() {
      const was = stored;
      const next = was && (await betterKept(codec, was.key, was.secure));
      if (next && stored === was) save({ ...was, key: next, secure: true }); // not when the user has just saved another one
    },
  };
}
