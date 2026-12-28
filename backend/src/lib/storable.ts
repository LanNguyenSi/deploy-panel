/**
 * The one rule for what a relay sends and the panel stores. The database cannot
 * store text with a NUL character or an unpaired surrogate, and its integer
 * columns are 32 bit: a write that carries such a value fails as a whole, so a
 * finished deploy or rollback would lose its outcome.
 *
 * It has a module of its own so that it stays real where a test replaces the
 * stream module.
 */

// With the `u` flag a surrogate pair is read as one code point, so the range
// matches unpaired surrogates only.
const UNSTORABLE = /[\u0000\uD800-\uDFFF]/u;
const UNSTORABLE_ALL = new RegExp(UNSTORABLE.source, "gu");

/** The largest value of a 32 bit integer column. */
const MAX_STORABLE_INT = 2_147_483_647;

export function isStorableText(text: string): boolean {
  return !UNSTORABLE.test(text);
}

/** The refusal text for a request value that fails `isStorableText`. */
export function unstorableMessage(field: string): string {
  return `${field} must not contain a NUL character or an unpaired surrogate`;
}

/** The text without the characters the database cannot store. */
export function cleanText(text: string): string {
  return text.replace(UNSTORABLE_ALL, "");
}

/**
 * A relay commit id as it is stored. A value that is not a string or cannot be
 * stored is null, never cleaned: a cleaned id could name another commit.
 * `undefined` stays `undefined`, which leaves the column alone.
 */
export function storableCommit(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && isStorableText(value) ? value : null;
}

/** A relay duration as it is stored; `undefined` (not written) unless it is a whole number the column holds. */
export function storableDuration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_STORABLE_INT ? value : undefined;
}

/** A relay health value as it is stored: a string cleaned, null kept, anything else not written. */
export function storableHealth(value: unknown): string | null | undefined {
  if (typeof value === "string") return cleanText(value);
  return value === null ? null : undefined;
}
