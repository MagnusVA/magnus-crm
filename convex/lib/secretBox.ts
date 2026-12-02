/**
 * Encrypts small secrets (OAuth tokens, webhook secrets) for storage in a
 * Convex document. AES-256-GCM with a random 96-bit IV per value, and the
 * caller's `aad` (additional authenticated data) bound to the ciphertext, so
 * a value copied to another row or field fails to decrypt.
 *
 * Stored form: `v1:<keyId>:<iv base64url>:<ciphertext base64url>`. The key id
 * leaves room for rotation; today there is one key, `k1`.
 */
const VERSION = "v1";
const KEY_ID = "k1";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function importKey(keyBase64: string): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = fromBase64Url(keyBase64.trim());
  } catch {
    throw new Error("Secret key is not valid base64");
  }
  if (raw.length !== 32) throw new Error("Secret key must be 32 bytes");
  return await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function sealSecret(
  keyBase64: string,
  plaintext: string,
  aad: string,
): Promise<string> {
  const key = await importKey(keyBase64);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
    key,
    new TextEncoder().encode(plaintext),
  );
  return [VERSION, KEY_ID, toBase64Url(iv), toBase64Url(new Uint8Array(ciphertext))].join(":");
}

export async function openSecret(
  keyBase64: string,
  sealed: string,
  aad: string,
): Promise<string> {
  const [version, keyId, iv, ciphertext] = sealed.split(":");
  if (version !== VERSION || keyId !== KEY_ID || !iv || !ciphertext)
    throw new Error("Unrecognized sealed secret");
  const key = await importKey(keyBase64);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fromBase64Url(iv),
      additionalData: new TextEncoder().encode(aad),
    },
    key,
    fromBase64Url(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}

/** A random URL-safe token, 32 bytes unless asked otherwise. */
export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(new ArrayBuffer(bytes))));
}

/** Lowercase hex SHA-256, for storing lookup keys and one-time values. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** base64url SHA-256, the PKCE S256 code challenge. */
export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toBase64Url(new Uint8Array(digest));
}
