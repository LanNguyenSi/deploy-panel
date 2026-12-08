/**
 * Ephemeral SSH executor. Used by the one-click relay-install flow to
 * run `install.sh` on a brand-new VPS once. Credentials are consumed
 * for the scope of a single exec and then zeroed — nothing persists to
 * disk, no env var, no log line ever names the password / private key.
 *
 * The module is deliberately narrow: one function, no connection
 * pooling, no multi-command sessions. Everything about a relay install
 * is a single bash invocation, and multi-shot would invite holding
 * creds longer than necessary.
 *
 * See `backend/tests/ssh-executor.test.ts` for the mock-SSH-server
 * coverage (happy path, wrong creds, timeout, streaming, cred-zeroing).
 */
import { createHash } from "node:crypto";
import { Client, type ConnectConfig } from "ssh2";
import { connect as netConnect, type Socket } from "node:net";
import { assertLiteralAllowed, guardedLookup } from "../lib/connect-guard.js";

export type SshAuth =
  | { kind: "password"; password: string }
  | { kind: "privateKey"; privateKey: string; passphrase?: string };

/**
 * Default cap on the output of one `executeSshCommand` call (stdout plus
 * stderr, raw bytes). An install.sh run prints kilobytes; the cap keeps a host
 * the panel does not control from filling the line buffer and the hooks'
 * queues with output. Pair it with `SSH_OUTPUT_MAX_LINES`.
 */
export const SSH_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Default cap on the lines forwarded to the output hooks of one
 * `executeSshCommand` call (stdout plus stderr). The byte cap alone does not
 * bound the heap: a hook that queues work per line (the install routes queue
 * one SSE write per line) costs a few KB per line, so a 4 MiB output made of
 * newlines would still be millions of queued writes. An install.sh run prints
 * a few hundred lines.
 */
export const SSH_OUTPUT_MAX_LINES = 20_000;

export interface ExecuteSshCommandOptions {
  host: string;
  port?: number;
  user: string;
  auth: SshAuth;
  command: string;
  onStdout?: (line: string) => void;
  onStderr?: (line: string) => void;
  /**
   * Total wall-clock cap for connect + exec. On timeout the connection
   * is torn down, the subprocess on the remote end is signalled
   * (SIGTERM then SIGKILL 5s later), and the returned promise rejects
   * with an `SshTimeoutError`. Default 10 minutes — Docker pulls in
   * install.sh can take a few minutes on a cold VPS.
   */
  timeoutMs?: number;
  /**
   * Hard cap on the raw bytes read from the remote, stdout and stderr
   * together, counted per chunk before line splitting (so an output without
   * newlines is bounded too). The chunk that takes the total past the cap is
   * not forwarded; the remote is signalled like on a timeout and the call
   * rejects with `SshError` kind `output_limit_exceeded`. Output of exactly
   * this many bytes still resolves. Default `SSH_OUTPUT_MAX_BYTES`.
   */
  maxOutputBytes?: number;
  /**
   * Hard cap on the lines forwarded to `onStdout` and `onStderr`, counted
   * together. The line that would be number `maxOutputLines + 1` is not
   * forwarded; the call then ends like on `maxOutputBytes`, with the same
   * `output_limit_exceeded` kind and a message naming the line limit. A
   * trailing remainder without newline is not a line. Exactly this many lines
   * still resolve. Default `SSH_OUTPUT_MAX_LINES`.
   */
  maxOutputLines?: number;
  /**
   * When true, accept any host key presented by the server. ONLY for
   * TOFU first-contact scenarios (the relay-install flow hits a brand-
   * new VPS). Callers should persist the accepted fingerprint after a
   * successful install and pin strictly on re-install flows. Defaults
   * to false so callers MUST make the opt-in conscious.
   *
   * `onHostKey` fires with the server's key so the caller can record it.
   */
  acceptAnyHostKey?: boolean;
  onHostKey?: (fingerprint: { algo: string; sha256: string }) => void;
  /**
   * When set, the server's host key's SHA-256 fingerprint (base64,
   * matching `onHostKey.sha256`) MUST equal this value; otherwise the
   * connection is rejected with `host_key_rejected`. Intended for the
   * wizard's probe → install handoff: the probe captures the
   * fingerprint, and install-relay re-connects with the captured value
   * pinned. A MITM that swapped hosts between the two connects
   * presents a different key, which trips this check.
   *
   * Only consulted when `acceptAnyHostKey` is true (the TOFU path);
   * otherwise ssh2's built-in known_hosts enforcement applies.
   */
  expectedHostKeySha256?: string;
  /**
   * Connect ssh2 over a socket that resolves `host` through the checking
   * lookup (lib/connect-guard.ts): every address the name resolves to must be
   * public, a lookup error is a refusal, and the socket can only connect to an
   * address that was classified, so a DNS record that flips after a pre-check
   * is never dialed. Node's address fallback applies (all checked addresses
   * are tried). An IP-literal host is classified before any socket is opened.
   * A refusal rejects with `SshError` `connect_failed` and opens no
   * connection. Callers set it for a non-admin actor or a server row with an
   * owner (`connectGuardRequiredForActor` / `connectGuardRequired`).
   */
  guardTarget?: boolean;
}

export interface ExecuteSshCommandResult {
  exitCode: number;
  /** true if the command exited on its own; false if killed by timeout. */
  finished: boolean;
}

export class SshError extends Error {
  constructor(
    message: string,
    readonly kind:
      | "connect_failed"
      | "auth_failed"
      | "exec_failed"
      | "timeout"
      | "host_key_rejected"
      | "output_limit_exceeded",
  ) {
    super(message);
    this.name = "SshError";
  }
}

export class SshTimeoutError extends SshError {
  constructor(timeoutMs: number) {
    super(`SSH operation timed out after ${timeoutMs}ms`, "timeout");
    this.name = "SshTimeoutError";
  }
}

// ssh2 surfaces a host-key mismatch in two shapes. A probe→install pin
// mismatch is caught in `hostVerifier` and flagged on the config
// (`hostKeyMismatch`). A future strict re-install flow's host verification
// will instead reject inside ssh2 and surface a generic client `error`
// whose message mentions the host key / fingerprint. Both must map to
// `host_key_rejected` so the caller can show key-rotation / MITM
// remediation instead of a cryptic `connect_failed`.
//
// TODO: the strict re-install flow does not exist yet, so the exact ssh2
// message wording is unconfirmed — this substring match is provisional.
// Once a real mismatch is observed, prefer ssh2's structured error
// (level/code from the host-verification reject) over free-text matching.
const HOST_KEY_ERROR_RE = /host[\s-]*key|fingerprint|known[\s_-]*hosts/i;
// Algorithm / key-exchange negotiation failures (e.g. "Unable to negotiate
// ... no matching host key type") also mention "host key" but are a
// client/server config mismatch, NOT a key-identity rejection — exclude
// them so they stay `connect_failed`.
const HOST_KEY_NEGOTIATION_RE = /negotiat|no matching/i;

/**
 * Map an ssh2 client `error` into the executor's SshError taxonomy.
 * Pure and side-effect-free so the classification is unit-testable in
 * isolation from the connection machinery.
 */
export function classifyConnectionError(
  err: Error & { level?: string },
  hostKeyMismatch: boolean,
): SshError {
  if (hostKeyMismatch) {
    return new SshError(
      "host key does not match the fingerprint captured during probe",
      "host_key_rejected",
    );
  }
  // ssh2 tags auth failures with `level: "client-authentication"` — keep
  // that distinct from network / dns failures, and check it before the
  // host-key message shape so an auth error is never misread as a key
  // mismatch.
  if (err.level === "client-authentication") {
    return new SshError("authentication failed", "auth_failed");
  }
  if (HOST_KEY_ERROR_RE.test(err.message) && !HOST_KEY_NEGOTIATION_RE.test(err.message)) {
    return new SshError(err.message, "host_key_rejected");
  }
  return new SshError(`connect failed: ${err.message}`, "connect_failed");
}

/**
 * Best-effort zero a credential string by overwriting its backing
 * buffer. JavaScript strings are immutable so there is no guaranteed
 * way to overwrite in place — but we can at least zero the working
 * Buffer we converted them into before passing to ssh2, and release
 * our reference so V8's GC has the earliest opportunity to reclaim.
 *
 * The real defense is "we never wrote the string to disk, log, or env";
 * the zeroing is belt-and-braces for heap snapshots and core dumps.
 */
function zeroBuffer(buf: Buffer | undefined): void {
  if (buf) buf.fill(0);
}

function buildConnectConfig(opts: ExecuteSshCommandOptions): {
  config: ConnectConfig;
  credBuffers: Buffer[];
} {
  const credBuffers: Buffer[] = [];
  const config: ConnectConfig = {
    host: opts.host,
    port: opts.port ?? 22,
    username: opts.user,
    // ssh2's default readyTimeout is 20s; our timeoutMs covers the full
    // lifecycle, so set readyTimeout to the same ceiling rather than
    // its internal default to keep one source of truth.
    readyTimeout: opts.timeoutMs ?? 10 * 60 * 1000,
  };

  if (opts.auth.kind === "password") {
    // Mirror the string into a Buffer we own so we can zero it after.
    // We pass the Buffer directly via authHandler instead of converting
    // back to a string with config.password. ssh2's Protocol.js branch:
    //   if (Buffer.isBuffer(password)) bufferCopy(password, packet, ...)
    //   else packet.utf8Write(password, ...)
    // — so no intermediate JS string is ever created and no copy of the
    // credential lands in config.password. The buf stays in credBuffers
    // and is zeroed by cleanup() on all exit paths.
    // @types/ssh2 types PasswordAuthMethod.password as `string`, but the
    // runtime accepts Buffer; cast to keep TypeScript happy.
    //
    // One-shot guard: ssh2 calls authHandler again after a server rejection
    // (to try the next available method). We only have one password to try,
    // so on any subsequent call we signal "no more methods" with false,
    // which makes ssh2 emit an error with level "client-authentication"
    // instead of looping until the timeout fires.
    const buf = Buffer.from(opts.auth.password, "utf8");
    credBuffers.push(buf);
    // Note: this authHandler intentionally skips the 'none'-first probe
    // that ssh2's default flow performs — it attempts the password method
    // directly on the first call. More secure: no auth-method advertising.
    let triedPassword = false;
    config.authHandler = (_methodsLeft, _partial, cb) => {
      if (triedPassword) {
        // @types/ssh2 types NextAuthHandler to only accept AuthenticationType |
        // AnyAuthMethod, but the ssh2 runtime also accepts `false` to signal
        // "no more methods" (which triggers a client-authentication error).
        // Cast to silence the type mismatch without changing runtime behaviour.
        (cb as (v: unknown) => void)(false);
        return;
      }
      triedPassword = true;
      cb({ type: "password", username: opts.user, password: buf as unknown as string });
    };
  } else {
    const keyBuf = Buffer.from(opts.auth.privateKey, "utf8");
    credBuffers.push(keyBuf);
    config.privateKey = keyBuf;
    if (opts.auth.passphrase !== undefined) {
      const passBuf = Buffer.from(opts.auth.passphrase, "utf8");
      credBuffers.push(passBuf);
      config.passphrase = passBuf;
    }
  }

  // TOFU host-key handling. Without this ssh2 relies on the system's
  // known_hosts which, in a containerised backend, is typically empty.
  // The caller sets `acceptAnyHostKey` when it KNOWS it's a first
  // contact (new VPS onboarding) and captures the fingerprint via
  // `onHostKey` to persist for next time.
  if (opts.acceptAnyHostKey) {
    config.hostVerifier = (key: Buffer | string) => {
      const buf = Buffer.isBuffer(key) ? key : Buffer.from(key, "utf8");
      // ssh2 passes the key as SSH wire-format bytes. We expose a
      // stable SHA-256 fingerprint — matches what OpenSSH prints in
      // its key-added banners. Use the top-level createHash import;
      // dynamic CJS-style loading from here fails under NodeNext ESM
      // at runtime, which ssh2 surfaces as a generic connect_failed.
      const sha256 = createHash("sha256").update(buf).digest("base64");
      if (opts.onHostKey) {
        opts.onHostKey({ algo: "ssh-host-key", sha256 });
      }
      // Pin the fingerprint when the caller supplied one (probe → install
      // handoff). Return false → ssh2 aborts the handshake; the outer
      // promise rejects via the `error` handler. We stash the mismatch
      // on the config so the error-handler can distinguish
      // host_key_rejected from connect_failed.
      if (opts.expectedHostKeySha256 !== undefined) {
        if (sha256 !== opts.expectedHostKeySha256) {
          (config as ConnectConfig & { _hostKeyMismatch?: boolean })._hostKeyMismatch = true;
          return false;
        }
      }
      return true;
    };
  }
  // When acceptAnyHostKey is not set, ssh2's default strict behaviour
  // applies — unrecognized key → connect rejected. The caller surfaces
  // that as `host_key_rejected`.

  return { config, credBuffers };
}

/**
 * Split a stdout/stderr chunk into lines and forward each complete
 * line to the caller's hook, keeping a rolling remainder for the next
 * chunk. Mirrors the pattern in agent-planforge's `attachLineReader`.
 */
function makeLineStream(
  hook: ((line: string) => void) | undefined,
  admitLine: () => boolean,
): (chunk: Buffer) => void {
  let buffer = "";
  return (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      // The line cap was hit: this line is not forwarded and the rest of the
      // chunk is dropped.
      if (!admitLine()) {
        buffer = "";
        return;
      }
      hook?.(line);
    }
  };
}

function assertLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive finite integer, got ${String(value)}`);
  }
}

/**
 * Run a command over SSH, stream its output to the caller's hooks,
 * return exit code + finish status. Zeros credential buffers on EVERY
 * exit path (success, timeout, auth failure, network error).
 *
 * The `command` is passed verbatim to ssh2's `client.exec()` — there is
 * NO shell-string interpolation in this module. Callers that need to
 * compose commands from user input (e.g. the install.sh URL + env
 * vars) MUST do it via argv-style helpers and never via template
 * strings on user-controlled values. The relay-install route uses a
 * fixed script (download the installer to a temp file, then run it with
 * sudo) with env vars validated against a strict zod schema.
 */
export async function executeSshCommand(
  opts: ExecuteSshCommandOptions,
): Promise<ExecuteSshCommandResult> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
  const maxOutputBytes = opts.maxOutputBytes ?? SSH_OUTPUT_MAX_BYTES;
  const maxOutputLines = opts.maxOutputLines ?? SSH_OUTPUT_MAX_LINES;
  // Before buildConnectConfig: nothing to zero yet, nothing connected.
  assertLimit("maxOutputBytes", maxOutputBytes);
  assertLimit("maxOutputLines", maxOutputLines);
  const { config, credBuffers } = buildConnectConfig(opts);

  return new Promise<ExecuteSshCommandResult>((resolvePromise, rejectPromise) => {
    const client = new Client();
    let settled = false;
    let outputBytes = 0;
    let outputLines = 0;
    let stream: { signal: (s: string) => void } | null = null;
    // Only set for a guarded target: the socket whose lookup checks the address.
    let guardSocket: Socket | undefined;

    const cleanup = () => {
      for (const b of credBuffers) zeroBuffer(b);
      credBuffers.length = 0;
      try {
        client.end();
      } catch {
        // already closed — fine
      }
      guardSocket?.destroy();
    };

    const settle = (
      kind: "resolve" | "reject",
      valueOrErr: ExecuteSshCommandResult | Error,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      cleanup();
      if (kind === "resolve") resolvePromise(valueOrErr as ExecuteSshCommandResult);
      else rejectPromise(valueOrErr as Error);
    };

    // Graceful SIGTERM first, escalate to SIGKILL 5s later. Shared by the
    // timeout watchdog and the output limit.
    const signalRemote = () => {
      if (!stream) return;
      try {
        stream.signal("TERM");
      } catch {
        // remote may have already died
      }
      setTimeout(() => {
        try {
          stream?.signal("KILL");
        } catch {
          // remote may have already died
        }
      }, 5_000).unref();
    };

    // One line about to be forwarded, stdout and stderr counted together. A
    // line past the cap settles the call; the count stays past the cap, so
    // every later line is refused as well.
    const admitLine = (): boolean => {
      outputLines += 1;
      if (outputLines <= maxOutputLines) return true;
      signalRemote();
      settle(
        "reject",
        new SshError(
          `SSH output exceeded the limit of ${maxOutputLines} lines`,
          "output_limit_exceeded",
        ),
      );
      return false;
    };
    const stdoutLine = makeLineStream(opts.onStdout, admitLine);
    const stderrLine = makeLineStream(opts.onStderr, admitLine);

    // Feed one raw chunk through the byte cap, then the line splitter. The
    // chunk that crosses the cap is dropped whole. The count never goes back
    // down, so every later chunk is dropped too and no hook runs after the
    // rejection.
    const onChunk = (lineStream: (chunk: Buffer) => void) => (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        signalRemote();
        settle(
          "reject",
          new SshError(
            `SSH output exceeded the limit of ${maxOutputBytes} bytes`,
            "output_limit_exceeded",
          ),
        );
        return;
      }
      lineStream(chunk);
    };

    // Timeout watchdog: signal the remote, then force-close the connection.
    // The rejection fires regardless of whether the remote actually
    // responded to the signal.
    const timeoutHandle = setTimeout(() => {
      signalRemote();
      settle("reject", new SshTimeoutError(timeoutMs));
    }, timeoutMs);
    timeoutHandle.unref();

    client.on("ready", () => {
      client.exec(opts.command, (err, s) => {
        if (err) {
          settle("reject", new SshError(`exec failed: ${err.message}`, "exec_failed"));
          return;
        }
        stream = s;
        s.on("data", onChunk(stdoutLine));
        s.stderr.on("data", onChunk(stderrLine));
        s.on("close", (code: number | null) => {
          // A null code after a successful session typically means the
          // remote closed cleanly without an explicit exit — treat as 0
          // only if we haven't seen an earlier error. ssh2's contract
          // is "code is non-null for normal exits".
          settle("resolve", {
            exitCode: typeof code === "number" ? code : -1,
            finished: true,
          });
        });
      });
    });

    client.on("error", (err: Error & { level?: string }) => {
      const cfg = config as ConnectConfig & { _hostKeyMismatch?: boolean };
      settle("reject", classifyConnectionError(err, cfg._hostKeyMismatch ?? false));
    });

    try {
      if (opts.guardTarget) {
        // Node skips `lookup` for an IP literal, so classify it here. A name is
        // checked by the lookup inside the socket's own connection attempt.
        assertLiteralAllowed(opts.host);
        guardSocket = netConnect({
          host: opts.host,
          port: opts.port ?? 22,
          lookup: guardedLookup,
        });
        config.sock = guardSocket;
      }
      client.connect(config);
    } catch (err) {
      settle(
        "reject",
        new SshError(`connect_failed: ${(err as Error).message}`, "connect_failed"),
      );
    }
  });
}
