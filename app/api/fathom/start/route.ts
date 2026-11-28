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

/** Refusals the Profile card explains; not errors to report. */
const EXPECTED_CODES: Record<string, string> = {
  "fathom.not_configured": "not_configured",
  "fathom.disconnecting": "disconnecting",
  "fathom.not_allowed": "not_allowed",
  "fathom.too_many_attempts": "too_many_attempts",
};

/** Back to Profile with a result code its Fathom card explains. */
function backToProfile(request: NextRequest, code: string) {
  const url = new URL("/workspace/profile", request.url);
  url.searchParams.set("fathom", code);
  const response = NextResponse.redirect(url, 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** Only a form on this site may start a sign-in. */
function fromThisSite(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (origin) {
    const allowed = new Set([new URL(request.url).origin]);
    if (process.env.NEXT_PUBLIC_APP_URL) {
      allowed.add(new URL(process.env.NEXT_PUBLIC_APP_URL).origin);
    }
    return allowed.has(origin);
  }
  return request.headers.get("sec-fetch-site") === "same-origin";
}

/**
 * Connect (or reconnect) Fathom, from the Profile card's form. Starts a
 * one-time sign-in in Convex, keeps its browser nonce in a cookie scoped to
 * the callback, and sends the closer to Fathom.
 */
export async function POST(request: NextRequest) {
  if (!fromThisSite(request)) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  const auth = await withAuth();
  if (!auth.user || !auth.accessToken) {
    return backToProfile(request, "signin_required");
  }

  const convex = new ConvexHttpClient(getConvexUrl());
  convex.setAuth(auth.accessToken);

  try {
    const { authorizeUrl, nonce } = await convex.action(api.fathom.closerOAuth.start, {});
    const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
    const response = NextResponse.redirect(authorizeUrl, 303);
    response.headers.set("Cache-Control", "no-store");
    // Bound to its sign-in's state, so another callback can't clear it.
    response.cookies.set(FATHOM_NONCE_COOKIE, `${state}.${nonce}`, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: FATHOM_CALLBACK_PATH,
      maxAge: 60 * 10,
    });
    return response;
  } catch (error) {
    const backendCode = getErrorCode(error);
    const expected = backendCode ? EXPECTED_CODES[backendCode] : undefined;
    if (expected) return backToProfile(request, expected);
    if (backendCode?.startsWith("auth.")) {
      return backToProfile(request, "signin_required");
    }
    await reportServerError(error, {
      event: "fathom.oauth_start.failed",
      request,
      distinctId: auth.user.id,
      integration: "fathom",
      fingerprint: `fathom-oauth-start:${backendCode ?? "unknown"}`,
      error_code: backendCode ?? "unknown",
    });
    return backToProfile(request, "failed");
  }
}
