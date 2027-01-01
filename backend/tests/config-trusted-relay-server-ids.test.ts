import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * TRUSTED_RELAY_SERVER_IDS and ALERT_SERVER_IDS are comma-separated lists of
 * server ids, parsed once at import time into a trimmed array without empty
 * entries. Unset and empty both mean "no server is listed".
 */
type ListName = "TRUSTED_RELAY_SERVER_IDS" | "ALERT_SERVER_IDS";

async function loadList(name: ListName, value: string | undefined) {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("NODE_ENV", "test");
  if (value === undefined) delete process.env[name];
  else vi.stubEnv(name, value);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const mod = await import("../src/config/index.js");
  return mod.config[name];
}

describe.each<ListName>(["TRUSTED_RELAY_SERVER_IDS", "ALERT_SERVER_IDS"])("config: %s", (name) => {
  const original = process.env[name];
  const loadConfig = (value: string | undefined) => loadList(name, value);

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  });

  it("is an empty list when absent", async () => {
    expect(await loadConfig(undefined)).toEqual([]);
  });

  it("is an empty list when set to the empty string", async () => {
    expect(await loadConfig("")).toEqual([]);
  });

  it("is an empty list for only spaces and commas", async () => {
    expect(await loadConfig(" , ,, ")).toEqual([]);
  });

  it("parses a single id", async () => {
    expect(await loadConfig("srv-a")).toEqual(["srv-a"]);
  });

  it("parses several ids, trimming spaces and dropping empty entries", async () => {
    expect(await loadConfig(" srv-a , srv-b,,srv-c ,")).toEqual(["srv-a", "srv-b", "srv-c"]);
  });

  it("keeps the case of an id (ids are opaque, not logins)", async () => {
    expect(await loadConfig("Srv-A")).toEqual(["Srv-A"]);
  });
});
