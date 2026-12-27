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
  exitCode: number | undefined;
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
  let exitCode: number | undefined;
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error(`process.exit(${code})`);
  }) as never);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const mod = await import("../src/config/index.js");
    return {
      config: mod.config as Record<string, unknown>,
      exitCode,
      errors,
    };
  } catch {
    return { exitCode, errors };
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

describe("config PANEL_TOKEN: minimum length in production", () => {
  it("31 characters stop the start with exit code 1, naming the variable and the minimum, not the value", async () => {
    const { config, exitCode, errors } = await loadConfig({
      NODE_ENV: "production",
      ALLOWED_GITHUB_LOGINS: "alice",
      PANEL_TOKEN: SHORT,
    });
    expect(exitCode).toBe(1);
    expect(config).toBeUndefined();
    const printed = JSON.stringify(errors.mock.calls);
    expect(printed).toContain("PANEL_TOKEN must be at least 32 characters");
    expect(printed).not.toContain(SHORT);
  });

  it.each([
    { nodeEnv: "production", token: EXACT, label: "32 characters" },
    { nodeEnv: "production", token: "k".repeat(64), label: "64 characters" },
    { nodeEnv: "production", token: undefined, label: "an unset token" },
    { nodeEnv: "development", token: SHORT, label: "31 characters" },
    { nodeEnv: "test", token: SHORT, label: "31 characters" },
  ])("$nodeEnv starts with $label", async ({ nodeEnv, token }) => {
    const { config, exitCode } = await loadConfig({
      NODE_ENV: nodeEnv,
      ALLOWED_GITHUB_LOGINS: "alice",
      ...(token === undefined ? {} : { PANEL_TOKEN: token }),
    });
    expect(exitCode).toBeUndefined();
    expect(config).toMatchObject({ NODE_ENV: nodeEnv });
    expect(config?.PANEL_TOKEN).toBe(token);
  });
});
