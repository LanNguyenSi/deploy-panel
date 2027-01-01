import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * NTFY_URL, NTFY_TOPIC and NTFY_TOKEN at startup. A set URL, topic or token
 * that cannot be used stops the start with a message that names the variable and
 * never a value; in production a token needs an https URL. Unset and empty are
 * the same (compose forwards an unset variable as ""), and no combination of
 * missing ones stops the start.
 *
 * A new file, like the other config guards: config/index.ts validates at import
 * time, so each case re-imports it with its own environment and a stubbed
 * process.exit.
 */

const ENV_KEYS = [
  "NODE_ENV",
  "PANEL_TOKEN",
  "ALLOWED_GITHUB_LOGINS",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "BACKEND_URL",
  "NTFY_URL",
  "NTFY_TOPIC",
  "NTFY_TOKEN",
];

async function loadConfig(env: Record<string, string>) {
  vi.resetModules();
  const saved = { ...process.env };
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, { ALLOWED_GITHUB_LOGINS: "alice" }, env);
  let exitCode: number | undefined;
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error(`process.exit(${code})`);
  }) as never);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let config: Record<string, unknown> | undefined;
  try {
    config = (await import("../src/config/index.js")).config;
  } catch {
    // The stubbed process.exit.
  } finally {
    exit.mockRestore();
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, saved);
  }
  return { config, exitCode, printed: JSON.stringify(errors.mock.calls) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

const URL_HTTPS = "https://ntfy.example.test";
const URL_HTTP = "http://ntfy.example.test";
const TOKEN = "tk_value_0123456789";

describe("config: the ntfy settings", () => {
  it.each<{ name: string; env: Record<string, string> }>([
    { name: "nothing set", env: {} },
    { name: "the longest topic ntfy takes", env: { NTFY_URL: URL_HTTPS, NTFY_TOPIC: `Alerts_1-${"a".repeat(55)}` } },
    { name: "all empty", env: { NODE_ENV: "production", NTFY_URL: "", NTFY_TOPIC: "", NTFY_TOKEN: "" } },
    { name: "a URL without a topic", env: { NODE_ENV: "production", NTFY_URL: URL_HTTPS } },
    { name: "a topic without a URL", env: { NODE_ENV: "production", NTFY_TOPIC: "alerts" } },
    { name: "a token without a URL", env: { NODE_ENV: "production", NTFY_TOKEN: TOKEN } },
    {
      name: "a token and an https URL in production",
      env: { NODE_ENV: "production", NTFY_URL: "HTTPS://ntfy.example.test/base", NTFY_TOPIC: "alerts", NTFY_TOKEN: TOKEN },
    },
    {
      name: "an http URL without a token in production",
      env: { NODE_ENV: "production", NTFY_URL: URL_HTTP, NTFY_TOPIC: "alerts" },
    },
    {
      name: "a token and an http URL outside production",
      env: { NODE_ENV: "development", NTFY_URL: URL_HTTP, NTFY_TOPIC: "alerts", NTFY_TOKEN: TOKEN },
    },
  ])("starts with $name", async ({ env }) => {
    const { config, exitCode } = await loadConfig(env);
    expect(exitCode).toBeUndefined();
    expect(config).toMatchObject({
      NTFY_URL: env.NTFY_URL ?? "",
      NTFY_TOPIC: env.NTFY_TOPIC ?? "",
      NTFY_TOKEN: env.NTFY_TOKEN ?? "",
    });
  });

  it.each<{ name: string; env: Record<string, string>; names: string; hidden: string }>([
    {
      name: "a token and an http URL in production",
      env: { NODE_ENV: "production", NTFY_URL: URL_HTTP, NTFY_TOPIC: "alerts", NTFY_TOKEN: TOKEN },
      names: "NTFY_URL must be an https URL when NTFY_TOKEN is set",
      hidden: "ntfy.example.test",
    },
    {
      name: "a token and an http URL in production without a topic",
      env: { NODE_ENV: "production", NTFY_URL: URL_HTTP, NTFY_TOKEN: TOKEN },
      names: "NTFY_URL must be an https URL when NTFY_TOKEN is set",
      hidden: "ntfy.example.test",
    },
    { name: "a URL that is none", env: { NTFY_URL: "ntfy.example.test" }, names: "NTFY_URL", hidden: "ntfy.example.test" },
    { name: "another scheme", env: { NTFY_URL: "ftp://ntfy.example.test" }, names: "NTFY_URL", hidden: "ntfy.example.test" },
    { name: "a user name in the URL", env: { NTFY_URL: "https://someone@ntfy.example.test" }, names: "NTFY_URL", hidden: "someone" },
    { name: "a password in the URL", env: { NTFY_URL: "https://:hunter2@ntfy.example.test" }, names: "NTFY_URL", hidden: "hunter2" },
    { name: "a token with a space", env: { NTFY_TOKEN: "tk_one two" }, names: "NTFY_TOKEN", hidden: "tk_one" },
    { name: "a topic with a slash", env: { NTFY_TOPIC: "team/alerts" }, names: "NTFY_TOPIC", hidden: "team" },
    { name: "a topic with a line break", env: { NTFY_TOPIC: "alerts\n" }, names: "NTFY_TOPIC", hidden: "alerts" },
    { name: "a topic beyond ASCII", env: { NTFY_TOPIC: "warnungen_ü" }, names: "NTFY_TOPIC", hidden: "warnungen" },
    { name: "a topic of 65 characters", env: { NTFY_TOPIC: "q".repeat(65) }, names: "NTFY_TOPIC", hidden: "qqqq" },
    { name: "a token with a line break", env: { NTFY_TOKEN: "tk_one\ntwo" }, names: "NTFY_TOKEN", hidden: "tk_one" },
    { name: "a token beyond ASCII", env: { NTFY_TOKEN: "tk_oné" }, names: "NTFY_TOKEN", hidden: "tk_on" },
  ])("stops the start for $name, naming the variable and no value", async ({ env, names, hidden }) => {
    const { config, exitCode, printed } = await loadConfig(env);
    expect(exitCode).toBe(1);
    expect(config).toBeUndefined();
    expect(printed).toContain(names);
    expect(printed).not.toContain(hidden);
    expect(printed).not.toContain(TOKEN);
  });
});
