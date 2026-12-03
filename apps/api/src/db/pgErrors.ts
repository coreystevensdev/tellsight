/** Postgres unique_violation, read through drizzle's wrapper.
 *
 * drizzle throws a DrizzleQueryError carrying { query, params, cause } and
 * leaves the driver's own code on the cause, so a check against the error's own
 * `code` never fires: measured against a real violation, the wrapper has no
 * `code` property at all. Both levels are read because a client that does not
 * wrap puts the code on the error itself. */
export function isUniqueViolation(err: unknown): boolean {
  const direct = (err as { code?: unknown } | null | undefined)?.code;
  const wrapped = (err as { cause?: { code?: unknown } } | null | undefined)?.cause?.code;
  return direct === '23505' || wrapped === '23505';
}
