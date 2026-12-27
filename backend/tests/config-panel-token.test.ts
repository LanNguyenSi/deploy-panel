import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * PANEL_TOKEN minimum length. A set PANEL_TOKEN shorter than 32 characters
 * must stop a production start (NODE_ENV=production) with a message that names
 * PANEL_TOKEN and the minimum 32 and never the token value; 32 characters or
 * more starts. An unset token is unaffected (back-compat: the backend boots
 * and answers 500 on authenticated routes, which is not a startup check).
 * Outside production a short token still starts, so the schema min(1) value is
 * handed through unchanged.
 *
 * New file: no existing config test drives a production PANEL_TOKEN through
 * startup (config-session-secret runs NODE_ENV=test, config-formats-defaults
 * leaves the token unset), so neither catches a dropped or loosened bound.
 *
 * config/index.ts validates at import time, so each case re-imports the module
 * with a fresh env and a stubbed process.exit, mirroring
 * config-allowed-logins.test.ts. Production rows set ALLOWED_GITHUB_LOGINS so
 * the allowlist guard passes first and the token guard is what decides.
 */

const ENV_KEYS = [
  "PORT",
  "SESSION_SECRET",
  "CORS_ORIGINS",
  "FRONTEND_URL",
  "NODE_ENV",
  "PANEL_TOKEN",
  "ALLOWED_GITHUB_LOGINS",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "BACKEND_URL",
  "APP_SECRETS_KEY",
];

interface Loaded {
  config?: Record<string, unknown>;
  exitCalled: boolean;
  errors: { mock: { calls: unknown[][] } };
}

async function loadConfig(env: Record<string, string>): Promise<Loaded> {
  vi.resetModules();
  vi.unstubAllEnvs();
  const saved = { ...process.env };
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  Object.assign(process.env, env);
  let exitCalled = false;
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCalled = true;
    throw new Error(`process.exit(${code})`);
  }) as never);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const mod = await import("../src/config/index.js");
    return {
      config: mod.config as Record<string, unknown>,
      exitCalled,
      errors,
    };
  } catch {
    return { exitCalled, errors };
  } finally {
    exit.mockRestore();
    Object.keys(process.env).forEach((k) => {
      if (!(k in saved)) delete process.env[k];
    });
    Object.assign(process.env, saved);
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const SHORT = "k".repeat(31);
const EXACT = "k".repeat(32);
const LONG = "k".repeat(64);

describe("config PANEL_TOKEN: production refuses a set token below the minimum", () => {
  for (const [label, value] of [
    ["31 characters", SHORT],
    ["5 characters", "abc12"],
  ] as [string, string][]) {
    it(`NODE_ENV=production with ${label} exits, names PANEL_TOKEN and the minimum, not the value`, async () => {
      const { config, exitCalled, errors } = await loadConfig({
        NODE_ENV: "production",
        ALLOWED_GITHUB_LOGINS: "alice",
        PANEL_TOKEN: value,
      });
      expect(exitCalled).toBe(true);
      expect(config).toBeUndefined();
      const printed = JSON.stringify(errors.mock.calls);
      expect(printed).toContain("PANEL_TOKEN");
      expect(printed).toContain("at least 32 characters");
      expect(printed).not.toContain(value);
    });
  }
});

describe("config PANEL_TOKEN: production starts at the minimum or above", () => {
  for (const [label, value] of [
    ["32 characters (exactly the minimum)", EXACT],
    ["64 characters", LONG],
  ] as [string, string][]) {
    it(`NODE_ENV=production with ${label} starts and keeps the token`, async () => {
      const { config, exitCalled } = await loadConfig({
        NODE_ENV: "production",
        ALLOWED_GITHUB_LOGINS: "alice",
        PANEL_TOKEN: value,
      });
      expect(exitCalled).toBe(false);
      expect(config?.PANEL_TOKEN).toBe(value);
    });
  }

  it("NODE_ENV=production with the token unset starts with an undefined token (back-compat, no startup check)", async () => {
    const { config, exitCalled } = await loadConfig({
      NODE_ENV: "production",
      ALLOWED_GITHUB_LOGINS: "alice",
    });
    expect(exitCalled).toBe(false);
    expect(config?.PANEL_TOKEN).toBeUndefined();
  });
});

describe("config PANEL_TOKEN: outside production a short token starts unchanged", () => {
  for (const nodeEnv of ["development", "test"]) {
    for (const [label, value] of [
      ["5 characters", "short"],
      ["31 characters", SHORT],
    ] as [string, string][]) {
      it(`NODE_ENV=${nodeEnv} with ${label} starts and keeps the value`, async () => {
        const { config, exitCalled } = await loadConfig({ NODE_ENV: nodeEnv, PANEL_TOKEN: value });
        expect(exitCalled).toBe(false);
        expect(config?.NODE_ENV).toBe(nodeEnv);
        expect(config?.PANEL_TOKEN).toBe(value);
      });
    }
  }

  it("unset NODE_ENV (development default) with a short token starts", async () => {
    const { config, exitCalled } = await loadConfig({ PANEL_TOKEN: SHORT });
    expect(exitCalled).toBe(false);
    expect(config?.NODE_ENV).toBe("development");
    expect(config?.PANEL_TOKEN).toBe(SHORT);
  });
});
