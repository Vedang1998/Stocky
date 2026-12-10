/**
 * Prisma sends `contains`, and `equals` with `mode: "insensitive"`, to
 * PostgreSQL as LIKE / ILIKE patterns without escaping them. Typed text
 * holding `%` or `_` would then match other values, and a trailing
 * backslash is an invalid pattern (a server error). Pass merchant text
 * through this so it matches literally.
 */
export function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}
