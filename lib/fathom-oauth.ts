/**
 * Host-only cookies that tie the Fathom callback to the browser that started
 * the sign-in. Each sign-in has its own cookie, named from its state, so a
 * callback can only ever clear its own.
 */
export const FATHOM_NONCE_COOKIE = "fathom_oauth_nonce";

export function fathomNonceCookie(state: string): string {
  // The whole state, which is base64url and safe in a cookie name.
  return `${FATHOM_NONCE_COOKIE}_${state}`;
}

/** Where Fathom sends the closer back; the nonce cookies are scoped to it. */
export const FATHOM_CALLBACK_PATH = "/callback/fathom";
