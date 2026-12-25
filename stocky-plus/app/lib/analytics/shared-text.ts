/**
 * Rows of a large read repeat the same text, such as a variant's GID or
 * title, hundreds of thousands of times, and each row brings a copy of its
 * own. The returned function hands back the first copy it saw of a value, so
 * the others can be freed.
 */
export function sharedText(): <T extends string | null>(value: T) => T {
  const seen = new Map<string, string>();
  return <T extends string | null>(value: T): T => {
    if (value === null) return value;
    const first = seen.get(value);
    if (first !== undefined) return first as T;
    seen.set(value, value);
    return value;
  };
}
