import { cleanText } from "./storable.js";

// The same number of characters the output of a deploy step is cut at.
const HISTORY_WARNING_MAX_CHARS = 8000;

/**
 * The relay's `historyWarning` as it is stored and answered: a non-blank string
 * of at most HISTORY_WARNING_MAX_CHARS UTF-16 code units, else undefined. The
 * text is cut first and cleaned after (lib/storable.ts), so that what the cut
 * leaves of a surrogate pair is removed too.
 *
 * Every writer of the column calls this (lib/stream-deploy.ts, routes/apps.ts,
 * routes/v1.ts). It has a module of its own so that it stays real where a test
 * replaces the stream module.
 */
export function keptHistoryWarning(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = cleanText(value.slice(0, HISTORY_WARNING_MAX_CHARS));
  return text.trim() === "" ? undefined : text;
}
