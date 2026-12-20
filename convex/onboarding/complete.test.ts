import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { generateInviteToken } from "../lib/inviteToken";
import schema from "../schema";
import { convexTestModules } from "../test.setup";

const NOW = Date.parse("2026-05-13T12:00:00Z");
const ORG = "org_signup";
const ISSUER = "https://api.workos.com/user_management/client_test";
const CONTACT_EMAIL = "owner@example.test";
const COMPANY_NAME = "Signup Company";
const OWNER_SUBJECT = "user_owner";
const INVITE_SIGNING_SECRET = "test-onboarding-signing-secret";
const redeem = api.onboarding.complete.redeemInviteAndCreateUser;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  // First redemption queues a WorkOS role assignment. Inspect the job without running it.
  vi.clearAllTimers();
  vi.useRealTimers();
});

type InviteOverrides = Partial<Pick<Doc<"tenants">, "status" | "inviteExpiresAt">>;

async function fixture(overrides: InviteOverrides = {}) {
  const t = convexTest(schema, convexTestModules);
  const { tenantId, inviteToken } = await t.run(async ({ db }) => {
    const tenantId = await db.insert("tenants", {
      companyName: COMPANY_NAME,
      contactEmail: CONTACT_EMAIL,
      workosOrgId: ORG,
      status: "pending_signup",
      inviteExpiresAt: NOW + 1_000,
      createdBy: "test",
      ...overrides,
    });
    const { token, tokenHash } = generateInviteToken(
      {
        tenantId,
        workosOrgId: ORG,
        contactEmail: CONTACT_EMAIL,
        createdAt: NOW,
      },
      INVITE_SIGNING_SECRET,
    );
    await db.patch("tenants", tenantId, { inviteTokenHash: tokenHash });
    return { tenantId, inviteToken: token };
  });
  const as = (subject: string, email?: string) =>
    t.withIdentity({
      subject,
      issuer: ISSUER,
      org_id: ORG,
      ...(email === undefined ? {} : { email }),
    });
  const snapshot = () =>
    t.run(async ({ db }) => ({
      tenant: await db.get("tenants", tenantId),
      users: await db.query("users").take(10),
      teamMembers: await db.query("teamMembers").take(10),
      jobs: await db.system.query("_scheduled_functions").take(10),
    }));
  return { tenantId, inviteToken, owner: as(OWNER_SUBJECT, CONTACT_EMAIL), as, snapshot };
}

describe("onboarding invite redemption", () => {
  it("rejects an expired first signup without creating an owner", async () => {
    const f = await fixture({ inviteExpiresAt: NOW - 1 });
    const before = await f.snapshot();

    await expect(f.owner.mutation(redeem, { workosOrgId: ORG })).rejects.toThrow(/expired/i);

    expect(await f.snapshot()).toEqual(before);
  });

  it("rejects a suspended tenant without creating an owner", async () => {
    const f = await fixture({ status: "suspended" });
    const before = await f.snapshot();

    await expect(f.owner.mutation(redeem, { workosOrgId: ORG })).rejects.toThrow(/suspended/i);

    expect(await f.snapshot()).toEqual(before);
  });

  it("rejects a first claim by an organization member with a different email", async () => {
    const f = await fixture();
    const before = await f.snapshot();
    const other = f.as("user_other", "other@example.test");

    await expect(other.mutation(redeem, { workosOrgId: ORG })).rejects.toThrow(/email/i);

    expect(await f.snapshot()).toEqual(before);
  });

  it("uses the issued invite as first-claim proof when the WorkOS token has no email", async () => {
    const f = await fixture();
    const owner = f.as(OWNER_SUBJECT);
    const before = await f.snapshot();
    const args = { workosOrgId: ORG };
    const { token: previousInviteToken } = generateInviteToken(
      {
        tenantId: f.tenantId,
        workosOrgId: ORG,
        contactEmail: CONTACT_EMAIL,
        createdAt: NOW - 1_000,
      },
      INVITE_SIGNING_SECRET,
    );

    await expect(owner.mutation(redeem, args)).rejects.toThrow(/invite|email/i);
    await expect(owner.mutation(redeem, { ...args, inviteToken: previousInviteToken })).rejects.toThrow(
      /invite|email/i,
    );
    expect(await f.snapshot()).toEqual(before);

    await expect(owner.mutation(redeem, { ...args, inviteToken: f.inviteToken })).resolves.toMatchObject({
      tenantId: f.tenantId,
      status: "pending_calendly",
      alreadyRedeemed: false,
    });
    const redeemed = await f.snapshot();
    expect(redeemed.users).toHaveLength(1);
    expect(redeemed.users[0]).toMatchObject({ email: CONTACT_EMAIL, role: "tenant_master" });

    vi.setSystemTime(NOW + 2_000);
    await expect(owner.mutation(redeem, args)).resolves.toMatchObject({
      tenantId: f.tenantId,
      status: "pending_calendly",
      alreadyRedeemed: true,
    });
    expect(await f.snapshot()).toEqual(redeemed);
  });

  it("redeems a valid invite and lets the same owner resume after expiry", async () => {
    const f = await fixture();
    const setup = {
      tenantId: f.tenantId,
      companyName: COMPANY_NAME,
      status: "pending_calendly",
    };
    await expect(f.owner.mutation(redeem, { workosOrgId: ORG })).resolves.toEqual({
      ...setup,
      alreadyRedeemed: false,
    });

    const redeemed = await f.snapshot();
    expect(redeemed.users).toHaveLength(1);
    expect(redeemed.teamMembers).toHaveLength(1);
    expect(redeemed.users[0]).toMatchObject({
      tenantId: f.tenantId,
      workosUserId: `${ISSUER}|${OWNER_SUBJECT}`,
      role: "tenant_master",
      isActive: true,
      teamMemberId: redeemed.teamMembers[0]?._id,
    });
    expect(redeemed.tenant).toMatchObject({
      status: "pending_calendly",
      tenantOwnerId: redeemed.users[0]?._id,
      inviteRedeemedAt: NOW,
    });

    vi.setSystemTime(NOW + 2_000);
    await expect(f.owner.mutation(redeem, { workosOrgId: ORG })).resolves.toEqual({
      ...setup,
      alreadyRedeemed: true,
    });

    expect(await f.snapshot()).toEqual(redeemed);
  });

  it("rejects a different WorkOS user in the same organization after redemption", async () => {
    const f = await fixture();
    await f.owner.mutation(redeem, { workosOrgId: ORG });
    const redeemed = await f.snapshot();
    const other = f.as("user_other", CONTACT_EMAIL);

    await expect(other.mutation(redeem, { workosOrgId: ORG })).rejects.toThrow(/workspace owner/i);

    expect(await f.snapshot()).toEqual(redeemed);
  });
});
