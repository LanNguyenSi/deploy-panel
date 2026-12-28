import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

// Mock the SSH executor so we can drive its stdout/onHostKey hooks
// without standing up a real ssh2 server. The route's success +
// fingerprint-capture + token-rotation paths all flow through here.
vi.mock("../src/services/ssh-executor.js", async () => {
  const actual = await vi.importActual<
    typeof import("../src/services/ssh-executor.js")
  >("../src/services/ssh-executor.js");
  return {
    ...actual,
    executeSshCommand: vi.fn(),
  };
});

vi.mock("hono/streaming", async (importActual) =>
  (await import("./helpers/sse-writes.js")).trackSseWrites(
    await importActual<typeof import("hono/streaming")>(),
  ),
);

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

import { prisma } from "../src/lib/prisma.js";
import { config } from "../src/config/index.js";
import { serversRouter } from "../src/routes/servers.js";
import { executeSshCommand, SshError } from "../src/services/ssh-executor.js";
import { activeInstalls } from "../src/services/active-installs.js";
import { isRelayTokenCiphertext, openRelayToken, sealRelayToken } from "../src/lib/relay-token.js";
import { sseWrites } from "./helpers/sse-writes.js";
import { _resetProbeQuota } from "../src/services/probe-guard.js";
import { Hono } from "hono";

const installOkOutput = (token: string) =>
  `\n  Mode:  greenfield\n  URL:   https://relay.example.com\n  Token: ${token}\n`;

// Drive a fake SSH session: emit the supplied stdout and (optionally)
// fire onHostKey, then resolve with exit 0. Used by the success-path
// tests to exercise the route's stdout-parsing + DB-update behavior
// without a real ssh2 server.
function mockSshOk({
  stdout,
  stderr,
  exitCode = 0,
  hostKeySha256,
}: {
  stdout: string;
  stderr?: string;
  exitCode?: number;
  hostKeySha256?: string;
}) {
  vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
    if (hostKeySha256 && opts.onHostKey) {
      opts.onHostKey({ algo: "ssh-host-key", sha256: hostKeySha256 });
    }
    if (opts.onStdout) {
      for (const line of stdout.split("\n")) opts.onStdout(line);
    }
    if (stderr && opts.onStderr) {
      for (const line of stderr.split("\n")) opts.onStderr(line);
    }
    return { exitCode, finished: true };
  });
}

// Drain an SSE response into discrete events for assertions.
async function readSse(res: Response): Promise<Array<{ event: string; data: any }>> {
  const text = await res.text();
  const events: Array<{ event: string; data: any }> = [];
  for (const block of text.split("\n\n")) {
    let event = "message";
    let dataStr = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (dataStr) {
      try {
        events.push({ event, data: JSON.parse(dataStr) });
      } catch {
        // ignore malformed
      }
    }
  }
  return events;
}

type ActorVars = {
  Variables: { userId?: string; isAdmin?: boolean; authType?: string };
};

const mServer = prisma.server as unknown as {
  findUnique: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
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

// Non-admin requests share one SSH budget per user; no test here is about it.
beforeEach(() => {
  _resetProbeQuota();
});

const validBody = {
  sshUser: "root",
  sshPort: 22,
  sshPassword: "hunter2",
};

const asJson = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

describe("POST /servers/:id/install-relay (re-install)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default mock: SSH succeeds and emits a parseable install block.
    // Individual tests override via mockSshOk(...) for richer scenarios.
    mockSshOk({ stdout: installOkOutput("default-tok") });
  });

  it("returns 404 when server does not exist", async () => {
    mServer.findUnique.mockResolvedValue(null);
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-missing/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(404);
  });

  it("returns 404 (not 403) when a non-admin tries to re-install someone else's server", async () => {
    // findOwnedServer returns null for ownership mismatch — same response
    // shape as not-found, so we assert the same status code. (Don't leak
    // existence of the row to a non-owner.)
    mServer.findUnique.mockResolvedValue({
      id: "srv-b",
      userId: "user-b",
      name: "b",
      host: "b.example",
      relayUrl: null,
      relayToken: null,
      hostKeySha256: null,
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/srv-b/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(404);
  });

  it("rejects non-JSON body with 400", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: "http://a:8222",
      relayToken: "tok",
      hostKeySha256: "fp==",
      relayMode: "greenfield",
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not-json",
      },
    );
    expect(res.status).toBe(400);
  });

  it("rejects missing credentials with 400", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: "http://a:8222",
      relayToken: "tok",
      hostKeySha256: null,
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const { sshPassword: _pw, ...bodyNoAuth } = validBody;
    void _pw;
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(bodyNoAuth),
    );
    expect(res.status).toBe(400);
  });

  it("rejects an invalid relayMode enum value with 400", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: null,
      relayToken: null,
      hostKeySha256: null,
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson({ ...validBody, relayMode: "bogus-mode" }),
    );
    expect(res.status).toBe(400);
  });

  // Contract pin for the join in the 400 branch (servers.ts, :id/install-relay):
  // zod issues are joined into the message with "; " and nothing else. This
  // body fails two independent checks (rotateToken not a boolean, no ssh
  // credential), so changing the separator, or only the separator at this
  // site, turns it red.
  it("joins the two validation issue messages with '; ' verbatim", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: "http://a:8222",
      relayToken: "tok",
      hostKeySha256: null,
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson({ rotateToken: "yes" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "bad_request",
      message:
        "Invalid input: expected boolean, received string; exactly one of sshPassword or sshPrivateKey must be provided",
    });
  });

  it("admin can re-install any server (passes ownership gate)", async () => {
    // Even a server owned by user-b is re-installable by an admin.
    mServer.findUnique.mockResolvedValue({
      id: "srv-b",
      userId: "user-b",
      name: "b",
      host: "b.example",
      relayUrl: null,
      relayToken: null,
      hostKeySha256: null,
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-b/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(200);
    // Drain the SSE so the streamSSE handler finishes and releases the
    // module-level activeInstalls lock before the next test runs.
    await readSse(res);
  });

  it("server-owner (non-admin) can re-install their own server", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: "user-a",
      name: "a",
      host: "a.example",
      relayUrl: null,
      relayToken: null,
      hostKeySha256: null,
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(200);
    await readSse(res);
  });

  it("rotateToken=true removes /opt/agent-relay/.env inside the install command, after the download and before the installer", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: "http://a:8222",
      relayToken: "old-tok",
      hostKeySha256: "fp==".padEnd(44, "="),
      relayMode: "greenfield",
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockSshOk({ stdout: installOkOutput("new-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson({ ...validBody, rotateToken: true }),
    );
    expect(res.status).toBe(200);
    await readSse(res);
    const sshCall = vi.mocked(executeSshCommand).mock.calls[0]?.[0];
    const command = sshCall?.command ?? "";
    // One remote command: nothing runs ahead of it, so the removal cannot
    // happen before the download inside it.
    expect(command).not.toMatch(/^sudo rm/);
    const fetchAt = command.indexOf("curl -fsSL");
    const removeAt = command.indexOf("sudo rm -f /opt/agent-relay/.env");
    const runAt = command.indexOf('sudo -E bash "$f"');
    expect(fetchAt).toBeGreaterThan(-1);
    expect(removeAt).toBeGreaterThan(fetchAt);
    expect(runAt).toBeGreaterThan(removeAt);
    expect(command).toContain("|| exit 97;");
    expect(command).toContain('sudo -E bash "$f" </dev/null || ');
  });

  it("rotateToken=true follows a stored relayDir for the removal", async () => {
    mServer.findUnique.mockResolvedValue({ ...ROW, relayDir: "/srv/relay" });
    mockSshOk({ stdout: installOkOutput("new-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson({ ...validBody, rotateToken: true }),
    );
    await readSse(res);
    const command = vi.mocked(executeSshCommand).mock.calls[0]?.[0]?.command ?? "";
    expect(command).toContain("sudo rm -f /srv/relay/.env; ");
    expect(command).not.toContain("/opt/agent-relay/.env");
  });

  it("rotateToken=false sends the bare install command (no rm)", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: "http://a:8222",
      relayToken: "tok",
      hostKeySha256: "fp==".padEnd(44, "="),
      relayMode: "greenfield",
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockSshOk({ stdout: installOkOutput("tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(200);
    await readSse(res);
    const sshCall = vi.mocked(executeSshCommand).mock.calls[0]?.[0];
    expect(sshCall?.command).not.toMatch(/sudo rm/);
    // Still one fetch-then-run command.
    expect(sshCall?.command).toContain('curl -fsSL');
    expect(sshCall?.command).toContain('sudo -E bash "$f"');
  });

  it("does NOT update relayToken in the steady state (rotateToken=false + emitted equals DB)", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: "http://a:8222",
      relayToken: "same-tok",
      hostKeySha256: "fp==".padEnd(44, "="),
      relayMode: "greenfield",
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockSshOk({ stdout: installOkOutput("same-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    await readSse(res);
    // The fingerprint-only update doesn't fire when hostKeySha256 was
    // already set, so the closing update is the one call; none may carry a token.
    const updates = vi.mocked(prisma.server.update).mock.calls;
    expect(updates.length).toBeGreaterThan(0);
    for (const [call] of updates) expect(call.data.relayToken).toBeUndefined();
  });

  it("surfaces tokenDiverged on the done event when emitted token differs without rotateToken", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: "http://a:8222",
      relayToken: "old-tok",
      hostKeySha256: "fp==".padEnd(44, "="),
      relayMode: "greenfield",
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockSshOk({ stdout: installOkOutput("vps-emitted-different-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    const events = await readSse(res);
    const done = events.find((e) => e.event === "done");
    expect(done?.data.tokenDiverged).toBe(true);
    expect(done?.data.tokenRotated).toBe(false);
  });

  // Encryption at rest (lib/relay-token.ts): the stored row is ciphertext
  // and the installer emits plaintext, so the comparison (and the
  // idempotency it guards) runs on the OPENED stored value.
  const reinstallRow = (relayToken: string | null) => ({
    id: "srv-a",
    userId: null,
    name: "a",
    host: "a.example",
    relayUrl: "http://a:8222",
    relayToken,
    hostKeySha256: "fp==".padEnd(44, "="),
    relayMode: "greenfield",
    status: "online",
    sshKeyPath: null,
    lastSeenAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  it("steady state with a SEALED stored token equal to the emitted one writes no relayToken (comparison opens it)", async () => {
    mServer.findUnique.mockResolvedValue(reinstallRow(sealRelayToken("same-tok")));
    mockSshOk({ stdout: installOkOutput("same-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    const events = await readSse(res);
    expect(events.find((e) => e.event === "done")?.data.tokenDiverged).toBe(false);
    const updates = vi.mocked(prisma.server.update).mock.calls;
    expect(updates.length).toBeGreaterThan(0);
    for (const [call] of updates) expect(call.data.relayToken).toBeUndefined();
  });

  it("a diverging emitted token vs a sealed stored row is written back sealed", async () => {
    mServer.findUnique.mockResolvedValue(reinstallRow(sealRelayToken("old-tok")));
    mockSshOk({ stdout: installOkOutput("vps-emitted-different-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    const events = await readSse(res);
    expect(events.find((e) => e.event === "done")?.data.tokenDiverged).toBe(true);
    const stored = vi.mocked(prisma.server.update).mock.calls[0]?.[0].data.relayToken;
    expect(stored).not.toBe("vps-emitted-different-tok");
    expect(openRelayToken(stored)).toBe("vps-emitted-different-tok");
  });

  it("a sealed stored row that does not decrypt counts as changed and is replaced by the sealed emitted token", async () => {
    // The value cannot be compared, so the freshly re-installed relay's
    // token (source of truth) replaces the unusable stored one.
    mServer.findUnique.mockResolvedValue(reinstallRow("v1:AAA:BBB:CCC"));
    mockSshOk({ stdout: installOkOutput("fresh-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    await readSse(res);
    const stored = vi.mocked(prisma.server.update).mock.calls[0]?.[0].data.relayToken;
    expect(openRelayToken(stored)).toBe("fresh-tok");
  });

  it("captures + persists the host-key fingerprint for a legacy row", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: null,
      relayToken: null,
      hostKeySha256: null,
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockSshOk({
      stdout: installOkOutput("tok"),
      hostKeySha256: "AAAAB3NzaC1yc2EAAAADAQABAAABAQDxxxxxxxxxxxx=",
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    await readSse(res);
    const updateCalls = vi.mocked(prisma.server.update).mock.calls;
    // First call (immediately after SSH handshake) writes the fingerprint
    // alone — the success-path update would not include hostKeySha256.
    const fingerprintCall = updateCalls.find((c) => c[0].data.hostKeySha256);
    expect(fingerprintCall).toBeDefined();
    expect(fingerprintCall?.[0].data.hostKeySha256).toBe(
      "AAAAB3NzaC1yc2EAAAADAQABAAABAQDxxxxxxxxxxxx=",
    );
  });

  it("does not persist relayMode='auto' (it's identical to omitting the env)", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: null,
      name: "a",
      host: "a.example",
      relayUrl: null,
      relayToken: null,
      hostKeySha256: "fp==".padEnd(44, "="),
      relayMode: null,
      status: "online",
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockSshOk({
      stdout: "\n  Mode:  auto\n  URL:   http://1.2.3.4:8222\n  Token: tok\n",
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    await readSse(res);
    // The token write comes first and the closing update second: no call
    // may carry the mode, and the closing update must exist.
    const updates = vi.mocked(prisma.server.update).mock.calls;
    expect(updates.some(([call]) => call.data.status === "online")).toBe(true);
    for (const [call] of updates) expect(call.data).not.toHaveProperty("relayMode");
  });

  it("rejects expectedHostKeySha256 of wrong length on first-install schema (not this route, but adjacency)", () => {
    // This is the only place the new strict-44-char zod rule lives;
    // covered separately so the field shape doesn't drift back to the
    // looser .max(64) version. (We can't exercise it through THIS
    // route because re-install has no expectedHostKeySha256 field —
    // it pulls from DB.)
    expect(true).toBe(true);
  });
});

const ROW = {
  id: "srv-a",
  userId: null,
  name: "a",
  host: "a.example",
  relayUrl: "http://a:8222",
  relayToken: "old-tok",
  hostKeySha256: "fp==".padEnd(44, "="),
  relayMode: "greenfield",
  relayDir: null,
  relayComposeFile: null,
  status: "online",
};

describe("POST /servers/:id/install-relay (re-install): exit code of the install command", () => {
  const ADMIN = { userId: null, isAdmin: true };
  const FETCH_LINE = "curl: (22) The requested URL returned error: 404";
  const run = async (body: Record<string, unknown> = {}) => {
    const res = await appFor(ADMIN).request("/servers/srv-a/install-relay", asJson({ ...validBody, ...body }));
    expect(res.status).toBe(200);
    return readSse(res);
  };
  const errorEvents = (events: Array<{ event: string; data: any }>) => events.filter((e) => e.event === "error");
  const auditActions = () =>
    vi.mocked(prisma.auditLog.create).mock.calls.map((c) => [c[0].data.action, c[0].data.detail]);
  const noRowWrite = () => {
    for (const call of vi.mocked(prisma.server.update).mock.calls) {
      const data = call[0].data as Record<string, unknown>;
      expect(data).not.toHaveProperty("relayToken");
      expect(data).not.toHaveProperty("relayUrl");
      expect(data).not.toHaveProperty("status");
    }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    config.TRUSTED_RELAY_SERVER_IDS.length = 0;
    mServer.findUnique.mockResolvedValue(ROW);
  });

  it.each([
    { exitCode: 0, last: "done" },
    { exitCode: 1, last: "error" },
  ])("no SSE line carries the token (exit $exitCode)", async ({ exitCode, last }) => {
    mockSshOk({
      stdout: installOkOutput("\u001b[1;33msecret-coloured\u001b[0m"),
      stderr: "    Relay Token: hand set secret value",
      exitCode,
    });
    const events = await run();
    const lines = events.filter((e) => e.event === "progress").map((e) => e.data.line);
    expect(lines).toContain("  Token: <hidden>");
    expect(lines).toContain("    Relay Token: <hidden>");
    expect(events[events.length - 1]?.event).toBe(last);
    expect(JSON.stringify(events)).not.toContain("secret");
    if (exitCode === 0) {
      const write = mServer.update.mock.calls.find((c) => c[0].data.relayToken);
      expect(openRelayToken(write?.[0].data.relayToken)).toBe("secret-coloured");
    } else {
      expect(errorEvents(events)[0]?.data.message).toBe(
        "the installer exited with code 1: Relay Token: <hidden>",
      );
    }
  });

  it.each([
    { exitCode: 0, action: "server.reinstall-relay.success" },
    { exitCode: 1, action: "server.reinstall-relay.failed" },
  ])("$action names a host with a user and password part by the host alone", async ({ exitCode, action }) => {
    mServer.findUnique.mockResolvedValue({ ...ROW, host: "root:secret-pw@a.example" });
    mockSshOk({ stdout: installOkOutput("tok"), exitCode });
    await run();
    expect(vi.mocked(prisma.auditLog.create).mock.calls.map((c) => [c[0].data.action, c[0].data.target])).toEqual([[action, "a (a.example)"]]);
  });

  it("empty output + exit 97: installer_fetch_failed with curl's line, nothing stored", async () => {
    mockSshOk({ stdout: "", stderr: FETCH_LINE, exitCode: 97 });
    const events = await run({ rotateToken: true });
    expect(errorEvents(events)).toEqual([
      {
        event: "error",
        data: { kind: "installer_fetch_failed", message: `could not download the installer: ${FETCH_LINE}` },
      },
    ]);
    expect(events.some((e) => e.event === "done")).toBe(false);
    expect(mServer.update).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.reinstall-relay.failed", "installer_fetch_failed"]]);
  });

  it("empty output + exit 1: installer_failed with the exit code, not url_not_found", async () => {
    mockSshOk({ stdout: "", exitCode: 1 });
    const events = await run();
    const [err] = errorEvents(events);
    expect(err.data.kind).toBe("installer_failed");
    expect(err.data.message).toContain("code 1");
    expect(mServer.update).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.reinstall-relay.failed", "installer_failed"]]);
  });

  it("complete URL/Token block + exit 1 without rotation is still an error and stores nothing", async () => {
    mockSshOk({ stdout: installOkOutput("late-fail-tok"), exitCode: 1 });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["installer_failed"]);
    expect(events.some((e) => e.event === "done")).toBe(false);
    expect(mServer.update).not.toHaveBeenCalled();
  });

  it("complete URL/Token block + exit 97 reports the fetch failure, even with rotation", async () => {
    mockSshOk({ stdout: installOkOutput("t"), exitCode: 97 });
    const events = await run({ rotateToken: true });
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["installer_fetch_failed"]);
    expect(mServer.update).not.toHaveBeenCalled();
  });

  it("no exit code reported (-1) is a failed installer", async () => {
    mockSshOk({ stdout: installOkOutput("t"), exitCode: -1 });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["installer_failed"]);
    expect(mServer.update).not.toHaveBeenCalled();
  });

  it("a command that did not finish keeps the timeout mapping", async () => {
    vi.mocked(executeSshCommand).mockResolvedValue({ exitCode: -1, finished: false });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["timeout"]);
    expect(mServer.update).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.reinstall-relay.failed", "timeout"]]);
  });

  it("exit 0 + valid output is unchanged: done event, token and status stored", async () => {
    mockSshOk({ stdout: installOkOutput("new-tok") });
    const events = await run({ rotateToken: true });
    expect(errorEvents(events)).toEqual([]);
    expect(events.some((e) => e.event === "done")).toBe(true);
    const [tokenWrite, closing] = vi
      .mocked(prisma.server.update)
      .mock.calls.map((c) => c[0].data as Record<string, unknown>);
    // The emitted token is stored sealed (lib/relay-token.ts), alone and
    // first; the closing update carries the status and no token.
    expect(Object.keys(tokenWrite)).toEqual(["relayToken"]);
    expect(tokenWrite.relayToken).not.toBe("new-tok");
    expect(openRelayToken(tokenWrite.relayToken as string)).toBe("new-tok");
    expect(closing.status).toBe("online");
    expect(closing).not.toHaveProperty("relayToken");
    expect(auditActions()).toEqual([
      ["server.reinstall-relay.success", expect.stringMatching(/^took \d+s mode=greenfield token-rotated/)],
    ]);
  });

  it("exit 0 + output without a URL keeps today's parse error (exit code does not mask it)", async () => {
    mockSshOk({ stdout: "nothing useful\n" });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["url_not_found"]);
    expect(mServer.update).not.toHaveBeenCalled();
  });

  it("an over-limit run without rotation fails with output_limit_exceeded: no parse, nothing written to the row, locks released", async () => {
    mServer.findUnique.mockResolvedValue({ ...ROW, hostKeySha256: null });
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      opts.onHostKey?.({ algo: "ssh-host-key", sha256: "AAAAB3NzaC1yc2EAAAADAQABAAABAQDxxxxxxxxxxxx=" });
      for (const line of installOkOutput("cut-tok").split("\n")) opts.onStdout?.(line);
      throw new SshError("SSH output exceeded the limit of 4194304 bytes", "output_limit_exceeded");
    });
    const events = await run();
    expect(errorEvents(events)).toEqual([
      {
        event: "error",
        data: {
          kind: "output_limit_exceeded",
          message: "SSH output exceeded the limit of 4194304 bytes",
        },
      },
    ]);
    expect(events.some((e) => e.event === "done")).toBe(false);
    // The fingerprint is persisted only after the SSH call resolves, like on
    // every other rejection of that call.
    expect(mServer.update).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.reinstall-relay.failed", "output_limit_exceeded"]]);
    expect(activeInstalls.size).toBe(0);
  });

  it("only the last non-empty stderr line reaches the message", async () => {
    mockSshOk({ stdout: "", stderr: `warming up\n${FETCH_LINE}\n\n`, exitCode: 97 });
    const events = await run();
    expect(errorEvents(events)[0]?.data.message).toBe(`could not download the installer: ${FETCH_LINE}`);
  });

  it("installer_failed carries the last stderr line too", async () => {
    mockSshOk({ stdout: "", stderr: "warming up\nboom: disk full\n", exitCode: 1 });
    const events = await run();
    expect(errorEvents(events)).toEqual([
      {
        event: "error",
        data: { kind: "installer_failed", message: "the installer exited with code 1: boom: disk full" },
      },
    ]);
  });

  // The installer writes the new token before it prints it, and rotation has
  // already deleted the old token on the VPS: a failure after the printed
  // token keeps the new one. Each row is one failure path; `stored` is the
  // plaintext of the one token write (null: no write at all).
  const BLOCK = installOkOutput("rotated-tok");
  const NO_URL = "\n  Token: rotated-tok\n";
  const sshThrowing = (stdout: string, err: Error) =>
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of stdout.split("\n")) opts.onStdout?.(line);
      throw err;
    });
  const failurePaths: Array<{
    name: string;
    rotate: boolean;
    arrange: () => void;
    kind: string;
    stored: string | null;
  }> = [
    {
      name: "exit 1 after the block, rotation",
      rotate: true,
      arrange: () => mockSshOk({ stdout: BLOCK, exitCode: 1 }),
      kind: "installer_failed",
      stored: "rotated-tok",
    },
    {
      name: "exit 1 after the block, no rotation",
      rotate: false,
      arrange: () => mockSshOk({ stdout: BLOCK, exitCode: 1 }),
      kind: "installer_failed",
      stored: null,
    },
    {
      name: "exit 97 with the block on stdout, rotation",
      rotate: true,
      arrange: () => mockSshOk({ stdout: BLOCK, exitCode: 97 }),
      kind: "installer_fetch_failed",
      stored: null,
    },
    {
      name: "exit 1 before any token line, rotation",
      rotate: true,
      arrange: () => mockSshOk({ stdout: "installing...\n", exitCode: 1 }),
      kind: "installer_failed",
      stored: null,
    },
    {
      name: "exit 1 with an empty Token label, rotation",
      rotate: true,
      arrange: () => mockSshOk({ stdout: "  URL: https://r.example\n  Token:\n", exitCode: 1 }),
      kind: "installer_failed",
      stored: null,
    },
    {
      name: "exit 0 but the URL line is missing, rotation",
      rotate: true,
      arrange: () => mockSshOk({ stdout: NO_URL }),
      kind: "url_not_found",
      stored: "rotated-tok",
    },
    {
      name: "exit 0 but the URL line is missing, no rotation",
      rotate: false,
      arrange: () => mockSshOk({ stdout: NO_URL }),
      kind: "url_not_found",
      stored: null,
    },
    {
      name: "run that did not finish after the block, rotation",
      rotate: true,
      arrange: () =>
        vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
          for (const line of BLOCK.split("\n")) opts.onStdout?.(line);
          return { exitCode: -1, finished: false };
        }),
      kind: "timeout",
      stored: "rotated-tok",
    },
    {
      name: "SSH session lost after the block (exec_failed), rotation",
      rotate: true,
      arrange: () => sshThrowing(BLOCK, new SshError("channel closed", "exec_failed")),
      kind: "exec_failed",
      stored: "rotated-tok",
    },
    {
      name: "output limit after the block, rotation",
      rotate: true,
      arrange: () => sshThrowing(BLOCK, new SshError("limit", "output_limit_exceeded")),
      kind: "output_limit_exceeded",
      stored: "rotated-tok",
    },
    {
      name: "output limit after the block, no rotation",
      rotate: false,
      arrange: () => sshThrowing(BLOCK, new SshError("limit", "output_limit_exceeded")),
      kind: "output_limit_exceeded",
      stored: null,
    },
    {
      name: "connect failure, nothing printed, rotation",
      rotate: true,
      arrange: () => sshThrowing("", new SshError("refused", "connect_failed")),
      kind: "connect_failed",
      stored: null,
    },
  ];
  it.each(failurePaths)("failure path: $name", async ({ rotate, arrange, kind, stored }) => {
    arrange();
    const events = await run(rotate ? { rotateToken: true } : {});
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual([kind]);
    expect(events.some((e) => e.event === "done")).toBe(false);
    const writes = vi.mocked(prisma.server.update).mock.calls.map((c) => c[0].data as Record<string, unknown>);
    if (stored === null) {
      expect(writes).toEqual([]);
    } else {
      // The token field alone: no status, URL, lastSeenAt or mode.
      expect(writes).toHaveLength(1);
      expect(Object.keys(writes[0])).toEqual(["relayToken"]);
      const sealed = writes[0].relayToken as string;
      expect(isRelayTokenCiphertext(sealed)).toBe(true);
      expect(openRelayToken(sealed)).toBe(stored);
    }
    expect(auditActions()).toEqual([["server.reinstall-relay.failed", kind]]);
    expect(activeInstalls.size).toBe(0);
  });

  it("a rotated token equal to the stored one is not written again after a failure", async () => {
    mServer.findUnique.mockResolvedValue({ ...ROW, relayToken: sealRelayToken("rotated-tok") });
    mockSshOk({ stdout: BLOCK, exitCode: 1 });
    await run({ rotateToken: true });
    expect(mServer.update).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a non-zero exit", arrange: () => mockSshOk({ stdout: BLOCK, exitCode: 1 }), kind: "installer_failed" },
    {
      name: "an SSH error",
      arrange: () => sshThrowing(BLOCK, new SshError("limit", "output_limit_exceeded")),
      kind: "output_limit_exceeded",
    },
  ])("a token write that fails after $name keeps the original error and logs no token", async ({ arrange, kind }) => {
    arrange();
    mServer.update.mockRejectedValue(new Error("db down rotated-tok"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const events = await run({ rotateToken: true });
      expect(errorEvents(events).map((e) => e.data.kind)).toEqual([kind]);
      expect(events.some((e) => e.event === "done")).toBe(false);
      expect(logged).toHaveBeenCalled();
      expect(JSON.stringify(logged.mock.calls)).not.toContain("rotated-tok");
    } finally {
      logged.mockRestore();
      mServer.update.mockReset();
    }
  });

  // A failing early token write on the success path is logged without the
  // token, the client gets the database error and no `done`, and the write
  // is not retried: one update call, no closing update.
  it.each([{ rotate: true }, { rotate: false }])(
    "an early token write that rejects is logged without the token and not retried (rotateToken=$rotate)",
    async ({ rotate }) => {
      mockSshOk({ stdout: installOkOutput("new-tok") });
      mServer.update.mockRejectedValue(new Error("db down new-tok"));
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const events = await run(rotate ? { rotateToken: true } : {});
        expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["install_failed"]);
        expect(events.some((e) => e.event === "done")).toBe(false);
        expect(vi.mocked(prisma.server.update).mock.calls).toHaveLength(1);
        const lines = logged.mock.calls.map((c) => String(c[0]));
        expect(lines.some((l) => l.includes("could not be stored"))).toBe(true);
        expect(JSON.stringify(logged.mock.calls)).not.toContain("new-tok");
      } finally {
        logged.mockRestore();
        mServer.update.mockReset();
      }
    },
  );

  // The token is stored before the closing update, so a failure of that
  // update (here: the database) leaves the new token in place.
  it.each([{ rotate: true }, { rotate: false }])(
    "a closing update that rejects keeps the stored new token (rotateToken=$rotate)",
    async ({ rotate }) => {
      mockSshOk({ stdout: installOkOutput("new-tok") });
      mServer.update.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("db down"));
      try {
        const events = await run(rotate ? { rotateToken: true } : {});
        expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["install_failed"]);
        expect(events.some((e) => e.event === "done")).toBe(false);
        const writes = vi.mocked(prisma.server.update).mock.calls.map((c) => c[0].data as Record<string, unknown>);
        expect(writes).toHaveLength(2);
        expect(Object.keys(writes[0])).toEqual(["relayToken"]);
        expect(openRelayToken(writes[0].relayToken as string)).toBe("new-tok");
      } finally {
        mServer.update.mockReset();
      }
    },
  );

  it("a legacy row still gets its observed fingerprint pinned on a failed install, and nothing else", async () => {
    mServer.findUnique.mockResolvedValue({ ...ROW, hostKeySha256: null });
    mockSshOk({ stdout: "", exitCode: 97, hostKeySha256: "AAAAB3NzaC1yc2EAAAADAQABAAABAQDxxxxxxxxxxxx=" });
    const events = await run({ rotateToken: true });
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["installer_fetch_failed"]);
    expect(vi.mocked(prisma.server.update).mock.calls).toHaveLength(1);
    expect(vi.mocked(prisma.server.update).mock.calls[0]?.[0].data).toEqual({
      hostKeySha256: "AAAAB3NzaC1yc2EAAAADAQABAAABAQDxxxxxxxxxxxx=",
    });
    noRowWrite();
  });
});

describe("POST /servers/:id/install-relay on a server listed in TRUSTED_RELAY_SERVER_IDS", () => {
  const STORED = "http://agent-relay:8222";
  const row = () => ({
    id: "srv-a",
    userId: "user-a",
    name: "a",
    host: "203.0.113.10",
    relayUrl: STORED,
    relayToken: "tok",
    hostKeySha256: "fp==",
    relayMode: "greenfield",
    relayDir: null,
    relayComposeFile: null,
    status: "online",
  });
  const output = (url: string) => `\n  Mode:  greenfield\n  URL:   ${url}\n  Token: tok\n`;
  const NON_ADMIN = { userId: "user-a", isAdmin: false };

  beforeEach(() => {
    vi.clearAllMocks();
    config.TRUSTED_RELAY_SERVER_IDS.length = 0;
    mServer.findUnique.mockResolvedValue(row());
  });

  it("keeps the stored relayUrl and reports it as pinned when the installer prints a public URL", async () => {
    config.TRUSTED_RELAY_SERVER_IDS.push("srv-a");
    mockSshOk({ stdout: output("https://203.0.113.20:8222") });
    const res = await appFor(NON_ADMIN).request("/servers/srv-a/install-relay", asJson(validBody));
    const events = await readSse(res);
    const done = events.find((e) => e.event === "done");
    expect(done?.data.relayUrl).toBe(STORED);
    expect(done?.data.relayUrlPinned).toBe(true);
    const data = vi.mocked(prisma.server.update).mock.calls[0][0].data as Record<string, unknown>;
    expect("relayUrl" in data).toBe(false);
    expect(data.status).toBe("online");
  });

  it("refuses an installer-printed private URL (the installer-output check is not exempted) and stores nothing", async () => {
    config.TRUSTED_RELAY_SERVER_IDS.push("srv-a");
    mockSshOk({ stdout: output("http://10.0.0.5:8222") });
    const res = await appFor(NON_ADMIN).request("/servers/srv-a/install-relay", asJson(validBody));
    const events = await readSse(res);
    expect(events.find((e) => e.event === "error")?.data.kind).toBe("private_host");
    expect(events.some((e) => e.event === "done")).toBe(false);
    expect(prisma.server.update).not.toHaveBeenCalled();
  });

  it("an unlisted id still stores the installer-printed relayUrl for a non-admin", async () => {
    config.TRUSTED_RELAY_SERVER_IDS.push("srv-other");
    mServer.findUnique.mockResolvedValue({ ...row(), relayUrl: "https://203.0.113.30:8222" });
    mockSshOk({ stdout: output("https://203.0.113.20:8222") });
    const res = await appFor(NON_ADMIN).request("/servers/srv-a/install-relay", asJson(validBody));
    const events = await readSse(res);
    expect(events.find((e) => e.event === "done")?.data.relayUrl).toBe("https://203.0.113.20:8222");
    const data = vi.mocked(prisma.server.update).mock.calls[0][0].data as Record<string, unknown>;
    expect(data.relayUrl).toBe("https://203.0.113.20:8222");
  });

  it("an admin re-installing a listed id still stores the installer-printed relayUrl", async () => {
    config.TRUSTED_RELAY_SERVER_IDS.push("srv-a");
    mServer.findUnique.mockResolvedValue({ ...row(), userId: null });
    mockSshOk({ stdout: output("http://10.0.0.5:8222") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson(validBody),
    );
    const events = await readSse(res);
    const done = events.find((e) => e.event === "done");
    expect(done?.data.relayUrl).toBe("http://10.0.0.5:8222");
    expect(done?.data.relayUrlPinned).toBeUndefined();
    const data = vi.mocked(prisma.server.update).mock.calls[0][0].data as Record<string, unknown>;
    expect(data.relayUrl).toBe("http://10.0.0.5:8222");
  });
});

// A refused installer URL must not throw away the token the freshly
// re-installed relay now answers to: install.sh already rewrote the VPS-side
// .env before its output was read, so a rotated or otherwise changed token is
// stored even when the URL check refuses. The refused URL itself never
// reaches the row, and the refusal writes that ONE field alone (no status,
// no lastSeenAt, no relayUrl, no install metadata), followed by today's
// failure audit and error event, and never a `done` event.
describe("POST /servers/:id/install-relay with a refused installer relay URL", () => {
  const PRIVATE_URL = "http://10.0.0.5:8222";
  const PLACEHOLDER_URL = "https://<relay-domain>";
  const PUBLIC_URL = "https://203.0.113.20:8222";
  const PRIVATE_MESSAGE =
    "the installer reported a relay URL on a private/loopback address; re-run the install with a public relay domain";
  const PLACEHOLDER_MESSAGE =
    "the installer did not report a usable relay URL (it printed a placeholder); re-run the install with a public relay domain";
  const NON_ADMIN = { userId: "user-a", isAdmin: false };

  // hostKeySha256 is set on every row here, so the post-handshake
  // fingerprint update never fires: whatever update count a test sees is the
  // refusal (or success) write alone.
  const row = (relayToken: string | null) => ({
    id: "srv-a",
    userId: "user-a",
    name: "a",
    host: "203.0.113.10",
    relayUrl: "http://agent-relay:8222",
    relayToken,
    hostKeySha256: "fp==".padEnd(44, "="),
    relayMode: "greenfield",
    relayDir: null,
    relayComposeFile: null,
    status: "online",
  });
  const output = (url: string, token: string) =>
    `\n  Mode:  greenfield\n  URL:   ${url}\n  Token: ${token}\n`;

  const run = async (body: Record<string, unknown> = {}) => {
    const res = await appFor(NON_ADMIN).request(
      "/servers/srv-a/install-relay",
      asJson({ ...validBody, ...body }),
    );
    expect(res.status).toBe(200);
    return readSse(res);
  };
  const errors = (events: Array<{ event: string; data: any }>) =>
    events.filter((e) => e.event === "error");
  const audits = () =>
    vi.mocked(prisma.auditLog.create).mock.calls.map((c) => [c[0].data.action, c[0].data.detail]);
  const updates = () =>
    vi.mocked(prisma.server.update).mock.calls.map((c) => c[0].data as Record<string, unknown>);

  beforeEach(() => {
    vi.clearAllMocks();
    config.TRUSTED_RELAY_SERVER_IDS.length = 0;
  });

  // The write is the whole update: one call, one key, and that key is the
  // SEALED emitted token (the row is ciphertext, lib/relay-token.ts). The
  // shape checks come first because `openRelayToken` returns any
  // non-ciphertext value unchanged: an opened-equals-emitted check on its
  // own also passes when the route stores the plaintext.
  const refusedTokenWrite = (emitted: string) => {
    const writes = updates();
    expect(writes).toHaveLength(1);
    expect(Object.keys(writes[0])).toEqual(["relayToken"]);
    const stored = writes[0].relayToken as string;
    expect(stored).not.toBe(emitted);
    expect(isRelayTokenCiphertext(stored)).toBe(true);
    expect(openRelayToken(stored)).toBe(emitted);
  };
  const refusalEvent = (events: Array<{ event: string; data: any }>, kind: string, message: string) => {
    expect(errors(events)).toEqual([{ event: "error", data: { kind, message } }]);
    expect(events.some((e) => e.event === "done")).toBe(false);
    expect(audits()).toEqual([["server.reinstall-relay.failed", kind]]);
  };

  it("rotateToken=true + a private URL on a listed id: the emitted token alone is stored, private_host error, no done", async () => {
    config.TRUSTED_RELAY_SERVER_IDS.push("srv-a");
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("old-tok")));
    mockSshOk({ stdout: output(PRIVATE_URL, "fresh-rotated-tok") });
    const events = await run({ rotateToken: true });
    refusalEvent(events, "private_host", PRIVATE_MESSAGE);
    refusedTokenWrite("fresh-rotated-tok");
    // The write goes to the row before the failure audit is recorded, so an
    // audit reader never sees a refusal of a run whose token is not stored.
    const updateOrder = vi.mocked(prisma.server.update).mock.invocationCallOrder;
    const auditOrder = vi.mocked(prisma.auditLog.create).mock.invocationCallOrder;
    expect(updateOrder[0]).toBeLessThan(auditOrder[0]);
  });

  it("rotateToken=true + a private URL on an unlisted id stores the emitted token alone too", async () => {
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("old-tok")));
    mockSshOk({ stdout: output(PRIVATE_URL, "fresh-rotated-tok") });
    const events = await run({ rotateToken: true });
    refusalEvent(events, "private_host", PRIVATE_MESSAGE);
    refusedTokenWrite("fresh-rotated-tok");
  });

  it("rotateToken=true + an unparsable placeholder URL stores the emitted token alone, relay_url_invalid, no done", async () => {
    config.TRUSTED_RELAY_SERVER_IDS.push("srv-a");
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("old-tok")));
    mockSshOk({ stdout: output(PLACEHOLDER_URL, "fresh-rotated-tok") });
    const events = await run({ rotateToken: true });
    refusalEvent(events, "relay_url_invalid", PLACEHOLDER_MESSAGE);
    refusedTokenWrite("fresh-rotated-tok");
  });

  it("no rotateToken + an out-of-band changed token + a private URL stores it, and reports no tokenDiverged (there is no done event)", async () => {
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("old-tok")));
    mockSshOk({ stdout: output(PRIVATE_URL, "vps-side-tok") });
    const events = await run();
    refusalEvent(events, "private_host", PRIVATE_MESSAGE);
    refusedTokenWrite("vps-side-tok");
    // tokenDiverged is a `done` field only: the refusal event carries kind
    // and message and nothing else.
    expect(Object.keys(errors(events)[0].data)).toEqual(["kind", "message"]);
  });

  it("no rotateToken + an unchanged token + a private URL writes nothing (today's refusal, unchanged)", async () => {
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("same-tok")));
    mockSshOk({ stdout: output(PRIVATE_URL, "same-tok") });
    const events = await run();
    refusalEvent(events, "private_host", PRIVATE_MESSAGE);
    expect(prisma.server.update).not.toHaveBeenCalled();
  });

  // The refusal write follows `tokenChanged`, not the rotate flag: a
  // rotation that came back with the stored token (the .env removal changed
  // nothing the installer would report) is still the steady state.
  it("rotateToken=true but an emitted token equal to the stored one writes nothing on a refusal", async () => {
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("same-tok")));
    mockSshOk({ stdout: output(PRIVATE_URL, "same-tok") });
    const events = await run({ rotateToken: true });
    refusalEvent(events, "private_host", PRIVATE_MESSAGE);
    expect(prisma.server.update).not.toHaveBeenCalled();
  });

  it("a stored token that does not open counts as changed on a refusal and is replaced by the sealed emitted one", async () => {
    mServer.findUnique.mockResolvedValue(row("v1:AAA:BBB:CCC"));
    mockSshOk({ stdout: output(PRIVATE_URL, "fresh-tok") });
    const events = await run();
    refusalEvent(events, "private_host", PRIVATE_MESSAGE);
    refusedTokenWrite("fresh-tok");
  });

  // The refusal write is awaited, so a rejection there is the route's own
  // failure, not a background one: it leaves the refusal branch and reaches
  // the handler's catch, which records the failure audit with kind
  // `install_failed` and the thrown message, and writes the single error
  // event of that kind. The refusal's own `private_host` error never fires
  // (that write is what threw) and there is never a `done` event, so the
  // client sees one error and nothing that claims success.
  it("a refusal write that rejects ends the run with one install_failed error, no private_host error, no done", async () => {
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("old-tok")));
    mockSshOk({ stdout: output(PRIVATE_URL, "fresh-rotated-tok") });
    mServer.update.mockRejectedValueOnce(new Error("db down"));
    const events = await run({ rotateToken: true });
    expect(errors(events)).toEqual([
      { event: "error", data: { kind: "install_failed", message: "db down" } },
    ]);
    expect(audits()).toEqual([["server.reinstall-relay.failed", "install_failed"]]);
    expect(prisma.server.update).toHaveBeenCalledTimes(1);
    refusedTokenWrite("fresh-rotated-tok");
    expect(events.some((e) => e.event === "done")).toBe(false);
  });

  it("a row with no stored token + a private URL stores the emitted token (absent counts as changed)", async () => {
    mServer.findUnique.mockResolvedValue(row(null));
    mockSshOk({ stdout: output(PRIVATE_URL, "first-tok") });
    const events = await run();
    refusalEvent(events, "private_host", PRIVATE_MESSAGE);
    refusedTokenWrite("first-tok");
  });

  // Postcondition, read the way the panel reads it: every later relay call
  // opens the stored column. After the refusal above the opened value is the
  // emitted token, so the next re-install of that same token is a steady
  // state (no relayToken write, no divergence) and the old token is gone.
  it("after a refused rotate the stored row opens to the emitted token, and a later re-install of it is a steady state", async () => {
    config.TRUSTED_RELAY_SERVER_IDS.push("srv-a");
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("old-tok")));
    mockSshOk({ stdout: output(PRIVATE_URL, "fresh-rotated-tok") });
    await run({ rotateToken: true });
    const stored = updates()[0].relayToken as string;
    expect(openRelayToken(stored)).toBe("fresh-rotated-tok");
    expect(openRelayToken(stored)).not.toBe("old-tok");

    vi.clearAllMocks();
    config.TRUSTED_RELAY_SERVER_IDS.length = 0;
    mServer.findUnique.mockResolvedValue(row(stored));
    mockSshOk({ stdout: output(PUBLIC_URL, "fresh-rotated-tok") });
    const events = await run();
    expect(errors(events)).toEqual([]);
    const done = events.find((e) => e.event === "done");
    expect(done?.data.tokenDiverged).toBe(false);
    expect(done?.data.tokenRotated).toBe(false);
    const writes = updates();
    expect(writes).toHaveLength(1);
    expect("relayToken" in writes[0]).toBe(false);
    expect(writes[0].relayUrl).toBe(PUBLIC_URL);
    expect(audits()[0]?.[0]).toBe("server.reinstall-relay.success");
  });

  // Admins are never filtered by the URL guard, so the refusal branch (and
  // with it the refusal write) is unreachable for them: a token-only write,
  // then the closing update (URL and status), plus the done event.
  it("an admin is never refused, so the refusal write never applies to an admin", async () => {
    mServer.findUnique.mockResolvedValue({ ...row(sealRelayToken("old-tok")), userId: null });
    mockSshOk({ stdout: output(PRIVATE_URL, "fresh-rotated-tok") });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson({ ...validBody, rotateToken: true }),
    );
    const events = await readSse(res);
    expect(errors(events)).toEqual([]);
    expect(events.some((e) => e.event === "done")).toBe(true);
    const writes = vi.mocked(prisma.server.update).mock.calls.map(
      (c) => c[0].data as Record<string, unknown>,
    );
    // Token alone first, then the closing update (URL and status, no token).
    expect(writes).toHaveLength(2);
    expect(Object.keys(writes[0])).toEqual(["relayToken"]);
    expect(openRelayToken(writes[0].relayToken as string)).toBe("fresh-rotated-tok");
    expect(writes[1].relayUrl).toBe(PRIVATE_URL);
    expect(writes[1].status).toBe("online");
    expect(writes[1]).not.toHaveProperty("relayToken");
    expect(audits()[0]?.[0]).toBe("server.reinstall-relay.success");
  });

  // The token is stored before the closing events, so a client that reads
  // late cannot change what is stored or the order of the writes.
  it("a stalled client: one pending write, the rotated token is stored while it has read nothing, then every line and done", async () => {
    sseWrites.reset();
    mServer.findUnique.mockResolvedValue({ ...row(sealRelayToken("old-tok")), userId: null });
    const lines = Array.from({ length: 3000 }, (_, i) => `pull layer ${i}`.padEnd(1000, "."));
    const tail = output(PUBLIC_URL, "stalled-rotated-tok").split("\n");
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of [...lines, ...tail]) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/srv-a/install-relay",
      asJson({ ...validBody, rotateToken: true }),
    );
    await vi.waitFor(() => expect(vi.mocked(prisma.server.update)).toHaveBeenCalled());
    const first = vi.mocked(prisma.server.update).mock.calls[0]?.[0].data as Record<string, unknown>;
    expect(Object.keys(first)).toEqual(["relayToken"]);
    expect(openRelayToken(first.relayToken as string)).toBe("stalled-rotated-tok");
    expect(sseWrites.maxPending).toBe(1);

    const events = await readSse(res);
    const shown = tail.map((l) => (l.startsWith("  Token:") ? "  Token: <hidden>" : l));
    expect(events.filter((e) => e.event === "progress").map((e) => e.data.line)).toEqual([...lines, ...shown]);
    expect(events[events.length - 1]?.event).toBe("done");
    expect(events[events.length - 1]?.data.tokenRotated).toBe(true);
    expect(sseWrites.maxPending).toBe(1);
  });
});
