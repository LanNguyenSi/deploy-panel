// Shared `limit` / `offset` parsing for the list routes. A present, non-empty
// value must be decimal digits only: anything else is an error for the route
// to answer 400 with, never a silent fallback to the default, so a mistyped
// page does not read the wrong rows. Absent or empty means the route's
// default. The limit is capped at the route's maximum; the offset is kept
// inside 32 bits.
export const MAX_OFFSET = 2147483647;

const DIGITS_ONLY = /^[0-9]+$/;

export type Pagination = { limit: number; offset: number };
export type PaginationResult = Pagination | { error: string };

function parseValue(
  name: "limit" | "offset",
  raw: string | undefined,
  defaultValue: number,
): { value: number } | { error: string } {
  if (raw === undefined || raw === "") return { value: defaultValue };
  if (!DIGITS_ONLY.test(raw)) {
    return { error: `Invalid ${name}: must be a non-negative integer` };
  }
  return { value: Number(raw) };
}

export function parsePagination(
  raw: { limit?: string; offset?: string },
  options: { defaultLimit: number; maxLimit: number },
): PaginationResult {
  const limit = parseValue("limit", raw.limit, options.defaultLimit);
  if ("error" in limit) return limit;
  const offset = parseValue("offset", raw.offset, 0);
  if ("error" in offset) return offset;
  if (offset.value > MAX_OFFSET) {
    return { error: `Invalid offset: must be a non-negative integer no greater than ${MAX_OFFSET}` };
  }
  return { limit: Math.min(limit.value, options.maxLimit), offset: offset.value };
}
