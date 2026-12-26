/**
 * The user's keys at rest, encrypted with the operating system's key store (DPAPI, Keychain, libsecret or KWallet)
 * through Electron's safeStorage. Its asynchronous calls also open what 0.1.2 saved with the older ones.
 */
import type { SafeStorage } from "electron";
import { PLAIN_CODEC, type KeyCodec } from "../server/ai/config";

type Store = Pick<SafeStorage, "isAsyncEncryptionAvailable" | "encryptStringAsync" | "decryptStringAsync">;

export async function keyCodec(store: Store, platform: NodeJS.Platform = process.platform): Promise<KeyCodec> {
  try {
    if (!(await store.isAsyncEncryptionAvailable())) return PLAIN_CODEC;
    // Linux without a keyring: Chromium then uses a password that is the same on every computer and still says that
    // encryption is available. Only the mark on the text tells. That counts as plain, and Settings says so.
    if (platform === "linux" && (await store.encryptStringAsync("KontoMate")).subarray(0, 3).toString() === "v10") return PLAIN_CODEC;
  } catch {
    return PLAIN_CODEC;
  }
  return {
    secure: true,
    encrypt: async (plain) => (await store.encryptStringAsync(plain)).toString("base64"),
    decrypt: async (stored) => {
      const { result, shouldReEncrypt } = await store.decryptStringAsync(Buffer.from(stored, "base64"));
      return { plain: result, outdated: shouldReEncrypt };
    },
  };
}
