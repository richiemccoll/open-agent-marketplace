/**
 * Throws if `value` is null or undefined, otherwise returns it narrowed.
 * Tiny utilities only: anything protocol-specific belongs in its own package.
 */
export function assertDefined<T>(value: T, message = "Expected value to be defined"): NonNullable<T> {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}
export * from "./sse.js";
