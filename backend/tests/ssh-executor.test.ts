import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, type ConnectConfig } from "ssh2";
import {
  classifyConnectionError,
  executeSshCommand,
  SSH_OUTPUT_MAX_BYTES,
  SSH_OUTPUT_MAX_LINES,
  SshError,
  SshTimeoutError,
} from "../src/services/ssh-executor.js";
import {
  startMockSshServer,
  type StartedMockServer,
} from "./helpers/mock-ssh-server.js";

describe("executeSshCommand — ssh2 mock server integration", () => {
  let mock: StartedMockServer;

  afterEach(async () => {
    await mock?.close();
    vi.restoreAllMocks();
  });

  it("runs a command to completion, streams stdout, returns exit 0", async () => {
    mock = await startMockSshServer({
      acceptAuth: (ctx) => ctx.method === "password" && ctx.password === "correct",
      onExec: ({ emitStdout, exit }) => {
        emitStdout("hello\nworld\n");
        exit(0);
      },
    });
    const stdoutLines: string[] = [];
    const result = await executeSshCommand({
      host: "127.0.0.1",
      port: mock.port,
      user: "tester",
      auth: { kind: "password", password: "correct" },
      command: "echo hello; echo world",
      onStdout: (line) => stdoutLines.push(line),
      acceptAnyHostKey: true,
    });
    expect(result).toEqual({ exitCode: 0, finished: true });
    expect(stdoutLines).toEqual(["hello", "world"]);
  });

  it("streams stderr separately from stdout", async () => {
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ emitStdout, emitStderr, exit }) => {
        emitStdout("out-line\n");
        emitStderr("err-line\n");
        exit(0);
      },
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    await executeSshCommand({
      host: "127.0.0.1",
      port: mock.port,
      user: "tester",
      auth: { kind: "password", password: "anything" },
      command: "script",
      onStdout: (l) => stdout.push(l),
      onStderr: (l) => stderr.push(l),
      acceptAnyHostKey: true,
    });
    expect(stdout).toEqual(["out-line"]);
    expect(stderr).toEqual(["err-line"]);
  });

  it("surfaces a non-zero exit code without throwing", async () => {
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ emitStderr, exit }) => {
        emitStderr("install failed\n");
        exit(7);
      },
    });
    const result = await executeSshCommand({
      host: "127.0.0.1",
      port: mock.port,
      user: "tester",
      auth: { kind: "password", password: "anything" },
      command: "false",
      acceptAnyHostKey: true,
    });
    // A non-zero exit is a valid outcome: the command ran, it just
    // failed. The caller decides whether to treat that as a user-visible
    // error (install failed) or a soft state (e.g. preflight said no).
    expect(result).toEqual({ exitCode: 7, finished: true });
  });

  it("rejects with auth_failed on wrong password", async () => {
    mock = await startMockSshServer({
      acceptAuth: (ctx) => ctx.method === "password" && ctx.password === "correct",
      onExec: () => {},
    });
    await expect(
      executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "WRONG" },
        command: "echo never-runs",
        acceptAnyHostKey: true,
      }),
    ).rejects.toMatchObject({ kind: "auth_failed" });
  });

  it("rejects with timeout when the command never finishes", async () => {
    const signals: string[] = [];
    mock = await startMockSshServer({
      acceptAuth: () => true,
      // onExec never calls exit() — command hangs on the server side.
      onExec: () => {},
      onSignal: (name) => signals.push(name),
    });
    const start = Date.now();
    await expect(
      executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "anything" },
        command: "sleep 9999",
        timeoutMs: 400,
        acceptAnyHostKey: true,
      }),
    ).rejects.toBeInstanceOf(SshTimeoutError);
    const elapsed = Date.now() - start;
    // The timeout fires at ~400ms; allow a generous upper bound for
    // the teardown + reject to propagate without being flaky.
    expect(elapsed).toBeLessThan(2000);
    // The watchdog asks the remote command to stop before it closes the
    // connection.
    await new Promise((r) => setTimeout(r, 200));
    expect(signals).toEqual(["TERM"]);
  });

  it("source never imports fs / path / os (no disk or env surface)", async () => {
    // Belt-and-braces: the executor's security posture demands that
    // credentials never land on disk (writeFile, tempfile, …) or leak
    // via environment inspection (path joins, os.tmpdir, …). ESM
    // prevents reliable runtime-spy verification (vitest's spyOn fails
    // on fs namespace exports) so we assert against the source text
    // instead. If a future change legitimately needs fs (e.g. SSH-agent
    // integration), the new import path is explicit and reviewable —
    // this test becomes the conversation-starter, not a blocker.
    const fsp = await import("node:fs/promises");
    const { resolve } = await import("node:path");
    const src = await fsp.readFile(
      resolve(__dirname, "../src/services/ssh-executor.ts"),
      "utf8",
    );
    const bannedImports = [
      'from "node:fs"',
      'from "node:fs/promises"',
      'from "node:path"',
      'from "node:os"',
      'require("node:fs")',
      'require("node:fs/promises")',
      'require("node:os")',
    ];
    for (const banned of bannedImports) {
      expect(src, `ssh-executor must not depend on ${banned}`).not.toContain(banned);
    }
    // ESM-purity guard. The backend is `"type": "module"` in prod; any
    // `require(...)` in this file compiles fine but throws
    // `ReferenceError: require is not defined` at runtime on the first
    // call. Vitest's transform provides a shim, so the mocked-SSH tests
    // above passed for weeks with a hidden `require("node:crypto")`.
    // This regex catches the regression at source-lint time. Named
    // imports at the top of the file are the supported path.
    expect(src, "ssh-executor must not use require(...) — ESM-only module").not.toMatch(
      /\brequire\s*\(/,
    );
  });

  it("reports the host-key fingerprint via onHostKey on first contact", async () => {
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ exit }) => exit(0),
    });
    const fingerprints: Array<{ algo: string; sha256: string }> = [];
    await executeSshCommand({
      host: "127.0.0.1",
      port: mock.port,
      user: "tester",
      auth: { kind: "password", password: "x" },
      command: "true",
      acceptAnyHostKey: true,
      onHostKey: (fp) => fingerprints.push(fp),
    });
    expect(fingerprints.length).toBe(1);
    // SHA-256 digests are 32 bytes → 44 base64 chars (including padding).
    expect(fingerprints[0].sha256).toMatch(/^[A-Za-z0-9+/=]{40,}$/);
  });

  it("password path sets authHandler with Buffer and leaves config.password undefined", async () => {
    // Spy on Client.prototype.connect to capture the ConnectConfig that
    // buildConnectConfig assembles. We do not replace the implementation —
    // spyOn wraps the original so the real ssh2 handshake still fires.
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ exit }) => exit(0),
    });
    const connectSpy = vi.spyOn(Client.prototype, "connect");

    await executeSshCommand({
      host: "127.0.0.1",
      port: mock.port,
      user: "tester",
      auth: { kind: "password", password: "s3cr3t" },
      command: "true",
      acceptAnyHostKey: true,
    });

    expect(connectSpy).toHaveBeenCalledOnce();
    const capturedConfig = connectSpy.mock.calls[0][0] as ConnectConfig;

    // The hardened path must use authHandler, not a plain string on config.
    expect(capturedConfig.authHandler, "authHandler should be a function").toBeTypeOf("function");
    expect(capturedConfig.password, "config.password must not be set (Buffer stays in authHandler)").toBeUndefined();
  });

  it("authHandler forwards a Buffer (not a plain string) to cb on first invocation", () => {
    // Mutation-confirm: call the captured authHandler with a spy and assert
    // that the credential object forwarded to cb carries a Buffer password.
    //
    // This runs in its own `it` so afterEach → vi.restoreAllMocks() delivers
    // a clean spy with no prior call history. The `triedPassword` flag in the
    // authHandler closure stays false because Client.connect is a no-op and
    // ssh2 never invokes the handler itself.
    //
    // The promise returned by executeSshCommand will never resolve (connect
    // is a no-op so no events fire). It is suppressed with .catch(() => {});
    // the pending internal timer is .unref()'d inside executeSshCommand so it
    // does not block the test runner.
    const cbSpy = vi.fn();
    const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementationOnce(
      function (_config: ConnectConfig) {
        /* no-op — captures config without opening a TCP connection */
      } as unknown as (config: ConnectConfig) => void,
    );

    // connect() is called synchronously inside the Promise constructor, so
    // connectSpy is already populated by the time this line returns.
    executeSshCommand({
      host: "127.0.0.1",
      port: 22,
      user: "tester",
      auth: { kind: "password", password: "s3cr3t" },
      command: "true",
      acceptAnyHostKey: true,
      timeoutMs: 60_000,
    }).catch(() => {});

    expect(connectSpy).toHaveBeenCalledOnce();
    const capturedConfig = connectSpy.mock.calls[0][0] as ConnectConfig;

    // Invoke the handler for the first time (triedPassword=false on this fresh closure).
    (capturedConfig.authHandler as unknown as (
      methodsLeft: null,
      partial: boolean,
      cb: typeof cbSpy,
    ) => void)(null, false, cbSpy);

    expect(cbSpy).toHaveBeenCalledOnce();
    const arg = cbSpy.mock.calls[0][0] as { type: string; password: unknown };
    expect(arg.type).toBe("password");
    expect(
      Buffer.isBuffer(arg.password),
      "password credential must be a Buffer, not a plain string",
    ).toBe(true);
  });
});

describe("executeSshCommand — output limit", () => {
  let mock: StartedMockServer;
  const LIMIT = 1024;

  afterEach(async () => {
    await mock?.close();
    vi.restoreAllMocks();
  });

  const run = (
    onExec: Parameters<typeof startMockSshServer>[0]["onExec"],
    extra: {
      onStdout?: (l: string) => void;
      onStderr?: (l: string) => void;
      maxOutputBytes?: number;
      maxOutputLines?: number;
    } = {},
  ) =>
    startMockSshServer({ acceptAuth: () => true, onExec }).then((m) => {
      mock = m;
      return executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "anything" },
        command: "script",
        acceptAnyHostKey: true,
        maxOutputBytes: LIMIT,
        ...extra,
      });
    });

  it("pins the default cap at 4 MiB", () => {
    expect(SSH_OUTPUT_MAX_BYTES).toBe(4 * 1024 * 1024);
  });

  it("rejects when many short lines cross the limit, forwarding none of the crossing chunk", async () => {
    const lines: string[] = [];
    await expect(
      run(
        ({ emitStdout }) => {
          emitStdout("ok\n");
          emitStdout("x\n".repeat(LIMIT)); // 2048 bytes in one chunk
        },
        { onStdout: (l) => lines.push(l) },
      ),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    expect(lines).toEqual(["ok"]);
  });

  it("rejects on one line without a newline (the remainder buffer is bounded too)", async () => {
    const lines: string[] = [];
    await expect(
      run(({ emitStdout }) => emitStdout("y".repeat(LIMIT + 1)), {
        onStdout: (l) => lines.push(l),
      }),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    expect(lines).toEqual([]);
  });

  it("counts stdout and stderr together when each stream alone is under the limit", async () => {
    const out: string[] = [];
    const err: string[] = [];
    await expect(
      run(
        ({ emitStdout, emitStderr }) => {
          emitStdout("o".repeat(599) + "\n"); // 600 bytes
          // 600 + 600 > 1024, each stream alone is under it
          setTimeout(() => emitStderr("e".repeat(599) + "\n"), 50);
        },
        { onStdout: (l) => out.push(l), onStderr: (l) => err.push(l) },
      ),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    expect(out).toEqual(["o".repeat(599)]);
    expect(err).toEqual([]);
  });

  it("calls no hook after the rejection", async () => {
    const lines: string[] = [];
    const stderrLines: string[] = [];
    let emit: ((s: string) => void) | undefined;
    let emitErr: ((s: string) => void) | undefined;
    await expect(
      run(
        ({ emitStdout, emitStderr }) => {
          emit = emitStdout;
          emitErr = emitStderr;
          emitStdout("a\n");
          emitStdout("z".repeat(LIMIT));
        },
        { onStdout: (l) => lines.push(l), onStderr: (l) => stderrLines.push(l) },
      ),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    emit?.("late\n");
    emitErr?.("late\n");
    await new Promise((r) => setTimeout(r, 150));
    expect(lines).toEqual(["a"]);
    expect(stderrLines).toEqual([]);
  });

  it("signals the remote command with TERM when the limit is hit", async () => {
    const signals: string[] = [];
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ emitStdout }) => emitStdout("s".repeat(LIMIT + 1)),
      onSignal: (name) => signals.push(name),
    });
    await expect(
      executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "anything" },
        command: "script",
        acceptAnyHostKey: true,
        maxOutputBytes: LIMIT,
      }),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    await new Promise((r) => setTimeout(r, 200));
    expect(signals).toEqual(["TERM"]);
  });

  it("output of exactly the limit resolves; one byte more rejects", async () => {
    const lines: string[] = [];
    const result = await run(
      ({ emitStdout, exit }) => {
        emitStdout("a".repeat(511) + "\n");
        emitStdout("b".repeat(511) + "\n");
        exit(0);
      },
      { onStdout: (l) => lines.push(l) },
    );
    expect(result).toEqual({ exitCode: 0, finished: true });
    expect(lines).toEqual(["a".repeat(511), "b".repeat(511)]);
    await mock.close();

    await expect(
      run(({ emitStdout, exit }) => {
        emitStdout("a".repeat(511) + "\n");
        emitStdout("b".repeat(512) + "\n");
        exit(0);
      }),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
  });

  it("counts bytes, not characters: 342 euro signs (1026 bytes) exceed 1024, 341 plus a newline (1024 bytes) fit", async () => {
    await expect(
      run(({ emitStdout }) => emitStdout("\u20ac".repeat(342))),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    await mock.close();

    const lines: string[] = [];
    const result = await run(
      ({ emitStdout, exit }) => {
        emitStdout("\u20ac".repeat(341) + "\n");
        exit(0);
      },
      { onStdout: (l) => lines.push(l) },
    );
    expect(result).toEqual({ exitCode: 0, finished: true });
    expect(lines).toEqual(["\u20ac".repeat(341)]);
  });

  it("the error names the limit in bytes and is a plain SshError, not a timeout", async () => {
    const err = await run(({ emitStdout }) => emitStdout("q".repeat(LIMIT + 1))).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SshError);
    expect(err).not.toBeInstanceOf(SshTimeoutError);
    expect((err as SshError).message).toContain(String(LIMIT));
  });

  it("the default limit applies when maxOutputBytes is not passed", async () => {
    // Just over 4 MiB in one write; the explicit option is left out.
    const big = "w".repeat(SSH_OUTPUT_MAX_BYTES + 1);
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ emitStdout }) => emitStdout(big),
    });
    await expect(
      executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "anything" },
        command: "script",
        acceptAnyHostKey: true,
      }),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
  });

  it("pins the default line cap at 20,000", () => {
    expect(SSH_OUTPUT_MAX_LINES).toBe(20_000);
  });

  it("rejects newline-only output that is far below the byte cap but above the line cap", async () => {
    const lines: string[] = [];
    await expect(
      run(
        ({ emitStdout }) => {
          emitStdout("\n\n\n\n\n\n"); // 6 bytes, 6 lines
        },
        { onStdout: (l) => lines.push(l), maxOutputLines: 5 },
      ),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    // The crossing line is not forwarded, the five before it are.
    expect(lines).toHaveLength(5);
  });

  it("names the line limit in the error", async () => {
    const err = await run(({ emitStdout }) => emitStdout("\n\n\n"), {
      maxOutputLines: 2,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SshError);
    expect((err as SshError).message).toContain("2 lines");
  });

  it("output of exactly the line cap resolves; a trailing remainder without newline is not a line", async () => {
    const lines: string[] = [];
    const result = await run(
      ({ emitStdout, exit }) => {
        emitStdout("a\nb\nc\nd\ne\nrest-without-newline");
        exit(0);
      },
      { onStdout: (l) => lines.push(l), maxOutputLines: 5 },
    );
    expect(result).toEqual({ exitCode: 0, finished: true });
    expect(lines).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("counts stdout and stderr lines together", async () => {
    const out: string[] = [];
    const err: string[] = [];
    await expect(
      run(
        ({ emitStdout, emitStderr }) => {
          emitStdout("o1\no2\no3\n"); // 3 lines, under the cap of 5
          // 3 + 3 > 5, stderr alone is under it
          setTimeout(() => emitStderr("e1\ne2\ne3\n"), 50);
        },
        {
          onStdout: (l) => out.push(l),
          onStderr: (l) => err.push(l),
          maxOutputLines: 5,
        },
      ),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    expect(out).toEqual(["o1", "o2", "o3"]);
    expect(err).toEqual(["e1", "e2"]);
  });

  it("calls no hook after the line limit rejected the call", async () => {
    const lines: string[] = [];
    let emit: ((s: string) => void) | undefined;
    await expect(
      run(
        ({ emitStdout }) => {
          emit = emitStdout;
          emitStdout("1\n2\n3\n4\n");
        },
        { onStdout: (l) => lines.push(l), maxOutputLines: 2 },
      ),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    emit?.("late\nlater\n");
    await new Promise((r) => setTimeout(r, 150));
    expect(lines).toEqual(["1", "2"]);
  });

  it("signals the remote command with TERM when the line limit is hit", async () => {
    const signals: string[] = [];
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ emitStdout }) => emitStdout("\n\n\n"),
      onSignal: (name) => signals.push(name),
    });
    await expect(
      executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "anything" },
        command: "script",
        acceptAnyHostKey: true,
        maxOutputLines: 2,
      }),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    await new Promise((r) => setTimeout(r, 200));
    expect(signals).toEqual(["TERM"]);
  });

  it("the default line limit applies when maxOutputLines is not passed", async () => {
    // 20,001 newlines are 20 KB, far below the default byte cap.
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ emitStdout }) => emitStdout("\n".repeat(SSH_OUTPUT_MAX_LINES + 1)),
    });
    await expect(
      executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "anything" },
        command: "script",
        acceptAnyHostKey: true,
      }),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });
    await mock.close();

    // Exactly the default number of lines resolves.
    mock = await startMockSshServer({
      acceptAuth: () => true,
      onExec: ({ emitStdout, exit }) => {
        emitStdout("\n".repeat(SSH_OUTPUT_MAX_LINES));
        exit(0);
      },
    });
    await expect(
      executeSshCommand({
        host: "127.0.0.1",
        port: mock.port,
        user: "tester",
        auth: { kind: "password", password: "anything" },
        command: "script",
        acceptAnyHostKey: true,
      }),
    ).resolves.toEqual({ exitCode: 0, finished: true });
  });

  it("zeroes the credential buffer and ends the client on the limit path", async () => {
    const origConnect = Client.prototype.connect;
    let sent: { password?: Buffer } | undefined;
    vi.spyOn(Client.prototype, "connect").mockImplementationOnce(function (
      this: Client,
      config: ConnectConfig,
    ) {
      const handler = config.authHandler as unknown as (
        m: null,
        p: boolean,
        cb: (a: { password?: Buffer }) => void,
      ) => void;
      config.authHandler = ((m: null, p: boolean, cb: (a: unknown) => void) =>
        handler(m, p, (a) => {
          sent = a;
          cb(a);
        })) as unknown as ConnectConfig["authHandler"];
      return origConnect.call(this, config);
    } as unknown as typeof Client.prototype.connect);
    const endSpy = vi.spyOn(Client.prototype, "end");

    await expect(
      run(({ emitStdout }) => emitStdout("k".repeat(LIMIT + 1))),
    ).rejects.toMatchObject({ kind: "output_limit_exceeded" });

    expect(sent?.password).toBeInstanceOf(Buffer);
    expect([...(sent?.password as Buffer)].every((b) => b === 0)).toBe(true);
    expect(endSpy).toHaveBeenCalled();
  });
});

describe("executeSshCommand output limit validation", () => {
  // No server: the call must throw before it connects, so the unreachable
  // port is never dialled.
  const base = {
    host: "127.0.0.1",
    port: 1,
    user: "tester",
    auth: { kind: "password", password: "anything" } as const,
    command: "script",
    acceptAnyHostKey: true,
  };
  const rejected: Array<[string, number]> = [
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["beyond the safe integer range", 2 ** 60],
  ];

  describe.each([["maxOutputBytes"], ["maxOutputLines"]] as const)("%s", (option) => {
    it.each(rejected)("rejects %s with a TypeError before connecting", async (_label, value) => {
      const connect = vi.spyOn(Client.prototype, "connect");
      try {
        await expect(executeSshCommand({ ...base, [option]: value })).rejects.toBeInstanceOf(
          TypeError,
        );
        expect(connect).not.toHaveBeenCalled();
      } finally {
        connect.mockRestore();
      }
    });
  });
});

describe("executeSshCommand — error shape", () => {
  it("SshError keeps its discriminant on instanceof / kind", () => {
    const err = new SshError("nope", "auth_failed");
    expect(err.kind).toBe("auth_failed");
    expect(err).toBeInstanceOf(SshError);
  });
});

describe("classifyConnectionError", () => {
  it("maps a probe-pin mismatch flag to host_key_rejected regardless of message", () => {
    const result = classifyConnectionError(new Error("ECONNRESET"), true);
    expect(result.kind).toBe("host_key_rejected");
  });

  it.each([
    "Host key verification failed",
    "host key does not match the pinned fingerprint",
    "remote host key fingerprint changed",
    // 'fingerprint'-only message (no 'host key' / 'known_hosts' token) so the
    // `fingerprint` alternation is covered on its own.
    "server fingerprint mismatch detected",
    "key not present in known_hosts",
  ])("maps a host-key-shaped ssh2 error message to host_key_rejected: %s", (message) => {
    const result = classifyConnectionError(new Error(message), false);
    expect(result.kind).toBe("host_key_rejected");
    // The original ssh2 message is preserved so the caller can show it.
    expect(result.message).toBe(message);
  });

  it("maps a client-authentication level error to auth_failed", () => {
    const err = Object.assign(new Error("All configured authentication methods failed"), {
      level: "client-authentication",
    });
    expect(classifyConnectionError(err, false).kind).toBe("auth_failed");
  });

  it("prefers auth_failed over host_key_rejected when an auth message also matches the host-key shape", () => {
    // A client-authentication failure must win even if its message text would
    // otherwise match HOST_KEY_ERROR_RE — guards the branch ordering.
    const err = Object.assign(new Error("host key verification failed"), {
      level: "client-authentication",
    });
    expect(classifyConnectionError(err, false).kind).toBe("auth_failed");
  });

  it("does NOT treat an algorithm/KEX negotiation failure as host_key_rejected", () => {
    // "no matching host key type" mentions 'host key' but is a client/server
    // config mismatch, not a key-identity rejection.
    const result = classifyConnectionError(
      new Error("Unable to negotiate with 10.0.0.1: no matching host key type found"),
      false,
    );
    expect(result.kind).toBe("connect_failed");
  });

  it("falls back to connect_failed for a generic network error", () => {
    const result = classifyConnectionError(new Error("connect ECONNREFUSED 10.0.0.1:22"), false);
    expect(result.kind).toBe("connect_failed");
    expect(result.message).toContain("ECONNREFUSED");
  });
});
