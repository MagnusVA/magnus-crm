import { env } from "../_generated/server";

/**
 * The Magnus app registered in Fathom. Fathom's OAuth guide:
 * https://developers.fathom.ai/oauth (authorize and token endpoints, the
 * `public_api` scope, rotating refresh tokens).
 */
export const FATHOM_AUTHORIZE_URL = "https://fathom.video/external/v1/oauth2/authorize";
export const FATHOM_TOKEN_URL = "https://api.fathom.ai/external/v1/oauth2/token";
export const FATHOM_SCOPE = "public_api";

export type FathomOAuthConfig = {
  clientId: string;
  clientSecret: string;
  tokenKey: string;
  pkce: boolean;
  appUrl: string;
  redirectUri: string;
};

function appUrl(): string | undefined {
  const raw = env.NEXT_PUBLIC_APP_URL ?? env.APP_URL;
  return raw ? raw.replace(/\/+$/, "") : undefined;
}

/** Null until the app's id, secret, token key and public URL are all set. */
export function fathomOAuthConfig(): FathomOAuthConfig | null {
  const clientId = env.FATHOM_CLIENT_ID?.trim();
  const clientSecret = env.FATHOM_CLIENT_SECRET?.trim();
  const tokenKey = env.FATHOM_TOKEN_KEY?.trim();
  const base = appUrl();
  if (!clientId || !clientSecret || !tokenKey || !base) return null;
  return {
    clientId,
    clientSecret,
    tokenKey,
    pkce: env.FATHOM_OAUTH_PKCE?.trim().toLowerCase() === "on",
    appUrl: base,
    redirectUri: `${base}/callback/fathom`,
  };
}

/** The app-level webhook secret shown on Fathom's app page, if set. */
export function fathomAppWebhookSecret(): string | undefined {
  const raw = env.FATHOM_WEBHOOK_SECRET?.trim();
  if (!raw) return undefined;
  return raw.startsWith("whsec_") ? raw : `whsec_${raw}`;
}

export function fathomConfigured(): boolean {
  return fathomOAuthConfig() !== null;
}

/** Where Fathom posts a grant's recordings; null until CONVEX_SITE_URL is set. */
export function closerWebhookBase(): string | null {
  const site = env.CONVEX_SITE_URL?.replace(/\/+$/, "");
  return site ? `${site}/webhooks/fathom/g/` : null;
}

/** AAD for a grant's sealed values: the tenant, the grant's own key, the field. */
export function grantAad(
  tenantId: string,
  grantKey: string,
  field: "access" | "refresh" | "webhookSecret",
): string {
  return `fathom:${tenantId}:${grantKey}:${field}`;
}

/** AAD for a sign-in attempt's PKCE verifier. */
export function stateAad(tenantId: string, stateHash: string): string {
  return `fathom-state:${tenantId}:${stateHash}`;
}
