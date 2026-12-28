/**
 * The user's keys at rest: encrypted by the system's key store when there is one, encrypted later when there wasn't,
 * and never called encrypted when they aren't. The key store is a fake with Electron's interface; what 0.1.2 wrote
 * with the real one was tried in the real app. Run: npm run test:server
 */
import fs from "node:fs";
import path from "node:path";
import { keyCodec } from "../../electron/key-codec";
import { createAiSettings, PLAIN_CODEC, type KeyCodec } from "../ai/config";
import { startApp } from "../app";
import { createKeyStore } from "../connections/keys";
import { check, done } from "./harness";
import { appFolder, root, staticDir } from "./folders";

/** Electron's safeStorage as far as the app uses it. `mark` starts every encrypted text, as Chromium's does. */
function fakeStorage(mark = "v10", { available = true, outdated = "" } = {}) {
  const flip = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (s: string) => Buffer.concat([Buffer.from(mark), flip(Buffer.from(s))]),
    decryptStringAsync: async (b: Buffer) => {
      const by = b.subarray(0, 3).toString();
      if (by !== mark && by !== outdated) throw new Error("Error while decrypting the ciphertext");
      return { result: flip(b.subarray(3)).toString(), shouldReEncrypt: by === outdated };
    },
  };
}
const file = (name: string) => path.join(root, name);
const raw = (f: string) => fs.readFileSync(f, "utf8");
const KRAKEN = { api_key: "kraken-key-0001", api_secret: "a3Jha2VuLXNlY3JldA==" };
const BYBIT = { api_key: "bybit-key-0002", api_secret: "bybit-secret" };

// --- The key store of the system ---
const windows = await keyCodec(fakeStorage(), "win32");
const text = await windows.encrypt("sk-1234");
check("Windows and macOS: encrypted, and read again", windows.secure && !text.includes("sk-1234") && (await windows.decrypt(text)).plain === "sk-1234", text);
check("no key store: plain text, and it says so", (await keyCodec(fakeStorage("v10", { available: false }), "win32")).secure === false, null);
check("…also when asking for it fails", (await keyCodec({ ...fakeStorage(), isAsyncEncryptionAvailable: async () => { throw new Error("no D-Bus"); } }, "linux")).secure === false, null);
check("Linux with a keyring: encrypted", (await keyCodec(fakeStorage("v11"), "linux")).secure === true, null);
check("Linux without one: the same password on every computer is no encryption", (await keyCodec(fakeStorage("v10"), "linux")).secure === false, null);

// --- The AI key ---
const aiFile = file("ai.json");
await createAiSettings(aiFile).set({ provider: "openrouter", key: "sk-or-plain-1111" });
let ai = createAiSettings(aiFile, windows);
check("a key saved without a key store isn't called encrypted when one is there", (await ai.status()).secure_storage === false && raw(aiFile).includes("sk-or-plain-1111"), await ai.status());
await ai.protect();
check("…the next start encrypts it", !raw(aiFile).includes("sk-or-plain-1111") && (await ai.status()).secure_storage === true, raw(aiFile));
ai = createAiSettings(aiFile, windows);
check("…and it is still the same key", (await ai.get())?.key === "sk-or-plain-1111" && (await ai.status()).key_hint === "…1111", await ai.status());

ai = createAiSettings(aiFile);
check("an encrypted key without its key store is no key: the encrypted text is never sent as one", (await ai.get()) === null && (await ai.status()).configured === false, await ai.status());
const refused = await ai.set({ provider: "openrouter", model: "other/model" }).then(() => "saved", (e: Error) => e.message);
check("…changing the model then asks for the key", refused === "ai_key_missing" && (await createAiSettings(aiFile, windows).get())?.key === "sk-or-plain-1111", refused);
await createAiSettings(aiFile, windows).set({ provider: "openrouter", model: "other/model" });
check("changing the model keeps the encrypted key", (await createAiSettings(aiFile, windows).get())?.key === "sk-or-plain-1111", raw(aiFile));
check("without a key the status tells how one would be kept", (await createAiSettings(file("none.json"), windows).status()).secure_storage === true
  && (await createAiSettings(file("none.json")).status()).secure_storage === false, null);

// --- Bank and platform keys ---
const keysFile = file("connections.json");
const plain = createKeyStore(keysFile);
await plain.setPlatform("kraken", KRAKEN);
const APP_ID = "0a1b2c3d-0000-0000-0000-00000000beef", PEM = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
await plain.setBank({ ENABLE_BANKING_APP_ID: APP_ID, ENABLE_BANKING_PRIVATE_KEY: PEM });
let keys = createKeyStore(keysFile, windows);
check("platform keys saved as plain text work when there is a key store", (await keys.env()).KRAKEN_API_SECRET === KRAKEN.api_secret && keys.status().secure_storage === false, keys.status());
await keys.protect();
check("…and are encrypted at the next start, the bank's too", !/kraken-key-0001|a3Jha2Vu|PRIVATE KEY/.test(raw(keysFile)) && keys.status().secure_storage === true, raw(keysFile));
let env = await createKeyStore(keysFile, windows).env();
check("…without a change to them", env.KRAKEN_API_KEY === KRAKEN.api_key && env.KRAKEN_API_SECRET === KRAKEN.api_secret && String(env.ENABLE_BANKING_PRIVATE_KEY).includes("\nabc\n"), Object.keys(env));

await createKeyStore(keysFile).setPlatform("bybit", BYBIT); // the same folder, this time without the key store
keys = createKeyStore(keysFile, windows);
env = await keys.env();
check("a key added without the key store leaves the encrypted ones readable", env.KRAKEN_API_KEY === KRAKEN.api_key && env.BYBIT_API_KEY === BYBIT.api_key, env);
const each = Object.fromEntries(keys.status().platforms.map((p) => [p.provider, p.secure]));
check("…and the status says which one is plain", each.kraken === true && each.bybit === false && keys.status().secure_storage === false && keys.status().enable_banking?.secure === true, keys.status());

// 0.1.2 had one mark for the whole file.
const old = file("connections-0.1.2.json");
const written = { platforms: { kraken: { fields: { api_key: await windows.encrypt(KRAKEN.api_key), api_secret: await windows.encrypt(KRAKEN.api_secret) }, hint: "0001", updated_at: "2026-12-20T10:00:00.000Z" } }, enable_banking: null };
fs.writeFileSync(old, JSON.stringify({ ...written, secure: true }));
keys = createKeyStore(old, windows);
await keys.protect();
check("a file from 0.1.2 opens", (await keys.env()).KRAKEN_API_SECRET === KRAKEN.api_secret && keys.status().secure_storage === true, keys.status());
await keys.setPlatform("bybit", BYBIT);
check("…and goes on being used", (await keys.env()).KRAKEN_API_KEY === KRAKEN.api_key && (await keys.env()).BYBIT_API_SECRET === BYBIT.api_secret, raw(old));

// It set that mark anew with every key: after one with and one without a key store it was wrong for the older ones.
for (const [last, secure] of [["the desktop app", true], ["npm run serve", false]] as const) {
  const updated_at = "2026-12-20T10:00:00.000Z", bankPlain = secure; // so the mark is wrong for the bank's key both times
  const bank = { app_id: APP_ID, private_key: bankPlain ? PEM : await windows.encrypt(PEM), hint: "beef", updated_at };
  fs.writeFileSync(old, JSON.stringify({ platforms: { ...written.platforms, bybit: { fields: BYBIT, hint: "0002", updated_at } }, enable_banking: bank, secure }));
  const now = () => JSON.parse(raw(old)), kraken = JSON.stringify(now().platforms.kraken.fields);
  env = await createKeyStore(old).env();
  check(`both kinds in a file, the last by ${last}: without a key store only the plain keys are keys`, env.BYBIT_API_KEY === BYBIT.api_key && !("KRAKEN_API_KEY" in env)
    && env.ENABLE_BANKING_PRIVATE_KEY === (bankPlain ? PEM : undefined), env);
  keys = createKeyStore(old, windows);
  env = await keys.env();
  check("…with one all work, and the status knows the plain ones", env.KRAKEN_API_KEY === KRAKEN.api_key && env.BYBIT_API_KEY === BYBIT.api_key && env.ENABLE_BANKING_PRIVATE_KEY === PEM
    && keys.status().platforms.map((p) => p.secure).join() === "true,false" && keys.status().enable_banking?.secure === !bankPlain, keys.status());
  await keys.protect();
  env = await createKeyStore(old, windows).env();
  check("…and the start encrypts those, not the others a second time", !raw(old).includes(BYBIT.api_key) && !raw(old).includes("PRIVATE KEY")
    && JSON.stringify(now().platforms.kraken.fields) === kraken && (bankPlain || now().enable_banking.private_key === bank.private_key)
    && env.KRAKEN_API_KEY === KRAKEN.api_key && env.BYBIT_API_SECRET === BYBIT.api_secret && env.ENABLE_BANKING_PRIVATE_KEY === PEM, raw(old));
}
const oldAi = file("ai-0.1.2.json");
fs.writeFileSync(oldAi, JSON.stringify({ provider: "openrouter", base_url: "https://openrouter.ai/api/v1", model: "a/b", key: await windows.encrypt("sk-or-old-4444"), secure: false }));
check("an encrypted AI key that 0.1.2 called plain is never sent as it is", (await createAiSettings(oldAi).get()) === null, raw(oldAi));
ai = createAiSettings(oldAi, windows);
await ai.protect();
check("…and works again with the key store", (await ai.get())?.key === "sk-or-old-4444" && (await ai.status()).secure_storage === true, await ai.status());

// --- When it doesn't go smoothly ---
const broken: KeyCodec = { secure: true, encrypt: async () => "????", decrypt: async () => ({ plain: "something else" }) };
const only = file("only.json"), onlyAi = file("only-ai.json");
await createKeyStore(only).setPlatform("kraken", KRAKEN);
await createAiSettings(onlyAi).set({ provider: "openrouter", key: "sk-or-only-2222" });
const errors = [await createKeyStore(only, broken).protect().then(() => "", String), await createAiSettings(onlyAi, broken).protect().then(() => "", String)];
check("a key that can't be read back after encrypting stays as it was", errors.every(Boolean) && (await createKeyStore(only).env()).KRAKEN_API_KEY === KRAKEN.api_key && (await createAiSettings(onlyAi).get())?.key === "sk-or-only-2222", errors);

let go = () => {};
const slow: KeyCodec = { ...windows, encrypt: async (s) => { await new Promise<void>((ok) => { go = ok; }); return windows.encrypt(s); } };
const busy = file("busy.json");
await createKeyStore(busy).setPlatform("kraken", KRAKEN);
const protecting = createKeyStore(busy, slow).protect();
await createKeyStore(busy, windows).setPlatform("kraken", { api_key: "kraken-new-3333", api_secret: "bmV3" });
await createKeyStore(busy, windows).setPlatform("bybit", BYBIT);
for (let i = 0; i < 5; i++) { go(); await new Promise((r) => setTimeout(r, 5)); }
await protecting;
env = await createKeyStore(busy, windows).env();
check("a key the user saves meanwhile isn't overwritten", env.KRAKEN_API_KEY === "kraken-new-3333" && env.BYBIT_API_KEY === BYBIT.api_key, env);

const renewed = await keyCodec(fakeStorage("v12", { outdated: "v11" }), "linux");
const before = await keyCodec(fakeStorage("v11"), "linux");
const rotated = file("rotated.json"), rotatedAi = file("rotated-ai.json");
await createKeyStore(rotated, before).setPlatform("kraken", KRAKEN);
await createAiSettings(rotatedAi, before).set({ provider: "openrouter", key: "sk-or-old-4444" });
await createKeyStore(rotated, renewed).protect();
await createAiSettings(rotatedAi, renewed).protect();
const newest = await keyCodec(fakeStorage("v12"), "linux"); // no longer reads the old one
check("when the key store has a new key, ours are encrypted with it", (await createKeyStore(rotated, newest).env()).KRAKEN_API_SECRET === KRAKEN.api_secret
  && (await createAiSettings(rotatedAi, newest).get())?.key === "sk-or-old-4444", raw(rotated));

// --- The app does it by itself ---
const dir = appFolder("keys");
await createAiSettings(path.join(dir, "ai.json"), PLAIN_CODEC).set({ provider: "openrouter", key: "sk-or-folder-5555" });
await createKeyStore(path.join(dir, "connections.json")).setPlatform("kraken", KRAKEN);
const app = await startApp({ appDir: dir, staticDir, version: "test", log: () => {}, keyCodec: windows });
const post = async (route: string, body: unknown) => (await fetch(`${app.server.url}/api/${route}`, { method: "POST", body: JSON.stringify(body),
  headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${raw(path.join(dir, "token"))}` } })).json() as Promise<Record<string, unknown>>;
const [aiStatus, status] = [await post("ai", { action: "status" }), await post("connections", { action: "status" })];
await app.close();
check("a start with a key store leaves no key as plain text", !raw(path.join(dir, "ai.json")).includes("sk-or-folder") && !raw(path.join(dir, "connections.json")).includes("kraken-key")
  && aiStatus.secure_storage === true && aiStatus.key_hint === "…5555" && status.secure_storage === true, [aiStatus, status]);

done();
