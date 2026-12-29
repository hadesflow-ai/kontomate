/**
 * Crypto for the connectors: base64url, HMAC-SHA256 (Binance, Bybit) and RS256 JWTs (Enable Banking).
 * Web Crypto, as in the hosted app; Node's own crypto only to read an RSA key in either PEM format.
 */
import { createPrivateKey } from "node:crypto";
import { ApiError } from "./errors";

const encoder = new TextEncoder();

export function b64urlFromBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export const b64urlFromString = (value: string) => b64urlFromBytes(encoder.encode(value));

export async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The key as PKCS#8 DER, from a PKCS#8 or PKCS#1 ("BEGIN RSA PRIVATE KEY") PEM; pasted "\n" are real newlines. */
function pkcs8Der(pem: string): Uint8Array<ArrayBuffer> {
  try {
    return new Uint8Array(createPrivateKey(pem.replace(/\\n/g, "\n").trim()).export({ type: "pkcs8", format: "der" }));
  } catch {
    throw new ApiError("invalid_private_key");
  }
}

/** RS256 JWT. */
export async function signJwtRs256(pem: string, header: Record<string, unknown>, claims: Record<string, unknown>): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pkcs8Der(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const input = `${b64urlFromString(JSON.stringify({ ...header, alg: "RS256", typ: "JWT" }))}.${b64urlFromString(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(input));
  return `${input}.${b64urlFromBytes(new Uint8Array(sig))}`;
}
