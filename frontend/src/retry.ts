// Automatic retry policy for queue jobs.
// Playlists run dozens of jobs back to back; a single slow backend response, an
// expired stream URL or a dropped connection should not drop a file from the ZIP.

export const MAX_JOB_ATTEMPTS = 3;

/**
 * HTTP status of a failed API call, or undefined for everything else (timeouts,
 * network errors, stream download failures, FFmpeg errors).
 * 4xx means the request itself is wrong (bad URL, missing format...), so retrying
 * cannot help -- except 408 (timeout) and 429 (rate limited).
 */
export function isRetryable(status?: number): boolean {
  if (status === undefined) return true;
  if (status === 408 || status === 429) return true;
  return status < 400 || status >= 500;
}

/** Backoff before attempt N+1 (attempt is 1-based): 5s, 15s, 30s... */
export function retryDelayMs(attempt: number): number {
  return [5000, 15000, 30000][Math.min(attempt, 3) - 1] ?? 30000;
}
