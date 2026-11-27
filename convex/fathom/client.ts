// Base URL: https://developers.fathom.ai/api-reference/meetings/list-meetings
// Limits and Retry-After: https://developers.fathom.ai/api-overview
export const FATHOM_BASE = "https://api.fathom.ai/external/v1";

/** A Fathom call to try again after `delayMs`: a rate limit, an outage or a timeout. */
export class FathomRetry extends Error {
  constructor(
    public delayMs: number,
    public status?: number,
  ) {
    super(
      status
        ? `Fathom request failed: HTTP ${status}`
        : "Fathom request waiting for rate limit",
    );
  }
}
