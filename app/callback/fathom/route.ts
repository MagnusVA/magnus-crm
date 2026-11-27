import { withAuth } from "@workos-inc/authkit-nextjs";
import { ConvexHttpClient } from "convex/browser";
import { NextRequest, NextResponse } from "next/server";

import { api } from "@/convex/_generated/api";
import { getErrorCode } from "@/lib/errors";
import { FATHOM_CALLBACK_PATH, FATHOM_NONCE_COOKIE } from "@/lib/fathom-oauth";
import { reportServerError } from "@/lib/observability/report-server-error";

function getConvexUrl() {
  const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;
  if (!convexUrl) {
    throw new Error("Missing NEXT_PUBLIC_CONVEX_URL");
  }
  return convexUrl;
}

/**
 * Back to Profile with a result code. The nonce cookie is cleared whatever
 * happened, and the response is neither cached nor sent as a referrer: this
 * URL carried Fathom's one-time code.
 */
function backToProfile(request: NextRequest, code: string) {
  const url = new URL("/workspace/profile", request.url);
  url.searchParams.set("fathom", code);
  const response = NextResponse.redirect(url);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.cookies.set(FATHOM_NONCE_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: FATHOM_CALLBACK_PATH,
    maxAge: 0,
  });
  return response;
}

const RESULT_BY_CODE: Record<string, string> = {
  "fathom.oauth_expired": "expired",
  "fathom.oauth_wrong_user": "wrong_user",
  "fathom.not_configured": "not_configured",
  "fathom.oauth_failed": "failed",
};

/** Fathom sends the closer back here after they allow (or cancel) access. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const oauthError = params.get("error");
  if (oauthError) {
    return backToProfile(request, oauthError === "access_denied" ? "cancelled" : "failed");
  }

  const code = params.get("code");
  const state = params.get("state");
  const nonce = request.cookies.get(FATHOM_NONCE_COOKIE)?.value;
  if (!code || !state || !nonce) {
    return backToProfile(request, "expired");
  }

  const auth = await withAuth();
  if (!auth.user || !auth.accessToken) {
    return backToProfile(request, "signin_required");
  }

  const convex = new ConvexHttpClient(getConvexUrl());
  convex.setAuth(auth.accessToken);

  try {
    await convex.action(api.fathom.closerOAuth.complete, { code, state, nonce });
    return backToProfile(request, "connected");
  } catch (error) {
    const backendCode = getErrorCode(error);
    if (backendCode?.startsWith("auth.")) {
      return backToProfile(request, "signin_required");
    }
    const result = (backendCode && RESULT_BY_CODE[backendCode]) ?? "failed";
    if (result === "failed") {
      await reportServerError(error, {
        event: "fathom.oauth_callback.failed",
        request,
        distinctId: auth.user.id,
        integration: "fathom",
        fingerprint: `fathom-oauth-callback:${backendCode ?? "unknown"}`,
        error_code: backendCode ?? "unknown",
      });
    }
    return backToProfile(request, result);
  }
}
