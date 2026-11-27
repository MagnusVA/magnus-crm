/** Host-only cookie that ties the Fathom callback to the browser that started the sign-in. */
export const FATHOM_NONCE_COOKIE = "fathom_oauth_nonce";

/** Where Fathom sends the closer back; the nonce cookie is scoped to it. */
export const FATHOM_CALLBACK_PATH = "/callback/fathom";
