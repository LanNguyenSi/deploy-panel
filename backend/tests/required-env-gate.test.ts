import { describe, expect, it, vi, beforeEach } from "vitest";

// prisma is only pulled in by the real relay.js (kept below); stub it so the
// real module loads without a generated client or a database.
vi.mock("../src/lib/prisma.js", () => ({
  prisma: { server: { findUnique: vi.fn() } },
}));

// relayRequest is the only thing stubbed: RelayError and the 409 helper come
// from the real module, so the gate's unreadable-env decision is exercised
// against the real recognition logic.
vi.mock("../src/lib/relay.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/relay.js")>();
  return {
    ...actual,
    relayRequest: vi.fn(),
  };
});

vi.mock("../src/lib/app-secrets.js", () => ({
  listAppSecretKeys: vi.fn(),
  listUndecryptableAppSecretKeys: vi.fn().mockResolvedValue([]),
}));

import { relayRequest, RelayError } from "../src/lib/relay.js";
import { listAppSecretKeys, listUndecryptableAppSecretKeys } from "../src/lib/app-secrets.js";
import { computeMissingRequiredKeys, evaluateRequiredEnv } from "../src/lib/required-env-gate.js";
import { ConnectDeniedError } from "../src/lib/connect-guard.js";

const mRelay = relayRequest as unknown as ReturnType<typeof vi.fn>;
const mSecretKeys = listAppSecretKeys as unknown as ReturnType<typeof vi.fn>;
const mUndecryptable = listUndecryptableAppSecretKeys as unknown as ReturnType<typeof vi.fn>;

/** The guarded transport's refusal shape: a "fetch failed" TypeError carrying the denial in `cause`. */
const denied = (reason: ConnectDeniedError["reason"], causeMessage = "denied") =>
  new TypeError("fetch failed", { cause: new ConnectDeniedError(reason, causeMessage) });

const econrefused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

describe("computeMissingRequiredKeys", () => {
  it("flags a key absent from the resolved map", () => {
    const resolved = new Map([["A", "1"]]);
    expect(computeMissingRequiredKeys(["A", "B"], resolved)).toEqual(["B"]);
  });

  it("flags a key present but blank/whitespace-only as missing (the real incident shape)", () => {
    const resolved = new Map([["METRICS_API_TOKEN", "   "]]);
    expect(computeMissingRequiredKeys(["METRICS_API_TOKEN"], resolved)).toEqual(["METRICS_API_TOKEN"]);
  });

  it("resolves a key with a real non-empty value", () => {
    const resolved = new Map([["METRICS_API_TOKEN", "abc123"]]);
    expect(computeMissingRequiredKeys(["METRICS_API_TOKEN"], resolved)).toEqual([]);
  });
});

describe("evaluateRequiredEnv", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads the relay env but no key list, and reports no check, when the app declares no required keys", async () => {
    mRelay.mockResolvedValue({ entries: [{ key: "UNRELATED", value: "x" }] });

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: [],
    });
    expect(result).toEqual({ requiredKeys: [], missing: [], check: null, secretsCheck: null });
    expect(mSecretKeys).not.toHaveBeenCalled();
    expect(mRelay).toHaveBeenCalledTimes(1);
    expect(mRelay.mock.calls[0][0].path).toBe("/api/apps/thd/env");
  });

  it("passes when the relay's current .env already has the required key non-empty", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    mRelay.mockResolvedValue({ entries: [{ key: "METRICS_API_TOKEN", value: "abc123" }] });

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.missing).toEqual([]);
    expect(result.check).toMatchObject({ name: "required-env", passed: true });
  });

  it("fails (hard) when the required key resolves empty in the relay's .env and no panel secret covers it", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    mRelay.mockResolvedValue({ entries: [{ key: "METRICS_API_TOKEN", value: "" }] });

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.missing).toEqual(["METRICS_API_TOKEN"]);
    expect(result.check).toMatchObject({ passed: false });
    expect(result.check?.message).toContain("METRICS_API_TOKEN");
  });

  it("counts a panel-managed secret's mere presence as resolved without ever decrypting it", async () => {
    mSecretKeys.mockResolvedValue(new Set(["METRICS_API_TOKEN"]));
    mRelay.mockResolvedValue({ entries: [] }); // relay .env is empty (e.g. wiped by git clean)

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.missing).toEqual([]);
    expect(result.check).toMatchObject({ passed: true });
  });

  it("degrades gracefully (secret-presence only) when the relay call fails with a RelayError", async () => {
    mSecretKeys.mockResolvedValue(new Set(["METRICS_API_TOKEN"]));
    mRelay.mockRejectedValue(new RelayError("Relay unreachable", 500));

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.missing).toEqual([]);
  });

  it("rethrows a non-RelayError from the relay call", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    mRelay.mockRejectedValue(new Error("boom"));

    await expect(
      evaluateRequiredEnv({ serverId: "srv-a", appId: "app-1", appName: "thd", requiredKeys: ["X"] }),
    ).rejects.toThrow("boom");
  });

  it.each([
    ["literal", "the relay address is a private or loopback address", true],
    ["resolved_private", "the relay name resolves to a private or loopback address", true],
    ["lookup_failed", "the relay name could not be resolved", false],
  ] as const)("a connect-guard refusal (%s) fails the check, reports no key missing, and names no address or secret", async (reason, detailText, allowListAdvice) => {
    mSecretKeys.mockResolvedValue(new Set(["METRICS_API_TOKEN"]));
    mRelay.mockRejectedValue(
      denied(reason, "lookup failed: 10.9.8.7 http://127.0.0.1:8222/ secret-value-9f1c"),
    );

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.missing).toEqual([]);
    expect(result.check).toMatchObject({ name: "required-env", passed: false });
    expect(result.check?.message).toContain("refused the connection for the .env read");
    expect(result.check?.message).toContain("A deploy will be refused too.");
    expect(result.check?.message).toContain(detailText);
    expect(result.check?.message).toContain(allowListAdvice ? "TRUSTED_RELAY_SERVER_IDS" : "retry");
    if (allowListAdvice) expect(result.check?.message).toContain("Use a public relay address");
    if (!allowListAdvice) {
      expect(result.check?.message).not.toContain("TRUSTED_RELAY_SERVER_IDS");
      expect(result.check?.message).not.toContain("Use a public relay address");
    }
    for (const leaked of ["10.9.8.7", "127.0.0.1", "secret-value-9f1c", "Missing required env key(s)"]) {
      expect(result.check?.message).not.toContain(leaked);
    }
  });

  it("a connect-guard refusal keeps the app-secrets check next to it", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    mUndecryptable.mockResolvedValue(["DB_PASSWORD"]);
    mRelay.mockRejectedValue(denied("literal"));

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.missing).toEqual([]);
    expect(result.check).toMatchObject({ name: "required-env", passed: false });
    expect(result.secretsCheck).toMatchObject({ name: "app-secrets", passed: false });
    expect(result.secretsCheck?.message).toContain("DB_PASSWORD");
  });

  it("a plain transport failure (ECONNREFUSED, no denial in cause) still throws with keys", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    mRelay.mockRejectedValue(econrefused());

    await expect(
      evaluateRequiredEnv({ serverId: "srv-a", appId: "app-1", appName: "thd", requiredKeys: ["X"] }),
    ).rejects.toThrow("fetch failed");
  });

  it("a relay 409 (env unreadable, e.g. a symlinked .env) fails the check with the relay's message, never as missing keys", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    const body = JSON.stringify({ error: "env_unreadable", message: "/opt/app/.env is a symlink, not a regular file" });
    mRelay.mockRejectedValue(new RelayError(`Relay error (409): ${body}`, 409, body));

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.check).toMatchObject({ name: "required-env", passed: false });
    expect(result.check?.message).toContain("unreadable");
    expect(result.check?.message).toContain("symlink");
    expect(result.check?.message).not.toContain("Missing required env key(s)");
    // `missing` lists keys confirmed to resolve empty; nothing was confirmed here.
    expect(result.missing).toEqual([]);
  });

  it("a 409 whose body carries no message field still names the unreadable env with the raw body text", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    mRelay.mockRejectedValue(new RelayError("Relay error (409): env file is not a regular file", 409, "env file is not a regular file"));

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.check?.passed).toBe(false);
    expect(result.check?.message).toContain("env file is not a regular file");
  });

  it("a 409 message longer than 300 characters is bounded", async () => {
    mSecretKeys.mockResolvedValue(new Set());
    const long = "x".repeat(500);
    mRelay.mockRejectedValue(new RelayError(`Relay error (409): ${long}`, 409, long));

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.check?.message).toContain("x".repeat(300));
    expect(result.check?.message).not.toContain("x".repeat(301));
  });

  it("a panel-raised (local) RelayError carrying a 409 keeps the degrade path, not the unreadable message", async () => {
    mSecretKeys.mockResolvedValue(new Set(["METRICS_API_TOKEN"]));
    mRelay.mockRejectedValue(RelayError.local("Server not found", 409));

    const result = await evaluateRequiredEnv({
      serverId: "srv-a",
      appId: "app-1",
      appName: "thd",
      requiredKeys: ["METRICS_API_TOKEN"],
    });

    expect(result.missing).toEqual([]);
    expect(result.check).toMatchObject({ passed: true });
  });

  it("degrades to panel secrets only (unchanged) for other relay 4xx/5xx RelayErrors (404, 502)", async () => {
    for (const [status, text] of [[404, "unknown app"], [502, "bad gateway"]] as const) {
      mSecretKeys.mockResolvedValue(new Set(["METRICS_API_TOKEN"]));
      mRelay.mockRejectedValue(new RelayError(`Relay error (${status}): ${text}`, status, text));

      const result = await evaluateRequiredEnv({
        serverId: "srv-a",
        appId: "app-1",
        appName: "thd",
        requiredKeys: ["METRICS_API_TOKEN"],
      });

      expect(result.missing).toEqual([]);
      expect(result.check).toMatchObject({ passed: true });
    }
  });
});

// An app with no required keys still gets the relay's `.env` read, because the
// deploy always reads that file and is blocked when the relay refuses it with a
// 409. The only thing this read can report is that refusal; every other outcome
// must leave the preflight answer untouched (no check) and must never turn it
// into an error.
describe("evaluateRequiredEnv for an app without required keys", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mUndecryptable.mockResolvedValue([]);
  });

  const run = () => evaluateRequiredEnv({ serverId: "srv-a", appId: "app-1", appName: "thd", requiredKeys: [] });

  it("adds no check when the env reads fine or the relay reports no file", async () => {
    for (const resolved of [{ entries: [{ key: "A", value: "1" }] }, { entries: [] }, {}, undefined]) {
      mRelay.mockResolvedValue(resolved);
      const result = await run();
      expect(result).toEqual({ requiredKeys: [], missing: [], check: null, secretsCheck: null });
      expect(mSecretKeys).not.toHaveBeenCalled();
    }
  });

  it("reports the relay 409 refusal as a failing required-env check with the relay's reason", async () => {
    const body = JSON.stringify({ error: "env_unreadable", message: "/opt/app/.env is a symlink, not a regular file" });
    mRelay.mockRejectedValue(new RelayError(`Relay error (409): ${body}`, 409, body));

    const result = await run();
    expect(result.missing).toEqual([]);
    expect(result.check).toMatchObject({ name: "required-env", passed: false });
    expect(result.check?.message).toContain("Env file unreadable on the relay");
    expect(result.check?.message).toContain("symlink");
  });

  // The full reason table lives with required keys above; this path only
  // needs one refusal to prove a refused read is a check, never null.
  it("a connect-guard refusal (literal) is a failing required-env check, never null", async () => {
    mRelay.mockRejectedValue(denied("literal", "lookup failed: 10.9.8.7 http://127.0.0.1:8222/ secret-value-9f1c"));

    const result = await run();

    expect(result.missing).toEqual([]);
    expect(result.check).toMatchObject({ name: "required-env", passed: false });
    expect(result.check?.message).toContain("refused the connection for the .env read");
    expect(result.check?.message).toContain("A deploy will be refused too.");
    expect(result.check?.message).toContain("the relay address is a private or loopback address");
    expect(result.check?.message).toContain("Use a public relay address");
    expect(result.check?.message).toContain("TRUSTED_RELAY_SERVER_IDS");
    for (const leaked of ["10.9.8.7", "127.0.0.1", "secret-value-9f1c"]) {
      expect(result.check?.message).not.toContain(leaked);
    }
  });

  it("a connect-guard refusal keeps the app-secrets check next to it, without required keys", async () => {
    mUndecryptable.mockResolvedValue(["DB_PASSWORD"]);
    mRelay.mockRejectedValue(denied("resolved_private"));

    const result = await run();

    expect(result.check).toMatchObject({ name: "required-env", passed: false });
    expect(result.secretsCheck).toMatchObject({ name: "app-secrets", passed: false });
    expect(result.secretsCheck?.message).toContain("DB_PASSWORD");
  });

  it("adds no check and does not throw for any other failure of the env read", async () => {
    for (const err of [
      new RelayError("Relay error (404): unknown app", 404, "unknown app"),
      new RelayError("Relay error (502): bad gateway", 502, "bad gateway"),
      RelayError.local("Server not found", 409),
      new Error("network down"),
      econrefused(),
      new TypeError("fetch failed"),
      Object.assign(new Error("relay token could not be decrypted"), { name: "RelayTokenError" }),
    ]) {
      mRelay.mockRejectedValue(err);
      await expect(run()).resolves.toEqual({ requiredKeys: [], missing: [], check: null, secretsCheck: null });
    }
  });
});

