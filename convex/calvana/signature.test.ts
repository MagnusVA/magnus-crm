import { describe, expect, it } from "vitest";
import { verifyCalvanaSignature } from "./signature";

// Calvana's published note.deleted payload. Signatures were generated offline
// with Python's hmac for two test secrets, independent of the verifier.
const BODY = `{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000003",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "deleted": true,
      "id": "not_00000000000000000000000001",
      "object": "note"
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000024",
  "object": "event",
  "revision": 3,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "note.deleted",
  "workspace_id": "wsp_00000000000000000000000001"
}
`;
const EVENT_ID = "evt_00000000000000000000000024";
const TIMESTAMP = "1794492300";
const NOW_MS = Number(TIMESTAMP) * 1_000;
const CURRENT_SECRET = "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const CURRENT_SIGNATURE = "v1,xPUuyuYk/QcDeYesG9FRIm1w9v+VT4TO9kKwp1oImrA=";
const PREVIOUS_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const PREVIOUS_SIGNATURE = "v1,lW3eJOZo2mEynE/Nv9ZBhXJeaFh74p8zdDxLynTOAgo=";

function headers(signature = CURRENT_SIGNATURE) {
  return new Headers({
    "webhook-id": EVENT_ID,
    "webhook-timestamp": TIMESTAMP,
    "webhook-signature": signature,
  });
}

describe("verifyCalvanaSignature", () => {
  it("validates the exact signed payload bytes", async () => {
    expect(await verifyCalvanaSignature(BODY, headers(), [CURRENT_SECRET], NOW_MS)).toBe(true);
    expect(
      await verifyCalvanaSignature(JSON.stringify(JSON.parse(BODY)), headers(), [CURRENT_SECRET], NOW_MS),
    ).toBe(false);
    expect(
      await verifyCalvanaSignature(
        BODY.replace('"revision": 3', '"revision": 4'),
        headers(),
        [CURRENT_SECRET],
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("accepts either signature during overlap and the corresponding active secret", async () => {
    const overlapping = headers(`v2,ignored v1,malformed ${PREVIOUS_SIGNATURE} ${CURRENT_SIGNATURE}`);
    expect(await verifyCalvanaSignature(BODY, overlapping, [CURRENT_SECRET], NOW_MS)).toBe(true);
    expect(await verifyCalvanaSignature(BODY, overlapping, [PREVIOUS_SECRET], NOW_MS)).toBe(true);
    expect(
      await verifyCalvanaSignature(
        BODY,
        headers(PREVIOUS_SIGNATURE),
        ["whsec_invalid", CURRENT_SECRET, PREVIOUS_SECRET],
        NOW_MS,
      ),
    ).toBe(true);
    expect(await verifyCalvanaSignature(BODY, headers(PREVIOUS_SIGNATURE), [CURRENT_SECRET], NOW_MS)).toBe(
      false,
    );
  });

  it.each([-300_000, 300_000])("accepts a timestamp at the tolerance limit (%i ms)", async (offset) => {
    expect(await verifyCalvanaSignature(BODY, headers(), [CURRENT_SECRET], NOW_MS + offset)).toBe(true);
  });

  it.each([-300_001, 300_001, NaN])("rejects an invalid or out-of-window clock (%i ms)", async (offset) => {
    expect(await verifyCalvanaSignature(BODY, headers(), [CURRENT_SECRET], NOW_MS + offset)).toBe(false);
  });

  it.each([
    ["webhook-id", ""],
    ["webhook-id", "evt_other"],
    ["webhook-id", `${EVENT_ID}, ${EVENT_ID}`],
    ["webhook-timestamp", ""],
    ["webhook-timestamp", `${TIMESTAMP}.0`],
    ["webhook-timestamp", String(Number(TIMESTAMP) + 1)],
    ["webhook-signature", ""],
    ["webhook-signature", CURRENT_SIGNATURE.replace("v1,", "v2,")],
    ["webhook-signature", `${CURRENT_SIGNATURE},extra`],
  ])("rejects a missing, malformed, or altered %s", async (field, value) => {
    const changed = headers();
    if (value) changed.set(field, value);
    else changed.delete(field);
    expect(await verifyCalvanaSignature(BODY, changed, [CURRENT_SECRET], NOW_MS)).toBe(false);
  });

  it("rejects absent or malformed secrets", async () => {
    expect(await verifyCalvanaSignature(BODY, headers(), [], NOW_MS)).toBe(false);
    expect(
      await verifyCalvanaSignature(
        BODY,
        headers(),
        [CURRENT_SECRET.slice("whsec_".length), "whsec_%%INVALID"],
        NOW_MS,
      ),
    ).toBe(false);
  });
});
