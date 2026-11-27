// Standard Webhooks scheme and five-minute tolerance: https://developers.fathom.ai/webhooks
export async function verifyFathomSignature(
  secret: string,
  headers: Headers,
  body: string,
  now = Date.now(),
): Promise<boolean> {
  const id = headers.get("webhook-id"),
    stamp = headers.get("webhook-timestamp"),
    signatures = headers.get("webhook-signature");
  if (
    !id ||
    !stamp ||
    !/^\d+$/.test(stamp) ||
    !signatures ||
    !secret.startsWith("whsec_") ||
    Math.abs(Math.floor(now / 1000) - Number(stamp)) > 300
  )
    return false;
  try {
    const bytes = Uint8Array.from(atob(secret.slice(6)), (c) =>
      c.charCodeAt(0),
    );
    const key = await crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const content = new TextEncoder().encode(`${id}.${stamp}.${body}`);
    for (const signature of signatures.split(/\s+/)) {
      const [version, encoded] = signature.split(",");
      if (version !== "v1" || !encoded) continue;
      let decoded: Uint8Array<ArrayBuffer>;
      try {
        decoded = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
      } catch {
        continue;
      }
      if (await crypto.subtle.verify("HMAC", key, decoded, content))
        return true;
    }
  } catch {
    return false;
  }
  return false;
}
