/**
 * Encrypted per-team and per-user AI Gateway tokens stored in MODEL_CATALOG_KV.
 *
 * Uses AES-256-GCM with a key derived via HKDF-SHA256 from MASTER_KEY and the KV key
 * bound as additional authenticated data (AAD), matching dev-agent-flare's format:
 *   "v1.<iv_b64url>.<ciphertext_b64url>"
 */

const encoder = new TextEncoder();

function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(text: string): Uint8Array {
  const padded = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function aesKey(masterKey: string, kvKey: string): Promise<CryptoKey> {
  if (!masterKey || masterKey.length < 32) {
    throw new Error("MASTER_KEY must be set (32+ characters)");
  }
  const base = await crypto.subtle.importKey(
    "raw",
    encoder.encode(masterKey),
    "HKDF",
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("cf-ai-proxy-v1"),
      info: encoder.encode(`seal:${kvKey}`),
    },
    base,
    256
  );
  return crypto.subtle.importKey("raw", new Uint8Array(derived), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function seal(masterKey: string, kvKey: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(masterKey, kvKey);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(kvKey) },
    key,
    encoder.encode(plaintext)
  );
  return `v1.${toB64Url(iv)}.${toB64Url(new Uint8Array(cipher))}`;
}

export async function unseal(masterKey: string, kvKey: string, sealed: string): Promise<string> {
  const [version, iv, cipher] = sealed.split(".");
  if (version !== "v1" || !iv || !cipher) {
    throw new Error(`unrecognized sealed value at ${kvKey}`);
  }
  const key = await aesKey(masterKey, kvKey);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64Url(iv), additionalData: encoder.encode(kvKey) },
    key,
    fromB64Url(cipher)
  );
  return new TextDecoder().decode(plain);
}

export const baseSecretKey = (): string => "secret:base";
export const teamSecretKey = (id: string): string => `secret:team:${id}`;
export const userSecretKey = (user: string): string => `secret:user:${user}`;

export async function putSealedToken(
  kv: KVNamespace,
  masterKey: string,
  kvKey: string,
  token: string
): Promise<void> {
  const sealed = await seal(masterKey, kvKey, token);
  await kv.put(kvKey, sealed);
}

export async function getSealedToken(
  kv: KVNamespace | undefined,
  masterKey: string | undefined,
  kvKey: string
): Promise<string | null> {
  if (!kv || !masterKey) return null;
  const raw = await kv.get(kvKey, "text");
  if (!raw) return null;
  const plain = await unseal(masterKey, kvKey, raw);
  return plain.trim() || null;
}

export async function hasSealedToken(kv: KVNamespace | undefined, kvKey: string): Promise<boolean> {
  if (!kv) return false;
  const raw = await kv.get(kvKey, "text");
  return typeof raw === "string" && raw.startsWith("v1.");
}

export async function deleteSealedToken(kv: KVNamespace | undefined, kvKey: string): Promise<void> {
  if (!kv) return;
  await kv.delete?.(kvKey);
}
