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
 * Back to Profile with a result code. The response is neither cached nor
 * sent as a referrer: this URL carried Fathom's one-time code. The nonce
 * cookie is cleared only when it belongs to this callback's sign-in, so an
 * older or unrelated callback can't end a newer one.
 */
function backToProfile(request: NextRequest, code: string, clearCookie: boolean) {
  const url = new URL("/workspace/profile", request.url);
  url.searchParams.set("fathom", code);
  const response = NextResponse.redirect(url);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  if (clearCookie)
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
  const state = params.get("state");
  // The cookie is "<state>.<nonce>" for the sign-in this browser started.
  const [cookieState, nonce] = (request.cookies.get(FATHOM_NONCE_COOKIE)?.value ?? "").split(".");
  const ours = Boolean(state && nonce && cookieState === state);

  const oauthError = params.get("error");
  if (oauthError) {
    return backToProfile(request, oauthError === "access_denied" ? "cancelled" : "failed", ours);
  }

  const code = params.get("code");
  if (!code || !state || !ours) {
    return backToProfile(request, "expired", false);
  }

  const auth = await withAuth();
  if (!auth.user || !auth.accessToken) {
    return backToProfile(request, "signin_required", true);
  }

  const convex = new ConvexHttpClient(getConvexUrl());
  convex.setAuth(auth.accessToken);

  try {
    await convex.action(api.fathom.closerOAuth.complete, { code, state, nonce });
    return backToProfile(request, "connected", true);
  } catch (error) {
    const backendCode = getErrorCode(error);
    if (backendCode?.startsWith("auth.")) {
      return backToProfile(request, "signin_required", true);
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
    return backToProfile(request, result, true);
  }
}
