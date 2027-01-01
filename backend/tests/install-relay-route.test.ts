import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn(),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

// Default dns.lookup result so non-admin host check resolves to a
// public address; individual tests can override.
vi.mock("node:dns", () => ({
  promises: {
    lookup: vi.fn().mockResolvedValue([{ address: "203.0.113.4", family: 4 }]),
  },
}));

// The SSH executor is mocked so the stream tests below can drive stdout,
// stderr and the exit code of the install command.
vi.mock("../src/services/ssh-executor.js", async () => {
  const actual = await vi.importActual<
    typeof import("../src/services/ssh-executor.js")
  >("../src/services/ssh-executor.js");
  return { ...actual, executeSshCommand: vi.fn() };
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
  },
  allowedGitHubLogins: [],
}));

import { prisma } from "../src/lib/prisma.js";
import { serversRouter } from "../src/routes/servers.js";
import { executeSshCommand, SshError } from "../src/services/ssh-executor.js";
import { activeInstalls } from "../src/services/active-installs.js";
import { openRelayToken } from "../src/lib/relay-token.js";
import { sseWrites } from "./helpers/sse-writes.js";
import { Hono } from "hono";

const mServer = prisma.server as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
};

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
  name: "vps-1",
  host: "1.2.3.4",
  relayDomain: "relay.example.com",
  traefikEmail: "ops@example.com",
  sshUser: "root",
  sshPort: 22,
  sshPassword: "hunter2",
};

const asJson = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

// We deliberately exercise *only* the pre-SSE early-return paths
// (auth, validation, uniqueness conflict). Anything past the
// `prisma.server.findUnique` check enters streamSSE → executeSshCommand
// territory which is covered by the install-relay service tests and
// would require a mock SSH server to drive end-to-end here.
describe("POST /servers/install-relay (pre-SSE gates)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthenticated actor with 403", async () => {
    const res = await appFor({ userId: null, isAdmin: false }).request(
      "/servers/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(403);
    expect(mServer.findMany).not.toHaveBeenCalled();
  });

  it("non-admin reaches the uniqueness check (gate removed)", async () => {
    mServer.findMany.mockResolvedValueOnce([{ name: "private-tenant-name", host: "1.2.3.4" }]);
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    // The non-admin must NOT see another tenant's server name.
    expect(body.message).not.toContain("private-tenant-name");
    expect(body.message).not.toContain("1.2.3.4");
  });

  it.each([
    ["the host as stored", "1.2.3.4", "1.2.3.4"],
    ["a host stored with other case and a trailing dot", "Box.Example.COM.", "box.example.com"],
    ["a host typed with other case and a trailing dot", "box.example.com", "BOX.example.com."],
  ])("admin sees the rich conflict message (server name + host): %s", async (_name, stored, typed) => {
    mServer.findMany.mockResolvedValueOnce([
      { name: "other", host: "box.example.org" },
      { name: "fleet-server-3", host: stored },
    ]);
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson({ ...validBody, host: typed }),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("fleet-server-3");
    expect(body.message).toContain(typed);
  });

  it("non-admin cannot install against a literal private IP", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/install-relay",
      asJson({ ...validBody, host: "10.0.0.5" }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("private_host");
    expect(mServer.findMany).not.toHaveBeenCalled();
  });

  it("admin can install against a private IP (no host filter for admins)", async () => {
    // The admin path proceeds past the uniqueness check into streamSSE,
    // which we don't drive here — assert we got past the host filter
    // by checking that the registered servers were consulted.
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson({ ...validBody, host: "192.168.1.10" }),
    );
    // streamSSE returns 200 with text/event-stream once entered.
    expect([200, 500]).toContain(res.status); // tolerant — the SSH layer will fail in test env
    expect(mServer.findMany).toHaveBeenCalled();
  });

  it("rejects non-JSON body with 400 for non-admin", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/install-relay",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not-json",
      },
    );
    expect(res.status).toBe(400);
  });

  // Contract pin for the join in the 400 branch (servers.ts, install-relay):
  // zod issues are joined into the message with "; " and nothing else. This
  // body fails two independent checks (bad traefikEmail, no ssh credential),
  // so changing the separator, or only the separator at this site, turns
  // it red.
  it("joins the two validation issue messages with '; ' verbatim", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson({ name: "v", host: "h", traefikEmail: "nope" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "bad_request",
      message:
        "Invalid email address; exactly one of sshPassword or sshPrivateKey must be provided",
    });
  });
});

const installOkOutput = (token: string) =>
  `\n  Mode:  greenfield\n  URL:   https://relay.example.com\n  Token: ${token}\n`;
// The same lines as the progress stream shows them: the token hidden.
const shown = (lines: string[]) => lines.map((l) => (l.startsWith("  Token:") ? "  Token: <hidden>" : l));

function mockSsh({
  stdout = "",
  stderr,
  exitCode = 0,
  finished = true,
  hostKeySha256,
}: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  finished?: boolean;
  hostKeySha256?: string;
}) {
  vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
    if (hostKeySha256) opts.onHostKey?.({ algo: "ssh-host-key", sha256: hostKeySha256 });
    if (stdout && opts.onStdout) {
      for (const line of stdout.split("\n")) opts.onStdout(line);
    }
    if (stderr && opts.onStderr) {
      for (const line of stderr.split("\n")) opts.onStderr(line);
    }
    return { exitCode, finished };
  });
}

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
    if (dataStr) events.push({ event, data: JSON.parse(dataStr) });
  }
  return events;
}

describe("POST /servers/install-relay (stream): exit code of the install command", () => {
  const FETCH_LINE = "curl: (22) The requested URL returned error: 404";
  const run = async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(200);
    return readSse(res);
  };
  const errorEvents = (events: Array<{ event: string; data: any }>) =>
    events.filter((e) => e.event === "error");
  const auditActions = () =>
    vi.mocked(prisma.auditLog.create).mock.calls.map((c) => [c[0].data.action, c[0].data.detail]);

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findUnique.mockResolvedValue(null);
    mServer.create.mockResolvedValue({
      id: "srv-new",
      name: "vps-1",
      host: "1.2.3.4",
      relayUrl: "https://relay.example.com",
    });
  });

  it.each([
    { exitCode: 0, action: "server.install-relay.success", target: "vps-1 (1.2.3.4)" },
    { exitCode: 1, action: "server.install-relay.failed", target: "1.2.3.4" },
  ])("$action names a host with a user and password part by the host alone", async ({ exitCode, action, target }) => {
    const host = "root:secret-pw@1.2.3.4";
    mServer.create.mockResolvedValue({ id: "srv-new", name: "vps-1", host, relayUrl: "https://relay.example.com" });
    mockSsh({ stdout: installOkOutput("tok"), exitCode });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson({ ...validBody, host }),
    );
    await readSse(res);
    const entries = vi.mocked(prisma.auditLog.create).mock.calls.map((c) => [c[0].data.action, c[0].data.target]);
    expect(entries).toEqual([[action, target]]);
  });

  it("sends the fetch-first command: download, then run the file as root, no pipe", async () => {
    mockSsh({ stdout: installOkOutput("tok") });
    await run();
    const command = vi.mocked(executeSshCommand).mock.calls[0]?.[0]?.command ?? "";
    expect(command).toContain("curl -fsSL");
    expect(command).toContain("|| exit 97;");
    expect(command).not.toContain("| sudo");
    expect(command).not.toContain("sudo rm");
    expect(command.indexOf("curl -fsSL")).toBeLessThan(command.indexOf('sudo -E bash "$f"'));
    expect(command).toContain('sudo -E bash "$f" </dev/null || ');
  });

  it("empty output + exit 97: installer_fetch_failed with curl's line, no row", async () => {
    mockSsh({ stderr: FETCH_LINE, exitCode: 97 });
    const events = await run();
    expect(errorEvents(events)).toEqual([
      {
        event: "error",
        data: { kind: "installer_fetch_failed", message: `could not download the installer: ${FETCH_LINE}` },
      },
    ]);
    expect(events.some((e) => e.event === "done")).toBe(false);
    expect(mServer.create).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.install-relay.failed", "installer_fetch_failed"]]);
  });

  it("empty output + exit 1: installer_failed with the exit code, not url_not_found", async () => {
    mockSsh({ exitCode: 1 });
    const events = await run();
    const [err] = errorEvents(events);
    expect(err.data.kind).toBe("installer_failed");
    expect(err.data.message).toContain("code 1");
    expect(mServer.create).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.install-relay.failed", "installer_failed"]]);
  });

  it("complete URL/Token block + exit 1 is still an error, no row", async () => {
    mockSsh({ stdout: installOkOutput("late-fail-tok"), exitCode: 1 });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["installer_failed"]);
    expect(events.some((e) => e.event === "done")).toBe(false);
    expect(mServer.create).not.toHaveBeenCalled();
  });

  it("no exit code reported (-1) is a failed installer", async () => {
    mockSsh({ stdout: installOkOutput("t"), exitCode: -1 });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["installer_failed"]);
    expect(mServer.create).not.toHaveBeenCalled();
  });

  it("a command that did not finish keeps the timeout mapping", async () => {
    mockSsh({ exitCode: -1, finished: false });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["timeout"]);
    expect(mServer.create).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.install-relay.failed", "timeout"]]);
  });

  it("an over-limit run fails with output_limit_exceeded: no parse, no row, lock released", async () => {
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      // A complete URL/Token block was already streamed when the cap hit; it
      // must not be taken as an install result.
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
    expect(mServer.create).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([["server.install-relay.failed", "output_limit_exceeded"]]);
    expect(activeInstalls.size).toBe(0);
  });

  it("only the last non-empty stderr line reaches the message", async () => {
    mockSsh({ stderr: `warming up\n${FETCH_LINE}\n\n`, exitCode: 97 });
    const events = await run();
    expect(errorEvents(events)[0]?.data.message).toBe(`could not download the installer: ${FETCH_LINE}`);
  });

  it("installer_failed carries the last stderr line too", async () => {
    mockSsh({ stderr: "warming up\nboom: disk full\n", exitCode: 1 });
    const events = await run();
    expect(errorEvents(events)).toEqual([
      {
        event: "error",
        data: { kind: "installer_failed", message: "the installer exited with code 1: boom: disk full" },
      },
    ]);
  });

  it("exit 0 + valid output is unchanged: the row is created and done is sent", async () => {
    mockSsh({ stdout: installOkOutput("good-tok") });
    const events = await run();
    expect(errorEvents(events)).toEqual([]);
    expect(events.some((e) => e.event === "done")).toBe(true);
    expect(mServer.create).toHaveBeenCalledTimes(1);
    // The installer emits plaintext; the created row stores it sealed
    // (lib/relay-token.ts), never the emitted value itself.
    const storedToken = mServer.create.mock.calls[0]?.[0].data.relayToken;
    expect(storedToken).not.toBe("good-tok");
    expect(openRelayToken(storedToken)).toBe("good-tok");
    expect(auditActions()[0]?.[0]).toBe("server.install-relay.success");
  });

  // What the installer prints: the token once coloured, once under "Relay
  // Token:"; a hand-set value can contain spaces.
  it("no progress line carries the token; it is still parsed and stored", async () => {
    mockSsh({
      stdout: [
        "Using existing auth token",
        "\u001b[32mStarting the relay\u001b[0m",
        "  URL:   https://relay.example.com",
        "  Token: \u001b[1;33msecret-coloured\u001b[0m",
        "  \u001b[1mToken:\u001b[0m secret-after-coloured-label",
        // Codes inside the label.
        "  Token\u001b[0m: secret-code-before-colon",
        "  Tok\u001b[1men\u001b[0m: hand set secret value",
        "    Relay To\u001b[1mken: hand set secret value",
        // An unfinished code takes the T with it when stripped.
        "  \u001b[1;33Token: secret-unfinished-code",
        "  Token: hand set secret value",
        "relay | Token: \u001b[1;33msecret-prefixed\u001b[0m",
        "    Relay Token: hand set secret value",
        "    Relay Token: hand set\rsecret-after-carriage-return",
        "  API:       curl -s -H 'Authorization: Bearer $TOKEN' $URL/api/apps",
      ].join("\n"),
      stderr: "Token:\tsecret-on-stderr",
    });
    const events = await run();
    expect(events.filter((e) => e.event === "progress").map((e) => e.data.line)).toEqual([
      "Using existing auth token",
      "\u001b[32mStarting the relay\u001b[0m",
      "  URL:   https://relay.example.com",
      "  Token: <hidden>",
      "  Token: <hidden>",
      "  Token: <hidden>",
      "  Token: <hidden>",
      "    Relay Token: <hidden>",
      "  \u001b[1;33Token: <hidden>",
      "  Token: <hidden>",
      "relay | Token: <hidden>",
      "    Relay Token: <hidden>",
      "    Relay Token: <hidden>",
      "  API:       curl -s -H 'Authorization: Bearer $TOKEN' $URL/api/apps",
      "Token: <hidden>",
    ]);
    expect(JSON.stringify(events)).not.toContain("secret");
    expect(openRelayToken(mServer.create.mock.calls[0]?.[0].data.relayToken)).toBe("secret-coloured");
  });

  it("the stderr line quoted in the error event carries no token", async () => {
    mockSsh({ stderr: "Relay Token: secret-in-error", exitCode: 1 });
    const events = await run();
    expect(errorEvents(events)[0]?.data.message).toBe(
      "the installer exited with code 1: Relay Token: <hidden>",
    );
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  // The pinned fingerprint wins; without one the observed fingerprint is stored.
  const PINNED = `${"p".repeat(43)}=`;
  const OBSERVED = `${"o".repeat(43)}=`;
  it.each([
    { name: "no pin, key seen: stores the observed one", pin: undefined, seen: OBSERVED, stored: OBSERVED },
    { name: "pin and the same key seen: stores it", pin: PINNED, seen: PINNED, stored: PINNED },
    { name: "pin, no key reported: stores the pin", pin: PINNED, seen: undefined, stored: PINNED },
    { name: "no pin, no key reported: stores none", pin: undefined, seen: undefined, stored: undefined },
  ])("host key, $name", async ({ pin, seen, stored }) => {
    mockSsh({ stdout: installOkOutput("t"), hostKeySha256: seen });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson({ ...validBody, ...(pin ? { expectedHostKeySha256: pin } : {}) }),
    );
    await readSse(res);
    expect(vi.mocked(executeSshCommand).mock.calls[0]?.[0].expectedHostKeySha256).toBe(pin);
    expect(mServer.create.mock.calls[0]?.[0].data.hostKeySha256).toBe(stored);
  });

  it("exit 0 + output without a URL keeps today's parse error", async () => {
    mockSsh({ stdout: "nothing useful\n" });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["url_not_found"]);
    expect(mServer.create).not.toHaveBeenCalled();
  });
});

// The installer's output is forwarded to the browser as it arrives, one write
// at a time, so a client that does not read holds one pending write and the
// queued raw lines, not one pending write per line.
describe("POST /servers/install-relay (stream): progress and a client that does not read", () => {
  const buildLines = (n: number, width: number) =>
    Array.from({ length: n }, (_, i) => `build step ${i}`.padEnd(width, "."));
  const progressLines = (events: Array<{ event: string; data: any }>) =>
    events.filter((e) => e.event === "progress").map((e) => e.data.line as string);
  const request = () =>
    appFor({ userId: null, isAdmin: true }).request("/servers/install-relay", asJson(validBody));

  beforeEach(() => {
    vi.clearAllMocks();
    sseWrites.reset();
    mServer.findUnique.mockResolvedValue(null);
    mServer.create.mockResolvedValue({
      id: "srv-new",
      name: "vps-1",
      host: "1.2.3.4",
      relayUrl: "https://relay.example.com",
    });
  });

  it("a client that reads gets every line of a 2 MB delivery in one tick, in order, then done", async () => {
    const lines = buildLines(20000, 100);
    const tail = installOkOutput("t").split("\n");
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of [...lines, ...tail]) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const events = await readSse(await request());
    expect(progressLines(events)).toEqual([...lines, ...shown(tail)]);
    expect(events[events.length - 1]?.event).toBe("done");
  });

  it("progress events keep the stream each line came from, interleaved in the order sent", async () => {
    const tail = installOkOutput("t").split("\n");
    const sent: Array<{ stream: "stdout" | "stderr"; line: string }> = [
      { stream: "stdout", line: "out 1" },
      { stream: "stderr", line: "err 1" },
      { stream: "stderr", line: "err 2" },
      { stream: "stdout", line: "out 2" },
      ...tail.map((line) => ({ stream: "stdout" as const, line })),
    ];
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const { stream, line } of sent) (stream === "stdout" ? opts.onStdout : opts.onStderr)?.(line);
      return { exitCode: 0, finished: true };
    });
    const events = await readSse(await request());
    expect(events.filter((e) => e.event === "progress").map((e) => e.data)).toEqual(
      sent.map(({ stream, line }) => ({ stream, line: shown([line])[0] })),
    );
  });

  it("a stalled client: one pending write however many lines, the token is stored meanwhile, then every line and the final event", async () => {
    const lines = buildLines(5000, 1000);
    const tail = installOkOutput("stalled-tok").split("\n");
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of [...lines, ...tail]) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const res = await request();
    // The client has not read a byte; the route still finishes its own work.
    await vi.waitFor(() => expect(mServer.create).toHaveBeenCalledTimes(1));
    expect(openRelayToken(mServer.create.mock.calls[0]?.[0].data.relayToken)).toBe("stalled-tok");
    expect(sseWrites.maxPending).toBe(1);
    expect(sseWrites.pending).toBe(1);

    const events = await readSse(res);
    expect(progressLines(events)).toEqual([...lines, ...shown(tail)]);
    expect(events[events.length - 1]?.event).toBe("done");
    expect(sseWrites.maxPending).toBe(1);
  });

  it("a stalled client still gets the error event after all progress when the install fails", async () => {
    const lines = buildLines(3000, 1000);
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of lines) opts.onStderr?.(line);
      return { exitCode: 1, finished: true };
    });
    const res = await request();
    await vi.waitFor(() => expect(vi.mocked(prisma.auditLog.create)).toHaveBeenCalled());
    const events = await readSse(res);
    expect(progressLines(events)).toEqual(lines);
    const last = events[events.length - 1]!;
    expect(last.event).toBe("error");
    expect(last.data.kind).toBe("installer_failed");
    expect(last.data.message).toContain("build step 2999");
    expect(activeInstalls.size).toBe(0);
  });

  it("a client that disconnects while stalled: the install ends, the lock is released and the queue is let go", async () => {
    const lines = buildLines(5000, 1000);
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of [...lines, ...installOkOutput("gone-tok").split("\n")]) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const res = await request();
    await vi.waitFor(() => expect(mServer.create).toHaveBeenCalledTimes(1));
    await res.body!.cancel();
    await vi.waitFor(() => expect(activeInstalls.size).toBe(0));
    // The row was stored, and the writer stopped instead of walking the queue.
    expect(openRelayToken(mServer.create.mock.calls[0]?.[0].data.relayToken)).toBe("gone-tok");
    expect(sseWrites.started).toBeLessThan(lines.length / 10);
  });
});

describe("server routes: text the database cannot store", () => {
  const stored = { id: "srv-a", name: "vps-1", host: "a.example", userId: null, relayUrl: null, relayToken: null, sshKeyPath: null };

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findUnique.mockResolvedValue(null);
    mServer.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "srv-new", ...data }));
    // What the database does with such a value.
    vi.mocked(prisma.server.update).mockRejectedValue(new Error("invalid byte sequence"));
  });

  const send = (method: string, path: string, body: unknown) =>
    appFor({ userId: null, isAdmin: true }).request(path, { ...asJson(body), method });

  const server = { name: "vps-1", host: "a.example" };
  const NUL = "a\u0000";
  const LONE = "a\ud800";
  const fields: Array<[string, Record<string, unknown>]> = [
    ["name", { name: NUL }],
    ["name", { name: LONE }],
    ["host", { host: NUL }],
    ["host", { host: LONE }],
    ["sshKeyPath", { sshKeyPath: NUL }],
    ["sshKeyPath", { sshKeyPath: LONE }],
    ["relayUrl", { relayUrl: "https://relay.example/\u0000x" }],
    ["relayUrl", { relayUrl: "https://relay.example/\ud800x" }],
  ];

  it.each<[string, string, Record<string, unknown>, string]>([
    ...fields.map(([field, override]): [string, string, Record<string, unknown>, string] => ["POST", "/servers", { ...server, ...override }, field]),
    ...fields.map(([field, override]): [string, string, Record<string, unknown>, string] => ["PATCH", "/servers/srv-a", override, field]),
    ["POST", "/servers/install-relay", { ...validBody, name: NUL }, "name"],
    ["POST", "/servers/install-relay", { ...validBody, host: LONE }, "host"],
    ["POST", "/servers/probe-vps", { ...validBody, host: NUL }, "host"],
  ])("%s %s with %j: 400, no lookup, write or SSH", async (method, path, body, field) => {
    if (method === "PATCH") mServer.findUnique.mockResolvedValue(stored);

    const res = await send(method, path, body);

    expect(res.status).toBe(400);
    expect(await res.text()).toContain(`${field} must not contain a NUL character or an unpaired surrogate`);
    expect(mServer.findUnique).not.toHaveBeenCalled();
    expect(mServer.create).not.toHaveBeenCalled();
    expect(prisma.server.update).not.toHaveBeenCalled();
    expect(executeSshCommand).not.toHaveBeenCalled();
  });

  it("POST /servers with an emoji in the name, a valid surrogate pair, creates the server", async () => {
    const res = await send("POST", "/servers", { ...server, name: "box \u{1F680}" });

    expect(res.status).toBe(201);
    expect(mServer.create.mock.calls[0][0].data.name).toBe("box \u{1F680}");
  });
});
