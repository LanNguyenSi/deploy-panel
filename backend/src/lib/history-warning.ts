// The same number of characters the output of a deploy step is cut at.
const HISTORY_WARNING_MAX_CHARS = 8000;

/**
 * The relay's `historyWarning` as it is stored and answered: a non-blank string
 * of at most HISTORY_WARNING_MAX_CHARS UTF-16 code units, else undefined. The
 * text is cut first and cleaned after: U+0000 and unpaired surrogates, sent by
 * the relay or left by the cut, are removed, because the database cannot store
 * them and the write that finishes a deploy or rollback must not fail on the
 * relay's text.
 *
 * Every writer of the column calls this (lib/stream-deploy.ts, routes/apps.ts,
 * routes/v1.ts). It has a module of its own so that it stays real where a test
 * replaces the stream module.
 */
export function keptHistoryWarning(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // With the `u` flag a surrogate pair is read as one code point, so the range
  // matches unpaired surrogates only.
  const text = value.slice(0, HISTORY_WARNING_MAX_CHARS).replace(/[\u0000\uD800-\uDFFF]/gu, "");
  return text.trim() === "" ? undefined : text;
}
