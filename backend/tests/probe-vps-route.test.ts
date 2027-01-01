import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

// dns.lookup is consulted by `assertHostAllowedForNonAdmin` for any
// public-literal or hostname input. Default it to "resolves to a
// public address" so the route lets non-admin probes through.
vi.mock("node:dns", () => ({
  promises: {
    lookup: vi.fn().mockResolvedValue([{ address: "203.0.113.4", family: 4 }]),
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
    TRUSTED_RELAY_SERVER_IDS: [] as string[],
  },
  allowedGitHubLogins: [],
}));

// Mock the SSH-facing probe so we can exercise the route layer without
// standing up a mock SSH server.
vi.mock("../src/services/probe-vps.js", async () => {
  const actual = await vi.importActual<typeof import("../src/services/probe-vps.js")>(
    "../src/services/probe-vps.js",
  );
  return {
    ...actual,
    probeVps: vi.fn(),
  };
});

// The routes that share the probe's budget open SSH through the executor.
vi.mock("../src/services/ssh-executor.js", async () => {
  const actual = await vi.importActual<typeof import("../src/services/ssh-executor.js")>(
    "../src/services/ssh-executor.js",
  );
  return { ...actual, executeSshCommand: vi.fn() };
});

import { probeVps } from "../src/services/probe-vps.js";
import { prisma } from "../src/lib/prisma.js";
import { activeInstalls } from "../src/services/active-installs.js";
import { serversRouter } from "../src/routes/servers.js";
import { executeSshCommand, SshError } from "../src/services/ssh-executor.js";
import { _resetProbeQuota } from "../src/services/probe-guard.js";
import { Hono } from "hono";

type ActorVars = {
  Variables: { userId?: string; isAdmin?: boolean; authType?: string };
};

function appFor(actor: { userId: string | null; isAdmin: boolean }) {
  const app = new Hono<ActorVars>();
  app.use("/*", async (c, next) => {
    if (actor.userId) c.set("userId", actor.userId);
    c.set("isAdmin", actor.isAdmin);
    await next();
  });
  app.route("/servers", serversRouter as unknown as Hono<ActorVars>);
  return app;
}

const validBody = {
  host: "1.2.3.4",
  sshUser: "root",
  sshPort: 22,
  sshPassword: "hunter2",
};

const asJson = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

describe("POST /servers/probe-vps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetProbeQuota();
  });

  it("rejects unauthenticated actor with 403", async () => {
    const res = await appFor({ userId: null, isAdmin: false }).request(
      "/servers/probe-vps",
      asJson(validBody),
    );
    expect(res.status).toBe(403);
    expect(probeVps).not.toHaveBeenCalled();
  });

  it("non-admin can probe a public host", async () => {
    vi.mocked(probeVps).mockResolvedValue({
      probe: {
        port80: { kind: "free" },
        port443: { kind: "free" },
        containers: [],
        networks: [],
        suggestedMode: "greenfield",
      },
    });
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/probe-vps",
      asJson(validBody),
    );
    expect(res.status).toBe(200);
    expect(probeVps).toHaveBeenCalledOnce();
    // a non-admin's host is resolved and classified again inside the SSH connection
    expect(vi.mocked(probeVps).mock.calls[0][0].guardTarget).toBe(true);
  });

  it("non-admin cannot probe a private RFC1918 host", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/probe-vps",
      asJson({ ...validBody, host: "10.0.0.5" }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("private_host");
    expect(probeVps).not.toHaveBeenCalled();
  });

  it("non-admin cannot probe loopback", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/probe-vps",
      asJson({ ...validBody, host: "127.0.0.1" }),
    );
    expect(res.status).toBe(400);
    expect(probeVps).not.toHaveBeenCalled();
  });

  it("admin can probe a private host (no host filter for admins)", async () => {
    vi.mocked(probeVps).mockResolvedValue({
      probe: {
        port80: { kind: "free" },
        port443: { kind: "free" },
        containers: [],
        networks: [],
        suggestedMode: "greenfield",
      },
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson({ ...validBody, host: "192.168.1.10" }),
    );
    expect(res.status).toBe(200);
    expect(probeVps).toHaveBeenCalledOnce();
    expect(vi.mocked(probeVps).mock.calls[0][0].guardTarget).toBe(false);
  });

  it("non-admin gets 429 after exceeding the per-actor probe rate limit", async () => {
    vi.mocked(probeVps).mockResolvedValue({
      probe: {
        port80: { kind: "free" },
        port443: { kind: "free" },
        containers: [],
        networks: [],
        suggestedMode: "greenfield",
      },
    });
    const app = appFor({ userId: "user-a", isAdmin: false });
    // 5 probes are allowed, the 6th must be rate-limited
    for (let i = 0; i < 5; i++) {
      const ok = await app.request("/servers/probe-vps", asJson(validBody));
      expect(ok.status).toBe(200);
    }
    const blocked = await app.request("/servers/probe-vps", asJson(validBody));
    expect(blocked.status).toBe(429);
    const body = (await blocked.json()) as { error: string };
    expect(body.error).toBe("rate_limited");
  });

  it("rejects non-JSON body with 400", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/servers/probe-vps", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not-json",
    });
    expect(res.status).toBe(400);
    expect(probeVps).not.toHaveBeenCalled();
  });

  it("rejects missing credentials with 400", async () => {
    const { sshPassword: _pw, ...bodyNoAuth } = validBody;
    void _pw;
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson(bodyNoAuth),
    );
    expect(res.status).toBe(400);
    expect(probeVps).not.toHaveBeenCalled();
  });

  it("rejects when both password and privateKey are provided", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson({ ...validBody, sshPrivateKey: "-----BEGIN..." }),
    );
    expect(res.status).toBe(400);
  });

  it("maps SSH auth failure to 502 with kind=auth_failed", async () => {
    vi.mocked(probeVps).mockRejectedValue(new SshError("bad creds", "auth_failed"));
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson(validBody),
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("auth_failed");
  });

  it("maps timeout to kind=timeout", async () => {
    const err = new SshError("op timed out", "timeout");
    vi.mocked(probeVps).mockRejectedValue(err);
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson(validBody),
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("timeout");
  });

  it("maps an over-limit probe to 502 with kind=output_limit_exceeded", async () => {
    vi.mocked(probeVps).mockRejectedValue(
      new SshError("SSH output exceeded the limit of 262144 bytes", "output_limit_exceeded"),
    );
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson(validBody),
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("output_limit_exceeded");
    expect(body.message).toContain("262144");
  });

  it("returns 200 with probe + hostKeySha256 on success", async () => {
    vi.mocked(probeVps).mockResolvedValue({
      probe: {
        port80: { kind: "free" },
        port443: { kind: "free" },
        containers: [],
        networks: [],
        suggestedMode: "greenfield",
      },
      hostKeySha256: "abc123==",
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson(validBody),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      probe: { suggestedMode: string };
      hostKeySha256: string;
    };
    expect(body.probe.suggestedMode).toBe("greenfield");
    expect(body.hostKeySha256).toBe("abc123==");
  });

  it.each([
    { action: "server.probe-vps.success", fails: false },
    { action: "server.probe-vps.failed", fails: true },
  ])("$action names a host with a user and password part by the host alone", async ({ action, fails }) => {
    if (fails) vi.mocked(probeVps).mockRejectedValue(new Error("boom"));
    else {
      vi.mocked(probeVps).mockResolvedValue({
        probe: {
          port80: { kind: "free" },
          port443: { kind: "free" },
          containers: [],
          networks: [],
          suggestedMode: "greenfield",
        },
      });
    }
    await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson({ ...validBody, host: "root:secret-pw@1.2.3.4" }),
    );
    const entries = vi.mocked(prisma.auditLog.create).mock.calls.map((c) => [c[0].data.action, c[0].data.target]);
    expect(entries).toEqual([[action, "1.2.3.4"]]);
  });

  it("omits hostKeySha256 from the response when the probe didn't capture one", async () => {
    vi.mocked(probeVps).mockResolvedValue({
      probe: {
        port80: { kind: "free" },
        port443: { kind: "free" },
        containers: [],
        networks: [],
        suggestedMode: "greenfield",
      },
      // hostKeySha256 omitted — probe didn't receive a key callback
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/probe-vps",
      asJson(validBody),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect("hostKeySha256" in body).toBe(false);
  });

  // Contract pin for the join in the 400 branch (servers.ts, probe-vps):
  // zod issues are joined into the message with "; " and nothing else. This
  // body fails two independent checks (missing host, no ssh credential), so
  // changing the separator, or only the separator at this site, turns it red.
  it("joins the two validation issue messages with '; ' verbatim", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/servers/probe-vps", asJson({}));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "bad_request",
      message:
        "Invalid input: expected string, received undefined; exactly one of sshPassword or sshPrivateKey must be provided",
    });
  });
});

// One budget of 5 SSH attempts per 60 s for a non-admin, shared by the probe,
// first install, re-install and relay image update.
describe("shared SSH budget of non-admins", () => {
  const USER = { userId: "user-a", isAdmin: false };
  const ADMIN = { userId: null, isAdmin: true };
  const login = { sshUser: "root", sshPort: 22, sshPassword: "hunter2" };
  const installBody = { ...login, name: "new", host: "1.2.3.4" };
  const PROBE = { path: "/servers/probe-vps", body: validBody };
  const INSTALL = { path: "/servers/install-relay", body: installBody };
  const REINSTALL = { path: "/servers/srv-a/install-relay", body: login };
  const UPDATE = { path: "/servers/srv-a/update-relay-image", body: login };

  // No relayUrl: the image update then makes no health request.
  const serverRow = (overrides: Record<string, unknown> = {}) => ({
    id: "srv-a",
    userId: "user-a",
    name: "a",
    host: "1.2.3.4",
    relayUrl: null,
    relayToken: null,
    hostKeySha256: null,
    relayMode: null,
    relayDir: null,
    relayComposeFile: null,
    ...overrides,
  });
  // By id: the row under test. By host (first install): not registered yet.
  const rows = (row: ReturnType<typeof serverRow> | null, registered = false) => {
    vi.mocked(prisma.server.findUnique).mockImplementation((async () => row) as never);
    vi.mocked(prisma.server.findMany).mockResolvedValue((registered ? [serverRow()] : []) as never);
  };

  const send = async (
    target: { path: string; body: unknown },
    actor: { userId: string | null; isAdmin: boolean } = USER,
  ) => {
    const res = await appFor(actor).request(target.path, asJson(target.body));
    // Drain, so a streamed route has finished and released its lock.
    return { status: res.status, type: res.headers.get("content-type") ?? "", text: await res.text() };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    _resetProbeQuota();
    activeInstalls.clear();
    rows(serverRow());
    vi.mocked(prisma.server.create).mockResolvedValue(serverRow({ id: "srv-new" }) as never);
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      if (opts.command.includes("grep -qE")) return { exitCode: 1, finished: true };
      opts.onStdout?.("  URL:   https://relay.example.com");
      opts.onStdout?.("  Token: tok");
      return { exitCode: 0, finished: true };
    });
    vi.mocked(probeVps).mockResolvedValue({
      probe: {
        port80: { kind: "free" },
        port443: { kind: "free" },
        containers: [],
        networks: [],
        suggestedMode: "greenfield",
      },
    });
  });

  it("5 requests across the four routes use it up; then each route answers 429 and opens no SSH", async () => {
    for (const target of [INSTALL, REINSTALL, UPDATE, PROBE, INSTALL]) {
      expect((await send(target)).status).toBe(200);
    }
    vi.mocked(executeSshCommand).mockClear();
    vi.mocked(probeVps).mockClear();
    for (const target of [PROBE, INSTALL, REINSTALL, UPDATE]) {
      const res = await send(target);
      expect(res.status).toBe(429);
      expect(res.type).toContain("application/json");
      expect(JSON.parse(res.text)).toMatchObject({ error: "rate_limited" });
    }
    expect(executeSshCommand).not.toHaveBeenCalled();
    expect(probeVps).not.toHaveBeenCalled();
    expect(activeInstalls.size).toBe(0);
  });

  const device = (host: string) =>
    void vi.mocked(prisma.server.findMany).mockResolvedValue([{ host, relayRole: "metrics" }] as never);
  const probeOf = (host: string) => ({ ...PROBE, body: { ...validBody, host } });

  it.each([
    { name: "as stored", stored: "box.example.com", typed: "box.example.com", status: 409 },
    { name: "stored with other case and a trailing dot", stored: "Box.Example.COM.", typed: "box.example.com", status: 409 },
    { name: "typed with other case and a trailing dot", stored: "box.example.com", typed: "BOX.example.com.", status: 409 },
    { name: "a device on another host", stored: "box.example.org", typed: "box.example.com", status: 200 },
  ])("a probe of a device's host is refused before SSH: $name", async ({ stored, typed, status }) => {
    device(stored);
    expect((await send(probeOf(typed), ADMIN)).status).toBe(status);
    expect(probeVps).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it("looks for a device only after the private-host check and the SSH budget of a non-admin", async () => {
    device("10.0.0.5");
    expect((await send(probeOf("10.0.0.5"))).status).toBe(400);
    device("1.2.3.4");
    for (let i = 0; i < 5; i++) expect((await send(probeOf("1.2.3.4"))).status).toBe(409);
    expect((await send(probeOf("1.2.3.4"))).status).toBe(429);
  });

  it.each([INSTALL, REINSTALL, UPDATE])("admins are not limited on $path", async (target) => {
    for (let i = 0; i < 7; i++) expect((await send(target, ADMIN)).status).toBe(200);
  });

  const lock = (key: string) => () => void activeInstalls.add(key);
  const badBody = (target: { path: string }) => ({ path: target.path, body: {} });
  it.each([
    { name: "install, validation", refused: badBody(INSTALL), status: 400, then: INSTALL },
    { name: "install, private host", refused: { ...INSTALL, body: { ...installBody, host: "10.0.0.5" } }, status: 400, then: INSTALL },
    { name: "install, host already registered", refused: INSTALL, status: 409, then: INSTALL, setup: () => void rows(null, true) },
    { name: "install, actor lock", refused: INSTALL, status: 429, then: INSTALL, setup: lock("user-a") },
    { name: "re-install, validation", refused: badBody(REINSTALL), status: 400, then: REINSTALL },
    { name: "re-install, ownership", refused: REINSTALL, status: 404, then: REINSTALL, setup: () => void rows(serverRow({ userId: "user-b" })) },
    { name: "re-install, target", refused: REINSTALL, status: 400, then: REINSTALL, setup: () => void rows(serverRow({ host: "10.0.0.5" })) },
    { name: "re-install, server lock", refused: REINSTALL, status: 429, then: REINSTALL, setup: lock("update-image:srv-a") },
    { name: "re-install, actor lock", refused: REINSTALL, status: 429, then: REINSTALL, setup: lock("reinstall-actor:user-a") },
    { name: "update, validation", refused: badBody(UPDATE), status: 400, then: UPDATE },
    { name: "update, ownership", refused: UPDATE, status: 404, then: UPDATE, setup: () => void rows(serverRow({ userId: "user-b" })) },
    { name: "update, target", refused: UPDATE, status: 400, then: UPDATE, setup: () => void rows(serverRow({ host: "10.0.0.5" })) },
    { name: "update, server lock", refused: UPDATE, status: 429, then: UPDATE, setup: lock("reinstall:srv-a") },
    { name: "update, actor lock", refused: UPDATE, status: 429, then: UPDATE, setup: lock("update-image-actor:user-a") },
  ])("a refused request uses no budget: $name", async ({ refused, status, then, setup }) => {
    setup?.();
    for (let i = 0; i < 5; i++) expect((await send(refused)).status).toBe(status);
    activeInstalls.clear();
    rows(serverRow());
    for (let i = 0; i < 5; i++) expect((await send(then)).status).toBe(200);
  });
});
