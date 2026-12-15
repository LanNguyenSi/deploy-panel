import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findUnique: vi.fn(),
      create: vi.fn(),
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
import { PROGRESS_UNSENT_MAX_BYTES } from "../src/lib/progress-relay.js";
import { Hono } from "hono";

const mServer = prisma.server as unknown as {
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
    expect(mServer.findUnique).not.toHaveBeenCalled();
  });

  it("non-admin reaches the uniqueness check (gate removed)", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-existing",
      name: "private-tenant-name",
      host: "1.2.3.4",
    });
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    // The non-admin must NOT see another tenant's server name.
    expect(body.message).not.toContain("private-tenant-name");
    expect(body.message).not.toContain("1.2.3.4");
    expect(mServer.findUnique).toHaveBeenCalledWith({ where: { host: "1.2.3.4" } });
  });

  it("admin sees the rich conflict message (server name + host)", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-existing",
      name: "fleet-server-3",
      host: "1.2.3.4",
    });
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson(validBody),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("fleet-server-3");
    expect(body.message).toContain("1.2.3.4");
  });

  it("non-admin cannot install against a literal private IP", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/install-relay",
      asJson({ ...validBody, host: "10.0.0.5" }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("private_host");
    expect(mServer.findUnique).not.toHaveBeenCalled();
  });

  it("admin can install against a private IP (no host filter for admins)", async () => {
    mServer.findUnique.mockResolvedValue(null);
    // The admin path proceeds past the uniqueness check into streamSSE,
    // which we don't drive here — assert we got past the host filter
    // by checking that findUnique was consulted.
    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers/install-relay",
      asJson({ ...validBody, host: "192.168.1.10" }),
    );
    // streamSSE returns 200 with text/event-stream once entered.
    expect([200, 500]).toContain(res.status); // tolerant — the SSH layer will fail in test env
    expect(mServer.findUnique).toHaveBeenCalledWith({ where: { host: "192.168.1.10" } });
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

function mockSsh({
  stdout = "",
  stderr,
  exitCode = 0,
  finished = true,
}: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  finished?: boolean;
}) {
  vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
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

  it("exit 0 + output without a URL keeps today's parse error", async () => {
    mockSsh({ stdout: "nothing useful\n" });
    const events = await run();
    expect(errorEvents(events).map((e) => e.data.kind)).toEqual(["url_not_found"]);
    expect(mServer.create).not.toHaveBeenCalled();
  });
});

// The installer's output is forwarded to the browser as it arrives, but a
// client that does not read must not make the panel hold every line.
describe("POST /servers/install-relay (stream): progress and a client that falls behind", () => {
  // Enough lines of this size to pass the unsent cap several times over.
  const BIG = 1000;
  const NOTE = /^\.\.\. (\d+) output lines? left out/;
  const buildLines = (n: number, width = BIG) =>
    Array.from({ length: n }, (_, i) => `build step ${i}`.padEnd(width, "."));
  const progressOf = (events: Array<{ event: string; data: any }>) =>
    events.filter((e) => e.event === "progress");
  const request = () =>
    appFor({ userId: null, isAdmin: true }).request("/servers/install-relay", asJson(validBody));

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

  it("a client that reads late: progress is bounded, the note counts what was left out, the token is still stored and done comes last", async () => {
    const lines = buildLines(5000);
    const tail = installOkOutput("stalled-tok").split("\n");
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of [...lines, ...tail]) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const res = await request();
    // The client has not read a byte; the route still finishes its own work.
    await vi.waitFor(() => expect(mServer.create).toHaveBeenCalledTimes(1));
    expect(openRelayToken(mServer.create.mock.calls[0]?.[0].data.relayToken)).toBe("stalled-tok");

    const raw = await res.text();
    const events = await readSse(new Response(raw));
    const progress = progressOf(events);
    const notes = progress.filter((e) => NOTE.test(e.data.line));
    expect(notes).toHaveLength(1);
    const sent = progress.filter((e) => !NOTE.test(e.data.line));
    expect(sent.length).toBeLessThan(lines.length / 2);
    expect(raw.length).toBeLessThan(PROGRESS_UNSENT_MAX_BYTES + 64 * 1024);
    // What was sent is in order from the start; sent plus left out is everything.
    expect(sent.map((e) => e.data.line)).toEqual(lines.slice(0, sent.length));
    expect(sent[0]?.data.stream).toBe("stdout");
    expect(Number(NOTE.exec(notes[0]!.data.line)![1])).toBe(lines.length + tail.length - sent.length);
    // The note precedes the final event, which is present and last.
    expect(events.indexOf(notes[0]!)).toBeLessThan(events.findIndex((e) => e.event === "done"));
    expect(events[events.length - 1]?.event).toBe("done");
  });

  it("a client that reads: every line arrives in order and there is no note", async () => {
    const lines = buildLines(300, 100);
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const [i, line] of [...lines, ...installOkOutput("t").split("\n")].entries()) {
        opts.onStdout?.(line);
        if (i % 10 === 9) await new Promise((r) => setImmediate(r));
      }
      return { exitCode: 0, finished: true };
    });
    const events = await readSse(await request());
    const sent = progressOf(events).map((e) => e.data.line);
    expect(sent.slice(0, lines.length)).toEqual(lines);
    expect(sent.some((l) => NOTE.test(l))).toBe(false);
    expect(events[events.length - 1]?.event).toBe("done");
  });

  it("a client that reads gets every line of one big delivery, with no note", async () => {
    // 16000 lines of 5 characters in one synchronous burst: far more events
    // than the old 256 KiB cap held, well inside what one read can deliver.
    const lines = Array.from({ length: 16000 }, (_, i) => String(10000 + i).slice(0, 5));
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of [...lines, ...installOkOutput("t").split("\n")]) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const events = await readSse(await request());
    const sent = progressOf(events).map((e) => e.data.line);
    expect(sent.slice(0, lines.length)).toEqual(lines);
    expect(sent.some((l) => NOTE.test(l))).toBe(false);
    expect(events[events.length - 1]?.event).toBe("done");
  });

  it("one line larger than the cap reaches a client that reads", async () => {
    const huge = "x".repeat(PROGRESS_UNSENT_MAX_BYTES + 1024 * 1024);
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      opts.onStdout?.(huge);
      for (const line of installOkOutput("t").split("\n")) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const events = await readSse(await request());
    expect(progressOf(events)[0]?.data.line).toBe(huge);
    expect(events[events.length - 1]?.event).toBe("done");
  });

  it("a client that stalls, catches up and gets more: the note sits between the two groups with the right count", async () => {
    const first = buildLines(5000);
    const second = buildLines(10, 50).map((l) => `later ${l}`);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let firstGroupDone!: () => void;
    const firstGroup = new Promise<void>((r) => (firstGroupDone = r));
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of first) opts.onStdout?.(line);
      firstGroupDone();
      await gate;
      for (const line of [...second, ...installOkOutput("t").split("\n")]) opts.onStdout?.(line);
      return { exitCode: 0, finished: true };
    });
    const res = await request();
    await firstGroup;
    // Read until the note for the first group has arrived, then let the
    // installer go on.
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!/left out[^]*\n\n/.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    release();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const events = await readSse(new Response(text));
    const lineOf = (e: { data: any }) => e.data.line as string;
    const noteAt = events.findIndex((e) => e.event === "progress" && NOTE.test(lineOf(e)));
    const before = events.slice(0, noteAt).map(lineOf);
    expect(before).toEqual(first.slice(0, before.length));
    expect(Number(NOTE.exec(lineOf(events[noteAt]!))![1])).toBe(first.length - before.length);
    const after = events.slice(noteAt + 1).filter((e) => e.event === "progress").map(lineOf);
    expect(after.slice(0, second.length)).toEqual(second);
    expect(events[events.length - 1]?.event).toBe("done");
    expect(events.filter((e) => NOTE.test(e.data.line ?? ""))).toHaveLength(1);
  });

  it("a stalled client still gets the error event after the note when the install fails", async () => {
    vi.mocked(executeSshCommand).mockImplementation(async (opts) => {
      for (const line of buildLines(5000)) opts.onStderr?.(line);
      return { exitCode: 1, finished: true };
    });
    const res = await request();
    await vi.waitFor(() => expect(vi.mocked(prisma.auditLog.create)).toHaveBeenCalled());
    const events = await readSse(res);
    const last = events[events.length - 1]!;
    expect(last.event).toBe("error");
    expect(last.data.kind).toBe("installer_failed");
    expect(last.data.message).toContain("build step 4999");
    expect(progressOf(events).some((e) => NOTE.test(e.data.line))).toBe(true);
    expect(activeInstalls.size).toBe(0);
  });
});
