/**
 * The user's own keys for connections, in connections.json in the data folder (mode 600), each secret encrypted
 * with the operating system's key store when there is one (the same KeyCodec as the AI key, server/ai/config.ts), and
 * marked with how it was kept (`secure`), since a key store can come or go:
 *   - platforms: read-only API keys (Binance, Trading 212, IBKR, Kraken, Coinbase, Bybit, eToro);
 *   - enable_banking: the user's own Enable Banking application (its id and private key).
 * Never in the database, so a backup, an export or a copy of the database holds no key. The page only ever sees
 * the last 4 characters.
 */
import fs from "node:fs";
import { betterKept, isEncrypted, openKey, PLAIN_CODEC, type KeyCodec } from "../ai/config";
import { writeFileSafe } from "../files";
import type { PlatformProvider } from "./sync";
import type { Env } from "./types";

type KeyEnv = keyof Env;

/** What the user pastes per platform (field names the app sends) → the Env name the connector reads. */
export const KEY_FIELDS: Record<PlatformProvider, { field: string; env: KeyEnv }[]> = {
  binance: [{ field: "api_key", env: "BINANCE_API_KEY" }, { field: "api_secret", env: "BINANCE_API_SECRET" }],
  trading212: [{ field: "api_key", env: "TRADING212_API_KEY" }, { field: "api_secret", env: "TRADING212_API_SECRET" }],
  ibkr: [{ field: "token", env: "IBKR_FLEX_TOKEN" }, { field: "query_id", env: "IBKR_FLEX_QUERY_ID" }],
  kraken: [{ field: "api_key", env: "KRAKEN_API_KEY" }, { field: "api_secret", env: "KRAKEN_API_SECRET" }],
  coinbase: [{ field: "key_name", env: "COINBASE_API_KEY_NAME" }, { field: "private_key", env: "COINBASE_API_PRIVATE_KEY" }],
  bybit: [{ field: "api_key", env: "BYBIT_API_KEY" }, { field: "api_secret", env: "BYBIT_API_SECRET" }],
  // eToro issues both as a pair per account (api-portal.etoro.com → Settings → Trading → API Key Management).
  etoro: [{ field: "public_key", env: "ETORO_API_KEY" }, { field: "user_key", env: "ETORO_USER_KEY" }],
};

const MAX_FIELD = 8000;

interface PlatformKey { fields: Record<string, string>; secure: boolean; hint: string; updated_at: string }
interface BankKey { app_id: string; private_key: string; secure: boolean; hint: string; updated_at: string }
interface Stored {
  platforms: Partial<Record<PlatformProvider, PlatformKey>>;
  enable_banking: BankKey | null;
}

export class KeyError extends Error {}

export interface KeyStatus {
  /** Every saved key is really encrypted; without any, how the next one will be kept. */
  secure_storage: boolean;
  platforms: { provider: PlatformProvider; hint: string; updated_at: string; secure: boolean }[];
  enable_banking: { app_id: string; hint: string; updated_at: string; secure: boolean } | null;
}

export type KeyStore = ReturnType<typeof createKeyStore>;

export function createKeyStore(file: string, codec: KeyCodec = PLAIN_CODEC, redirectUrl = "") {
  const platforms = (s: Stored) => Object.entries(s.platforms) as [PlatformProvider, PlatformKey][];
  const read = (): Stored => {
    const s: Stored = { platforms: {}, enable_banking: null };
    try { Object.assign(s, JSON.parse(fs.readFileSync(file, "utf8"))); } catch { /* none saved yet */ }
    // 0.1.2 had one mark for the whole file, which could be wrong for the older keys.
    for (const [, k] of platforms(s)) k.secure ??= isEncrypted(Object.values(k.fields)[0] ?? "");
    if (s.enable_banking) s.enable_banking.secure ??= isEncrypted(s.enable_banking.private_key);
    return s;
  };
  /** Reads, changes and writes in one go: a key saved in between isn't lost. */
  const update = (change: (s: Stored) => void) => {
    const s = read();
    change(s);
    writeFileSafe(file, JSON.stringify({ ...s, secure: codec.secure }, null, 2));
  };

  const clean = (v: unknown, name: string): string => {
    const t = typeof v === "string" ? v.trim() : "";
    if (!t) throw new KeyError(`missing_field:${name}`);
    if (t.length > MAX_FIELD) throw new KeyError(`field_too_long:${name}`);
    return t;
  };

  return {
    status(): KeyStatus {
      const s = read(), bank = s.enable_banking;
      const saved = [...platforms(s).map(([, k]) => k), ...(bank ? [bank] : [])];
      return {
        secure_storage: saved.length ? saved.every((k) => k.secure) : codec.secure,
        platforms: platforms(s).map(([provider, k]) => ({ provider, hint: k.hint, updated_at: k.updated_at, secure: k.secure })),
        enable_banking: bank ? { app_id: bank.app_id, hint: bank.hint, updated_at: bank.updated_at, secure: bank.secure } : null,
      };
    },

    /** The connectors' Env: every stored key, decrypted (only in memory, only for a sync). One that can't be read is missing. */
    async env(): Promise<Env> {
      const s = read();
      const env: Env = {};
      for (const [provider, k] of platforms(s)) {
        for (const f of KEY_FIELDS[provider] ?? []) {
          const v = await openKey(codec, k.fields[f.field] ?? "", k.secure);
          if (v) env[f.env] = v;
        }
      }
      if (s.enable_banking) {
        const pk = await openKey(codec, s.enable_banking.private_key, s.enable_banking.secure);
        if (pk) {
          env.ENABLE_BANKING_APP_ID = s.enable_banking.app_id;
          env.ENABLE_BANKING_PRIVATE_KEY = pk;
          env.ENABLE_BANKING_REDIRECT_URL = redirectUrl;
        }
      }
      return env;
    },

    /** The Env with one platform's pasted fields only: checking a new key before it is saved. */
    platformEnv(provider: PlatformProvider, fields: Record<string, unknown>): { env: Env; clean: Record<string, string> } {
      const spec = KEY_FIELDS[provider];
      if (!spec) throw new KeyError("invalid_provider");
      const out: Record<string, string> = {};
      const env: Env = {};
      for (const f of spec) env[f.env] = out[f.field] = clean(fields[f.field], f.field);
      return { env, clean: out };
    },

    async setPlatform(provider: PlatformProvider, fields: Record<string, string>): Promise<void> {
      const first = fields[KEY_FIELDS[provider][0].field] ?? "";
      const kept: Record<string, string> = {};
      for (const [name, v] of Object.entries(fields)) kept[name] = await codec.encrypt(v);
      update((s) => { s.platforms[provider] = { fields: kept, secure: codec.secure, hint: first.slice(-4), updated_at: new Date().toISOString() }; });
    },

    removePlatform(provider: PlatformProvider): void {
      update((s) => { delete s.platforms[provider]; });
    },

    /** The user's Enable Banking application. Checked by the caller (a list of banks) before it is saved. */
    bankEnv(appId: unknown, privateKey: unknown): Env {
      const id = clean(appId, "app_id");
      if (!/^[0-9a-f-]{20,60}$/i.test(id)) throw new KeyError("invalid_app_id");
      const pk = clean(privateKey, "private_key");
      if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pk)) throw new KeyError("invalid_private_key");
      return { ENABLE_BANKING_APP_ID: id, ENABLE_BANKING_PRIVATE_KEY: pk, ENABLE_BANKING_REDIRECT_URL: redirectUrl };
    },

    async setBank(env: Env): Promise<void> {
      const id = env.ENABLE_BANKING_APP_ID ?? "", kept = await codec.encrypt(env.ENABLE_BANKING_PRIVATE_KEY ?? "");
      update((s) => { s.enable_banking = { app_id: id, private_key: kept, secure: codec.secure, hint: id.slice(-4), updated_at: new Date().toISOString() }; });
    },

    removeBank(): void {
      update((s) => { s.enable_banking = null; });
    },

    /** Delete-all: every key goes. */
    clear(): void {
      update((s) => { s.platforms = {}; s.enable_banking = null; });
    },

    /** At the start: encrypts keys saved as plain text, if there is a key store now. */
    async protect(): Promise<void> {
      const was = read(), same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b); // the user may save another one meanwhile
      for (const [provider, k] of platforms(was)) {
        const fields = { ...k.fields };
        for (const [name, v] of Object.entries(fields)) fields[name] = (await betterKept(codec, v, k.secure)) ?? v;
        if (!same(fields, k.fields)) update((s) => { if (same(s.platforms[provider], k)) s.platforms[provider] = { ...k, fields, secure: true }; });
      }
      const bank = was.enable_banking, next = bank && (await betterKept(codec, bank.private_key, bank.secure));
      if (next) update((s) => { if (same(s.enable_banking, bank)) s.enable_banking = { ...bank, private_key: next, secure: true }; });
    },
  };
}
