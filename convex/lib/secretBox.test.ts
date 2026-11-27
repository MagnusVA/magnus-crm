import { describe, expect, it } from "vitest";
import { openSecret, sealSecret } from "./secretBox";
import { grantAad } from "../fathom/config";

function randomKey() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}

const KEY = randomKey();
const AAD = grantAad("tenant_a", "grant_key_a", "access");

describe("secretBox", () => {
  it("round-trips a value under the same key and AAD", async () => {
    const sealed = await sealSecret(KEY, "access-token-123", AAD);
    expect(await openSecret(KEY, sealed, AAD)).toBe("access-token-123");
  });

  it("stores v1:k1:<iv>:<ciphertext> with a fresh IV each time and no plaintext", async () => {
    const a = await sealSecret(KEY, "access-token-123", AAD);
    const b = await sealSecret(KEY, "access-token-123", AAD);
    for (const sealed of [a, b]) {
      const parts = sealed.split(":");
      expect(parts).toHaveLength(4);
      expect(parts[0]).toBe("v1");
      expect(parts[1]).toBe("k1");
      expect(parts[2]).toMatch(/^[A-Za-z0-9_-]{16}$/); // 12-byte IV, base64url
      expect(parts[3]).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(sealed).not.toContain("access-token-123");
    }
    expect(a).not.toBe(b);
  });

  it.each([
    ["another tenant", grantAad("tenant_b", "grant_key_a", "access")],
    ["another grantKey", grantAad("tenant_a", "grant_key_b", "access")],
    ["another field", grantAad("tenant_a", "grant_key_a", "refresh")],
  ])("refuses to open under %s's AAD", async (_label, otherAad) => {
    const sealed = await sealSecret(KEY, "secret", AAD);
    await expect(openSecret(KEY, sealed, otherAad)).rejects.toThrow();
  });

  it("refuses tampered ciphertext and a tampered IV", async () => {
    const sealed = await sealSecret(KEY, "secret-value", AAD);
    const [v, k, iv, ct] = sealed.split(":");
    const flip = (s: string, i: number) =>
      s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    await expect(openSecret(KEY, [v, k, iv, flip(ct, 2)].join(":"), AAD)).rejects.toThrow();
    await expect(openSecret(KEY, [v, k, flip(iv, 2), ct].join(":"), AAD)).rejects.toThrow();
    await expect(openSecret(KEY, [v, k, iv, ct.slice(0, -4)].join(":"), AAD)).rejects.toThrow();
  });

  it("refuses a wrong key", async () => {
    const sealed = await sealSecret(KEY, "secret", AAD);
    await expect(openSecret(randomKey(), sealed, AAD)).rejects.toThrow();
  });

  it("refuses an unknown version or key id and a malformed value", async () => {
    const sealed = await sealSecret(KEY, "secret", AAD);
    const [, , iv, ct] = sealed.split(":");
    await expect(openSecret(KEY, ["v2", "k1", iv, ct].join(":"), AAD)).rejects.toThrow(
      "Unrecognized sealed secret",
    );
    await expect(openSecret(KEY, ["v1", "k2", iv, ct].join(":"), AAD)).rejects.toThrow(
      "Unrecognized sealed secret",
    );
    await expect(openSecret(KEY, "v1:k1:", AAD)).rejects.toThrow("Unrecognized sealed secret");
  });

  it("rejects a key that isn't 32 bytes", async () => {
    const short = Buffer.from(new Uint8Array(16)).toString("base64");
    await expect(sealSecret(short, "secret", AAD)).rejects.toThrow("32 bytes");
  });
});
