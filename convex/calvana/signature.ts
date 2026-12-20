const TOLERANCE_SECONDS = 300;
const SECRET_PREFIX = "whsec_";

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]{32,86}={0,2}$/.test(value)) return null;
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Verify before parsing JSON, using the exact request text and active endpoint secrets. */
export async function verifyCalvanaSignature(
  body: string,
  headers: Headers,
  secrets: readonly string[],
  nowMs = Date.now(),
): Promise<boolean> {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const header = headers.get("webhook-signature");
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || !timestamp || !header || !/^\d+$/.test(timestamp)) {
    return false;
  }

  const seconds = Number(timestamp);
  if (
    !Number.isSafeInteger(seconds) ||
    !Number.isFinite(nowMs) ||
    Math.abs(nowMs / 1_000 - seconds) > TOLERANCE_SECONDS
  ) {
    return false;
  }

  const signatures = header
    .split(/\s+/)
    .filter((entry) => entry.startsWith("v1,"))
    .map((entry) => decodeBase64(entry.slice(3)))
    .filter(
      (signature): signature is Uint8Array<ArrayBuffer> => signature !== null && signature.byteLength === 32,
    );
  if (!signatures.length) return false;

  const message = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  for (const secret of secrets) {
    if (!secret.startsWith(SECRET_PREFIX)) continue;
    const key = decodeBase64(secret.slice(SECRET_PREFIX.length));
    if (!key || key.byteLength < 24 || key.byteLength > 64) continue;
    const verifier = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    for (const signature of signatures) {
      if (await crypto.subtle.verify("HMAC", verifier, signature, message)) return true;
    }
  }
  return false;
}
