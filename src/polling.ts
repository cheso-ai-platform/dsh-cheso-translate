export const POLL_MS = 7000;

// A new translation can briefly be absent from the status endpoint. Bound
// that grace period and transient retries separately. A manual refresh can
// always start a new sequence.
export class PollRetries {
  private failures = 0;
  private missing = 0;

  next(status?: number, retryAfter?: number) {
    this.missing = status === 404 ? this.missing + 1 : 0;
    this.failures++;
    if (this.missing >= 3 || this.failures >= 6) return;
    if (status && status >= 400 && status < 500 && ![404, 408, 429].includes(status)) return;
    const delay = Math.min(POLL_MS * 2 ** (this.failures - 1), 60_000);
    const wait = Math.max(delay, (retryAfter ?? 0) * 1000);
    // Oversized setTimeout delays wrap to an immediate retry in Node.
    return wait <= 2_147_483_647 ? wait : undefined;
  }
}
