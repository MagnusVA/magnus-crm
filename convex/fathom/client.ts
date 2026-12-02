// Base URL: https://developers.fathom.ai/api-reference/meetings/list-meetings
// Limits and Retry-After: https://developers.fathom.ai/api-overview
export const FATHOM_BASE = "https://api.fathom.ai/external/v1";

/**
 * A Fathom call to try again after `delayMs`: a rate limit, an outage or a
 * timeout. `status` is the HTTP status, 0 for no answer, and undefined when
 * the request never left (Magnus's own pacing, or missing app settings).
 */
export class FathomRetry extends Error {
  constructor(
    public delayMs: number,
    public status?: number,
  ) {
    super(
      status === undefined
        ? "Fathom request waiting for rate limit"
        : status === 0
          ? "Fathom request failed: no response"
          : `Fathom request failed: HTTP ${status}`,
    );
  }
}
