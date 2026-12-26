/**
 * Connections in the local app: platforms with the user's own read-only keys, and banks through the user's own
 * Enable Banking application. Keys live in keys.ts (connections.json, encrypted); the database stores what is read.
 *
 * Connecting a bank: the app opens the bank's consent page in the user's browser. Enable Banking only redirects to an
 * https address registered in advance, and nothing on this computer should depend on a website, so the registered
 * address is REDIRECT_URL on the user's own machine, where nothing answers https: the browser shows "can't be
 * reached", and the user copies that address (it carries `code` and `state`) into KontoMate. It is accepted only
 * with the `state` this app just made, only once, within 30 minutes. The code alone is useless: turning it into a
 * session needs a request signed with the user's private key, which never leaves this computer.
 */
import crypto from "node:crypto";
import type { Db } from "../db";
import type { KeyStore } from "./keys";
import { ApiError } from "./errors";
import { accountName, closeSessions, createSession, deleteSession, listAspsps, startAuth } from "./enablebanking";
import { shortIban } from "./iban";
import { PLATFORM_PROVIDERS, PLATFORM_READERS, runSync, syncBankSession, type BankSession, type PlatformProvider, type Provider } from "./sync";

/** The address registered in the user's Enable Banking application (https is required; nothing listens there). */
export const REDIRECT_URL = "https://127.0.0.1:47615/bank-callback";
const PENDING_MS = 30 * 60_000;
const MAX_CONSENT_DAYS = 180;
/** A read the user started (Sync button, connecting): the bank's few-reads-a-day limit doesn't apply. */
const PRESENT = { ip: "127.0.0.1", userAgent: "KontoMate desktop" };

export class ConnectionError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

type BankResult = { at: string; ok: boolean; bank?: string; accounts?: number; error?: string };

export function createConnections({ db, keys, log = () => {} }: { db: Db; keys: KeyStore; log?: (m: string) => void }) {
  let pending: { state: string; bank: string; country: string; expires: number } | null = null;
  let lastBank: BankResult | null = null;
  let syncing: Promise<unknown> | null = null;

  const isPlatform = (p: unknown): p is PlatformProvider => PLATFORM_PROVIDERS.includes(p as PlatformProvider);
  const bankEnv = async () => {
    const env = await keys.env();
    if (!env.ENABLE_BANKING_APP_ID) throw new ConnectionError("bank_app_missing");
    return env;
  };

  async function finishBank(code: string): Promise<BankResult> {
    const p = pending;
    pending = null;
    if (!p) return { at: new Date().toISOString(), ok: false, error: "invalid_state" };
    const env = await bankEnv();
    const session = await createSession(env, code);
    const institution = session.aspsp?.name || p.bank;
    const country = session.aspsp?.country || p.country;
    const accounts = session.accounts.map((a) => ({
      uid: a.uid, name: accountName(a), currency: a.currency && a.currency !== "XXX" ? a.currency : "EUR", iban: a.account_id?.iban ?? null, last_booked: null,
    }));
    // The connection and its accounts first, so a failed first read still shows the bank.
    const stored = (await db.internal("sync.store", {
      provider: "enable_banking",
      connection: { external_id: session.session_id, name: institution, institution, country, consent_expires_at: session.access?.valid_until ?? null },
      accounts: accounts.map((a) => ({ external_id: a.uid, name: a.name, kind: "bank", currency: a.currency, iban: shortIban(a.iban) })),
    })) as { connection_id?: number } | null;
    // A reconnect keeps known accounts (moved by IBAN in sync.store): read them like a normal sync.
    let known: BankSession["accounts"] | null = null;
    if (stored?.connection_id) {
      const res = (await db.internal("connections.bank_sessions", { id: stored.connection_id })) as { items?: BankSession[] };
      // The full IBANs are only here, in memory: this first read tells money out from money in more surely with them.
      known = res.items?.[0]?.accounts.map((a) => ({ ...a, iban: accounts.find((x) => x.uid === a.uid)?.iban ?? a.iban })) ?? null;
    }
    const result = await syncBankSession(db, env, {
      id: 0, session_id: session.session_id, name: institution, institution, country,
      consent_expires_at: session.access?.valid_until ?? null, accounts: known ?? accounts,
    }, 90, PRESENT);
    return { at: new Date().toISOString(), ok: result.ok, bank: institution, accounts: accounts.length, error: result.error };
  }

  /** The address the bank sent the browser to, pasted by the user: `code` and `state` (or the bank's `error`). */
  async function finishFromUrl(pasted: unknown): Promise<BankResult> {
    const text = typeof pasted === "string" ? pasted.trim() : "";
    if (!text || text.length > 4000) throw new ConnectionError("bank_url_invalid");
    const q = text.includes("?") ? text.slice(text.indexOf("?") + 1) : text;
    const params = new URLSearchParams(q.split("#")[0]);
    const state = params.get("state") ?? "";
    if (!state || (!params.get("code") && !params.get("error"))) throw new ConnectionError("bank_url_invalid");
    const fresh = pending && pending.expires > Date.now()
      && state.length === pending.state.length && crypto.timingSafeEqual(Buffer.from(state), Buffer.from(pending.state));
    if (!fresh) throw new ConnectionError("invalid_state");
    let result: BankResult;
    if (params.get("error")) {
      pending = null;
      result = { at: new Date().toISOString(), ok: false, error: "bank_consent_refused" };
    } else {
      try {
        result = await finishBank(params.get("code") ?? "");
      } catch (e) {
        log(`bank connect: ${e instanceof Error ? e.message : e}`);
        result = { at: new Date().toISOString(), ok: false, error: e instanceof Error ? e.message : "bank_connect_failed" };
      }
    }
    lastBank = result;
    return result;
  }

  const once = <T>(run: () => Promise<T>): Promise<T> => {
    if (syncing) throw new ConnectionError("sync_running", 409);
    const p = run().finally(() => { syncing = null; });
    syncing = p;
    return p;
  };

  return {
    redirectUrl: REDIRECT_URL,

    status() {
      if (pending && pending.expires < Date.now()) pending = null;
      return { ...keys.status(), redirect_url: REDIRECT_URL, providers: PLATFORM_PROVIDERS, bank_pending: !!pending, last_bank: lastBank };
    },

    /** Checks the key with a real read (each connector refuses a key that can trade or move money), then saves it. */
    async savePlatform(provider: unknown, fields: Record<string, unknown>) {
      if (!isPlatform(provider)) throw new ConnectionError("invalid_provider");
      const { env, clean } = keys.platformEnv(provider, fields);
      const { incomplete: _, ...batch } = await PLATFORM_READERS[provider].fetch(env); // the next sync shows it
      const stored = await db.internal("sync.store", batch as unknown as Record<string, unknown>);
      await keys.setPlatform(provider, clean);
      return { ok: true, provider, stored };
    },

    async removePlatform(provider: unknown) {
      if (!isPlatform(provider)) throw new ConnectionError("invalid_provider");
      keys.removePlatform(provider);
      await db.internal("connections.revoke", { provider });
      return { ok: true };
    },

    /** The user's Enable Banking application: checked by listing their country's banks, then saved. */
    async setBankApp(appId: unknown, privateKey: unknown, country = "BG") {
      const env = keys.bankEnv(appId, privateKey);
      await listAspsps(env, country);
      await keys.setBank(env);
      return { ok: true };
    },

    /** Closes every bank consent at Enable Banking, then forgets the application. History stays. */
    async removeBankApp() {
      const env = await keys.env();
      if (env.ENABLE_BANKING_APP_ID) {
        const { items } = (await db.internal("connections.bank_consents", {})) as { items: { session_id: string }[] };
        const failed = await closeSessions(env, items.map((i) => i.session_id));
        if (failed.length) log(`could not close ${failed.length} bank consent(s)`);
      }
      keys.removeBank();
      await db.internal("connections.revoke", { provider: "enable_banking" });
      return { ok: true };
    },

    /** One bank: closes its consent at Enable Banking (best effort) and stops syncing it. History stays. */
    async removeBank(sessionId: unknown) {
      const id = typeof sessionId === "string" ? sessionId : "";
      if (!id) throw new ConnectionError("missing_field:session_id");
      const env = await keys.env();
      if (env.ENABLE_BANKING_APP_ID && !(await deleteSession(env, id))) log("could not close a bank consent");
      await db.internal("connections.revoke", { provider: "enable_banking", external_id: id });
      return { ok: true };
    },

    async banks(country: unknown) {
      const c = typeof country === "string" ? country.toUpperCase() : "";
      if (!/^[A-Z]{2}$/.test(c)) throw new ConnectionError("invalid_country");
      const list = await listAspsps(await bankEnv(), c);
      return { items: list.map((a) => ({ name: a.name, country: a.country, logo: a.logo ?? null, beta: !!a.beta })) };
    },

    /** Starts a bank consent: the URL to open in the browser. */
    async connectBank(bank: unknown, country: unknown, language?: unknown) {
      const env = await bankEnv();
      const name = typeof bank === "string" ? bank.trim() : "";
      const c = typeof country === "string" ? country.toUpperCase() : "";
      if (!name || name.length > 120 || !/^[A-Z]{2}$/.test(c)) throw new ConnectionError("choose_bank");
      const aspsp = (await listAspsps(env, c)).find((a) => a.name === name);
      if (!aspsp) throw new ConnectionError("bank_not_found", 404);
      const days = Math.min(Math.floor((aspsp.maximum_consent_validity ?? 90 * 86400) / 86400), MAX_CONSENT_DAYS);
      const state = crypto.randomBytes(24).toString("base64url");
      pending = { state, bank: aspsp.name, country: c, expires: Date.now() + PENDING_MS };
      lastBank = null;
      const { url } = await startAuth(env, {
        aspspName: aspsp.name, country: c, redirectUrl: REDIRECT_URL, state,
        validUntil: new Date(Date.now() + days * 864e5), language: typeof language === "string" ? language.slice(0, 2) : "en",
      });
      return { url };
    },

    /** The user pasted the address the bank sent the browser to. */
    finishBank: (url: unknown) => once(() => finishFromUrl(url)),

    cancelBank() {
      pending = null;
      return { ok: true };
    },

    /** The Sync button (the user is present) or the scheduler (not present: the bank's daily limit applies). */
    sync(only?: unknown, connectionId?: unknown, present = true) {
      const provider = only == null || only === "" ? null : (only as Provider);
      if (provider && provider !== "enable_banking" && !isPlatform(provider)) throw new ConnectionError("invalid_provider");
      const id = Number(connectionId) > 0 ? Number(connectionId) : null;
      return once(async () => ({ ok: true, results: await runSync(db, await keys.env(), provider, present ? PRESENT : undefined, id) }));
    },

    /** Delete-all: close the bank consents, forget every key. */
    async forgetAll() {
      try { await this.removeBankApp(); } catch (e) { log(`delete-all: ${e instanceof Error ? e.message : e}`); }
      keys.clear();
    },

    stop() {
      pending = null;
    },
  };
}

export type Connections = ReturnType<typeof createConnections>;

/** A connector's or this module's failure as [status, code] for the route. */
export function connectionFailure(e: unknown): [number, string] | null {
  if (e instanceof ConnectionError) return [e.status, e.message];
  if (e instanceof ApiError) return [e.status >= 500 ? 502 : e.status, e.message];
  return null;
}
