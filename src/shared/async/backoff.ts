type BackoffOptions = {
  baseMs: number;
  maxMs: number;
  /** Uniform in [0, 1). */
  random?: () => number;
};

/**
 * Exponential backoff with full jitter: a random delay between 0 and `min(maxMs, baseMs * 2^(attempt-1))`.
 * The jitter spreads retries from many callers (instances, keys) instead of hitting the dependency at
 * the same instant. `attempt` starts at 1 (the first failure).
 */
export function backoffDelayMs(
  attempt: number,
  { baseMs, maxMs, random = Math.random }: BackoffOptions,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.floor(random() * ceiling);
}
