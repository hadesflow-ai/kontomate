/**
 * The user's own keys for connections, in connections.json in the data folder (mode 600), each secret encrypted
 * with the operating system's key store when there is one (the same KeyCodec as the AI key, server/ai/config.ts):
 *   - platforms: read-only API keys (Binance, Trading 212, IBKR, Kraken, Coinbase, Bybit, eToro);
 *   - enable_banking: the user's own Enable Banking application (its id and private key).
 * Never in the database, so a backup, an export or a copy of the database holds no key. The page only ever sees
 * the last 4 characters.
 */
import fs from "node:fs";
import { PLAIN_CODEC, type KeyCodec } from "../ai/config";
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

interface Stored {
  platforms: Partial<Record<PlatformProvider, { fields: Record<string, string>; hint: string; updated_at: string }>>;
  enable_banking: { app_id: string; private_key: string; hint: string; updated_at: string } | null;
  secure: boolean;
}

export class KeyError extends Error {}

export interface KeyStatus {
  secure_storage: boolean;
  platforms: { provider: PlatformProvider; hint: string; updated_at: string }[];
  enable_banking: { app_id: string; hint: string; updated_at: string } | null;
}

export type KeyStore = ReturnType<typeof createKeyStore>;

export function createKeyStore(file: string, codec: KeyCodec = PLAIN_CODEC, redirectUrl = "") {
  const empty = (): Stored => ({ platforms: {}, enable_banking: null, secure: codec.secure });
  const read = (): Stored => {
    try {
      return { ...empty(), ...(JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Stored>) };
    } catch {
      return empty();
    }
  };
  const write = (s: Stored) => writeFileSafe(file, JSON.stringify({ ...s, secure: codec.secure }, null, 2));
  // A file written with the OS key store can't be read without it (and the other way round): those keys count as missing.
  const open = (s: Stored, v: string): string | null => {
    if (s.secure !== codec.secure) return null;
    try {
      return codec.decrypt(v);
    } catch {
      return null;
    }
  };

  const clean = (v: unknown, name: string): string => {
    const t = typeof v === "string" ? v.trim() : "";
    if (!t) throw new KeyError(`missing_field:${name}`);
    if (t.length > MAX_FIELD) throw new KeyError(`too_long:${name}`);
    return t;
  };

  return {
    status(): KeyStatus {
      const s = read();
      return {
        secure_storage: codec.secure,
        platforms: (Object.entries(s.platforms) as [PlatformProvider, NonNullable<Stored["platforms"][PlatformProvider]>][])
          .map(([provider, k]) => ({ provider, hint: k.hint, updated_at: k.updated_at })),
        enable_banking: s.enable_banking ? { app_id: s.enable_banking.app_id, hint: s.enable_banking.hint, updated_at: s.enable_banking.updated_at } : null,
      };
    },

    /** The connectors' Env: every stored key, decrypted (only in memory, only for a sync). */
    env(): Env {
      const s = read();
      const env: Env = {};
      for (const [provider, k] of Object.entries(s.platforms) as [PlatformProvider, NonNullable<Stored["platforms"][PlatformProvider]>][]) {
        for (const f of KEY_FIELDS[provider] ?? []) {
          const v = open(s, k.fields[f.field] ?? "");
          if (v) env[f.env] = v;
        }
      }
      if (s.enable_banking) {
        const pk = open(s, s.enable_banking.private_key);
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

    setPlatform(provider: PlatformProvider, fields: Record<string, string>): void {
      const s = read();
      const first = fields[KEY_FIELDS[provider][0].field] ?? "";
      s.platforms[provider] = {
        fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, codec.encrypt(v)])),
        hint: first.slice(-4), updated_at: new Date().toISOString(),
      };
      write(s);
    },

    removePlatform(provider: PlatformProvider): void {
      const s = read();
      delete s.platforms[provider];
      write(s);
    },

    /** The user's Enable Banking application. Checked by the caller (a list of banks) before it is saved. */
    bankEnv(appId: unknown, privateKey: unknown): Env {
      const id = clean(appId, "app_id");
      if (!/^[0-9a-f-]{20,60}$/i.test(id)) throw new KeyError("invalid_app_id");
      const pk = clean(privateKey, "private_key");
      if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pk)) throw new KeyError("invalid_private_key");
      return { ENABLE_BANKING_APP_ID: id, ENABLE_BANKING_PRIVATE_KEY: pk, ENABLE_BANKING_REDIRECT_URL: redirectUrl };
    },

    setBank(env: Env): void {
      const s = read();
      s.enable_banking = {
        app_id: env.ENABLE_BANKING_APP_ID ?? "", private_key: codec.encrypt(env.ENABLE_BANKING_PRIVATE_KEY ?? ""),
        hint: (env.ENABLE_BANKING_APP_ID ?? "").slice(-4), updated_at: new Date().toISOString(),
      };
      write(s);
    },

    removeBank(): void {
      const s = read();
      s.enable_banking = null;
      write(s);
    },

    /** Delete-all: every key goes. */
    clear(): void {
      write(empty());
    },
  };
}
