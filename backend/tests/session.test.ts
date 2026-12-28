import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    session: {
      create: vi.fn(),
      findUnique: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
  },
}));

import { prisma } from "../src/lib/prisma.js";
import {
  generateSessionToken,
  hashSessionToken,
  createSession,
  validateSession,
  deleteSession,
  buildUserSessionCookie,
  buildClearUserSessionCookie,
  readUserSessionCookie,
} from "../src/lib/session.js";
import { cookieValues } from "../src/lib/session-cookie-names.js";

const mSession = prisma.session as unknown as {
  create: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  deleteMany: ReturnType<typeof vi.fn>;
};

// ── Pure functions ────────────────────────────────────────────────────────────

describe("hashSessionToken — deterministic SHA-256", () => {
  it("returns a 64-char lowercase hex string", () => {
    const hash = hashSessionToken("some-token");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("same input always produces the same hash", () => {
    const token = "stable-input";
    expect(hashSessionToken(token)).toBe(hashSessionToken(token));
  });

  it("different inputs produce different hashes", () => {
    expect(hashSessionToken("token-a")).not.toBe(hashSessionToken("token-b"));
  });
});

describe("generateSessionToken — random 64-hex token", () => {
  it("returns a 64-char lowercase hex string", () => {
    const tok = generateSessionToken();
    expect(tok).toMatch(/^[0-9a-f]{64}$/);
  });

  it("successive calls produce unique tokens", () => {
    const a = generateSessionToken();
    const b = generateSessionToken();
    expect(a).not.toBe(b);
  });
});

describe("buildUserSessionCookie — Set-Cookie header value", () => {
  it("includes HttpOnly, SameSite=Lax, Max-Age=2592000, Path=/ for a 30-day session", () => {
    const cookie = buildUserSessionCookie("tok123", true);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Max-Age=2592000");
    expect(cookie).toContain("Path=/");
  });

  it("includes Secure when secure=true", () => {
    const cookie = buildUserSessionCookie("tok123", true);
    expect(cookie).toContain("Secure");
  });

  it("omits Secure when secure=false", () => {
    const cookie = buildUserSessionCookie("tok123", false);
    expect(cookie).not.toContain("Secure");
  });

  it("encodes the token in the cookie value", () => {
    const token = "abc123";
    const cookie = buildUserSessionCookie(token, false);
    expect(cookie).toContain(`user_session=${encodeURIComponent(token)}`);
  });
});

describe("buildClearUserSessionCookie", () => {
  it("sets Max-Age=0 to expire the cookie immediately", () => {
    const cookie = buildClearUserSessionCookie(false);
    expect(cookie).toContain("Max-Age=0");
  });

  it("includes the cookie name so the browser overwrites the existing one", () => {
    const cookie = buildClearUserSessionCookie(false);
    expect(cookie).toContain("user_session=");
  });
});

describe("readUserSessionCookie", () => {
  it("extracts the token from a Cookie header", () => {
    const token = readUserSessionCookie("user_session=mytoken123", false);
    expect(token).toBe("mytoken123");
  });

  it("extracts the token when other cookies are present", () => {
    const token = readUserSessionCookie("other=foo; user_session=mytoken456; bar=baz", false);
    expect(token).toBe("mytoken456");
  });

  it("returns null when the cookie is absent", () => {
    expect(readUserSessionCookie("other=cookie", false)).toBeNull();
  });

  it("returns null when the header is undefined", () => {
    expect(readUserSessionCookie(undefined, false)).toBeNull();
  });

  it("returns null when the header is null", () => {
    expect(readUserSessionCookie(null, false)).toBeNull();
  });
});

// ── cookieValues: the reader of the Cookie header ─────────────────────────────

// Which character, how many of them, where in a pair and in which pair: too many
// combinations to drive through the routes one by one, so they are a table here.
describe("cookieValues", () => {
  const NAME = "__Host-user_session";

  const runsOf = (characters: [string, string][]): [string, string][] =>
    characters.flatMap(([label, character]) =>
      [1, 2, 3].map((length): [string, string] => [`${length} x ${label}`, character.repeat(length)]),
    );
  const SPACE_AND_TAB_RUNS: [string, string][] = [
    ...runsOf([
      ["space", " "],
      ["tab", "\t"],
    ]),
    ["a mixed run of spaces and tabs", " \t \t"],
  ];
  const OTHER_RUNS = runsOf([
    ["no-break space", "\u00a0"],
    ["vertical tab", "\u000b"],
    ["form feed", "\u000c"],
  ]);

  // Each place: the pair with the run in it, the values it gives when the run is
  // spaces and tabs, and the values it gives when it is any other character.
  type Values = (run: string) => string[];
  const PLACES: [string, (run: string) => string, Values, Values][] = [
    ["before the name", (run) => `${run}${NAME}=v1`, () => ["v1"], () => []],
    ["after the value", (run) => `${NAME}=v1${run}`, () => ["v1"], (run) => [`v1${run}`]],
    ["on both sides", (run) => `${run}${NAME}=v1${run}`, () => ["v1"], () => []],
    ["between the name and =", (run) => `${NAME}${run}=v1`, () => [], () => []],
    ["between = and the value", (run) => `${NAME}=${run}v1`, (run) => [`${run}v1`], (run) => [`${run}v1`]],
  ];

  // Separated by a bare ";", so that a row holds no white space but its run.
  const POSITIONS: [string, (pair: string) => string][] = [
    ["the only pair", (pair) => pair],
    ["the first pair", (pair) => `${pair};theme=dark`],
    ["a middle pair", (pair) => `theme=dark;${pair};lang=en`],
    ["the last pair", (pair) => `theme=dark;${pair}`],
  ];

  type Row = [label: string, header: string | null | undefined, values: string[]];
  const GRID = POSITIONS.flatMap(([position, header]): Row[] => [
    [`no run, ${position}`, header(`${NAME}=v1`), ["v1"]],
    ...PLACES.flatMap(([place, pair, ofSpaceAndTab, ofOther]): Row[] => {
      const rows = (runs: [string, string][], values: Values): Row[] =>
        runs.map(([label, run]) => [`${label} ${place}, ${position}`, header(pair(run)), values(run)]);
      return [...rows(SPACE_AND_TAB_RUNS, ofSpaceAndTab), ...rows(OTHER_RUNS, ofOther)];
    }),
  ]);

  const OTHER_HEADERS: Row[] = [
    ["an empty header", "", []],
    ["no header (undefined)", undefined, []],
    ["no header (null)", null, []],
    ["a pair without =", `theme=dark;${NAME}`, []],
    ["a pair that starts with =", `=${NAME}=v1`, []],
    ["the name inside another pair's value", `theme=${NAME}=v1`, []],
    ["a longer name that ends in the name", `x${NAME}=v1`, []],
    ["the name in lower case", `${NAME.toLowerCase()}=v1`, []],
    ["the name in upper case", `${NAME.toUpperCase()}=v1`, []],
    ["two pairs with the name, in header order", `${NAME}=v1; theme=dark; ${NAME}=v2`, ["v1", "v2"]],
    ["a pair behind a comma", `theme=dark,${NAME}=v1`, []],
    ["a pair behind a comma and a space", `theme=dark, ${NAME}=v1`, []],
    ["an empty value", `${NAME}=`, [""]],
    ["a value that contains =", `${NAME}=a=b`, ["a=b"]],
  ];

  // Far longer than any run of the grid, so that a bound on the scan shows.
  const LONG_RUN = " \t".repeat(8192);
  const VERBATIM: Row[] = [
    ["a run of 16384 spaces and tabs at both ends", `${LONG_RUN}${NAME}=v1${LONG_RUN}`, ["v1"]],
    ["a trailing ;", `${NAME}=v1;`, ["v1"]],
    ["a percent sequence", `${NAME}=a%20b%3Bc`, ["a%20b%3Bc"]],
    ["a quoted value", `${NAME}="v1"`, [`"v1"`]],
  ];

  it.each<Row>([...GRID, ...OTHER_HEADERS, ...VERBATIM])("%s", (_label, header, values) => {
    expect(cookieValues(header, NAME)).toEqual(values);
  });

  // The strip rule over every code unit: one loop that collects what differs,
  // not one row per unit.
  it("strips only spaces and tabs, for every code unit before the name and after the value", () => {
    const mismatches: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const unit = String.fromCharCode(code);
      const stripped = unit === " " || unit === "\t";
      // ";" separates pairs, so it leaves the pair on either side whole.
      const separates = unit === ";";
      const cases: [string, string, string[]][] = [
        ["before the name", `${unit}${NAME}=v1`, stripped || separates ? ["v1"] : []],
        ["after the value", `${NAME}=v1${unit}`, stripped || separates ? ["v1"] : [`v1${unit}`]],
      ];
      for (const [place, header, expected] of cases) {
        const values = cookieValues(header, NAME);
        if (JSON.stringify(values) !== JSON.stringify(expected)) {
          mismatches.push(`U+${code.toString(16).padStart(4, "0")} ${place}: ${JSON.stringify(values)}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});

// ── validateSession ───────────────────────────────────────────────────────────

describe("validateSession — auth-critical session lookup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the userId for a valid unexpired session", async () => {
    const rawToken = generateSessionToken();
    mSession.findUnique.mockResolvedValue({
      id: "sess-1",
      tokenHash: hashSessionToken(rawToken),
      userId: "user-a",
      expiresAt: new Date(Date.now() + 86400_000), // expires tomorrow
      createdAt: new Date(),
    });

    const userId = await validateSession(rawToken);
    expect(userId).toBe("user-a");
  });

  it("looks up by the HASHED token, never the raw token", async () => {
    const rawToken = "raw-plaintext-token";
    mSession.findUnique.mockResolvedValue(null);

    await validateSession(rawToken);

    expect(mSession.findUnique).toHaveBeenCalledOnce();
    const lookupArg = mSession.findUnique.mock.calls[0][0];
    expect(lookupArg.where.tokenHash).toBe(hashSessionToken(rawToken));
    // Raw token must never appear in the DB lookup
    expect(lookupArg.where.tokenHash).not.toBe(rawToken);
  });

  it("returns null when no session row exists", async () => {
    mSession.findUnique.mockResolvedValue(null);
    const result = await validateSession("nonexistent-token");
    expect(result).toBeNull();
  });

  it("returns null for an EXPIRED session (auth-critical expiry branch)", async () => {
    const rawToken = generateSessionToken();
    mSession.findUnique.mockResolvedValue({
      id: "sess-expired",
      tokenHash: hashSessionToken(rawToken),
      userId: "user-a",
      // expiresAt is in the past — this is the branch that must be asserted
      expiresAt: new Date(Date.now() - 1000),
      createdAt: new Date(),
    });

    const result = await validateSession(rawToken);
    expect(result).toBeNull();
  });

  it("returns null for an empty string token (fast-path guard)", async () => {
    const result = await validateSession("");
    expect(result).toBeNull();
    // Should not even attempt a DB lookup for empty tokens
    expect(mSession.findUnique).not.toHaveBeenCalled();
  });
});

// ── createSession ─────────────────────────────────────────────────────────────

describe("createSession — session creation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the HASH of the token, not the raw token", async () => {
    mSession.create.mockResolvedValue({});

    const { token } = await createSession("user-a");

    expect(mSession.create).toHaveBeenCalledOnce();
    const createData = mSession.create.mock.calls[0][0].data;
    // tokenHash must match the sha256 of the returned raw token
    expect(createData.tokenHash).toBe(hashSessionToken(token));
    // Raw token must NOT be stored directly
    expect(createData.tokenHash).not.toBe(token);
  });

  it("sets a ~30-day expiry (2592000 seconds)", async () => {
    mSession.create.mockResolvedValue({});

    const before = Date.now();
    const { expiresAt } = await createSession("user-a");
    const after = Date.now();

    const expectedMs = 30 * 24 * 60 * 60 * 1000;
    const delta = expiresAt.getTime() - before;
    expect(delta).toBeGreaterThanOrEqual(expectedMs - 1000);
    expect(delta).toBeLessThanOrEqual(expectedMs + (after - before) + 1000);
  });

  it("returns the raw (unhashed) token for the caller to set in the cookie", async () => {
    mSession.create.mockResolvedValue({});

    const { token } = await createSession("user-a");
    // Token must be 64-char hex (32 random bytes)
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    // The stored hash must differ from the returned token
    const storedHash = mSession.create.mock.calls[0][0].data.tokenHash;
    expect(storedHash).not.toBe(token);
  });
});

// ── deleteSession ─────────────────────────────────────────────────────────────

describe("deleteSession — session revocation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes by the hashed token", async () => {
    mSession.deleteMany.mockResolvedValue({ count: 1 });

    const rawToken = "token-to-delete";
    await deleteSession(rawToken);

    expect(mSession.deleteMany).toHaveBeenCalledOnce();
    const deleteArg = mSession.deleteMany.mock.calls[0][0];
    expect(deleteArg.where.tokenHash).toBe(hashSessionToken(rawToken));
  });

  it("no-ops silently for an empty token", async () => {
    await deleteSession("");
    expect(mSession.deleteMany).not.toHaveBeenCalled();
  });
});
