import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import { log, logRequestContext } from "../lib/observability/log";
import { openSecret, sha256Hex } from "../lib/secretBox";
import { fathomAppWebhookSecret, fathomOAuthConfig, grantAad } from "./config";
import { verifyFathomSignature } from "./webhook";

/** Path prefix of each grant's webhook route: `/webhooks/fathom/g/<routeKey>`. */
export const CLOSER_WEBHOOK_PREFIX = "/webhooks/fathom/g/";

/**
 * A closer's own-recordings webhook. The route key is random per
 * registration and only its hash is stored, so a retired or unknown route
 * answers 404 without decrypting anything. A route whose registration is
 * still being saved answers 503 so Fathom retries. Never log the route key.
 */
export const handleCloserWebhook = httpAction(async (ctx, request) => {
  const routeKey = new URL(request.url).pathname.slice(CLOSER_WEBHOOK_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(routeKey))
    return new Response("Not found", { status: 404 });
  const route = await ctx.runQuery(internal.fathom.grants.routeLookup, {
    routeKeyHash: await sha256Hex(routeKey),
  });
  if (!route?.current) return new Response("Not found", { status: 404 });
  logRequestContext({ tenantId: route.tenantId });
  const config = fathomOAuthConfig();
  if (!route.webhookSecretEnc || !config) return new Response("Not ready", { status: 503 });
  // Refuse unsigned or stale requests before reading a body that can be large.
  const stamp = request.headers.get("webhook-timestamp") ?? "";
  if (
    !request.headers.get("webhook-id") ||
    !request.headers.get("webhook-signature") ||
    !/^\d+$/.test(stamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(stamp)) > 300
  ) {
    log.warn("fathom.webhook.rejected", { tenantId: route.tenantId, reason: "invalid_headers" });
    return new Response("Invalid signature", { status: 401 });
  }
  const body = await request.text();
  let secret: string;
  try {
    secret = await openSecret(
      config.tokenKey,
      route.webhookSecretEnc,
      grantAad(route.tenantId, route.grantKey, "webhookSecret"),
    );
  } catch {
    log.warn("fathom.webhook.secret_unreadable", { tenantId: route.tenantId });
    return new Response("Not ready", { status: 503 });
  }
  // The webhook's own secret, or the app-level one Fathom may sign with.
  const appSecret = fathomAppWebhookSecret();
  const verified =
    (await verifyFathomSignature(secret, request.headers, body)) ||
    (appSecret !== undefined &&
      appSecret !== secret &&
      (await verifyFathomSignature(appSecret, request.headers, body)));
  if (!verified) {
    log.warn("fathom.webhook.rejected", {
      tenantId: route.tenantId,
      reason: "invalid_signature",
    });
    return new Response("Invalid signature", { status: 401 });
  }
  // Raw content goes to storage: a transcript can exceed a document's 1 MiB.
  const storageId = await ctx.storage.store(new Blob([body], { type: "application/json" }));
  const webhookMessageId = `oauth:${route.grantId}:${request.headers.get("webhook-id")}`;
  let accepted: boolean;
  try {
    accepted = await ctx.runMutation(internal.fathom.ingest.receive, {
      grantId: route.grantId,
      webhookMessageId,
      payloadStorageId: storageId,
    });
  } catch (error) {
    // Fathom retries the delivery; keep the file only if a receipt holds it.
    const held = await ctx.runQuery(internal.fathom.ingest.receiptHoldsFile, {
      tenantId: route.tenantId,
      webhookMessageId,
      payloadStorageId: storageId,
    });
    if (!held) await ctx.storage.delete(storageId);
    throw error;
  }
  if (!accepted) await ctx.storage.delete(storageId);
  return new Response("OK", { status: 200 });
});
