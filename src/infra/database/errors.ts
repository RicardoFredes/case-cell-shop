const UNIQUE_VIOLATION = '23505';

/** Postgres `unique_violation`; drizzle may wrap the driver error, so the cause chain is walked. */
export function isUniqueViolation(err: unknown): boolean {
  for (
    let current: unknown = err;
    current instanceof Object;
    current = (current as { cause?: unknown }).cause
  ) {
    if ((current as { code?: unknown }).code === UNIQUE_VIOLATION) return true;
  }
  return false;
}
