import type { CanonicalObservation } from "./types";

/**
 * Shopify can send half of an emoji, for example in a title that was cut off.
 * PostgreSQL has no character for that. It is replaced before anything is
 * compared or stored, so that the same text always looks the same.
 */
export function withStorableText(
  observation: CanonicalObservation,
): CanonicalObservation {
  return observation.attributes
    ? { ...observation, attributes: storable(observation.attributes) }
    : observation;
}

function storable<T>(value: T): T;
function storable(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\p{Surrogate}/gu, "\uFFFD");
  }
  if (Array.isArray(value)) return value.map(storable);
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, storable(item)]),
    );
  }
  return value;
}
