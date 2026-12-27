/**
 * Progress relay for the routes that stream installer output to the browser
 * (install, re-install, relay image update).
 *
 * The SSH executor calls its output hooks synchronously and never waits, and
 * `stream.writeSSE` only settles once the client has taken the chunk. Starting
 * one write per line therefore left one pending write (event object, JSON,
 * encoded bytes, promise) per line with a client that does not read. This
 * relay keeps the lines (kind and string, nothing else) in a queue, and
 * one writer takes them in order, builds the event and awaits `writeSSE`
 * before it takes the next: at most one write is pending, and no line is left
 * out. What a stalled client costs is the queue, which the executor bounds
 * itself: it forwards at most `SSH_OUTPUT_MAX_LINES` lines and reads at most
 * `SSH_OUTPUT_MAX_BYTES` bytes per call, stdout and stderr together
 * (services/ssh-executor.ts).
 *
 * No progress line carries the relay token: `progress` hides it before the
 * line is queued (`hideRelayToken`). The caller keeps its own raw line.
 *
 * The final `done` and `error` events go through `writeFinal`, which waits
 * until the queue is empty and so comes after every progress line. When the
 * client has gone (`stream.aborted`), queued lines are let go: Hono settles
 * writes to a gone client at once, so the writer never waits on it.
 */

import { stripAnsi } from "../services/install-relay.js";

export interface ProgressSink {
  writeSSE(message: { event: string; data: string }): Promise<void>;
  /** Set by Hono once the client disconnected or cancelled the response. */
  readonly aborted?: boolean;
}

export interface ProgressRelay {
  /** Queue one output line; synchronous, never throws, never waits for the client. */
  progress(streamKind: "stdout" | "stderr", line: string): void;
  /** Write a final event once every queued progress line has been written. */
  writeFinal(message: { event: string; data: string }): Promise<void>;
}

const AFTER_LABEL = /(Token:)[\s\S]+/;

/**
 * The line with everything after a `Token:` label replaced. The installer
 * prints its token as `Token: <value>` (coloured) and as `Relay Token:
 * <value>`; a hand-set value can contain spaces, so the rest of the line goes.
 * The label is looked for with the colour codes stripped, as the output parser
 * reads it, and such a line is returned without them. Any other line keeps its
 * codes: an unfinished code can take the first letter of the label with it, so
 * the label is then looked for in the line as it came.
 */
export function hideRelayToken(line: string): string {
  const bare = stripAnsi(line);
  if (!bare.includes("Token:")) return line.replace(AFTER_LABEL, "$1 <hidden>");
  return bare.replace(AFTER_LABEL, "$1 <hidden>");
}

/** Sent entries are dropped from the front once at least this many are consumed and they are over half of the array. */
const COMPACT_AT = 1024;

export function createProgressRelay(sink: ProgressSink): ProgressRelay {
  // Queue as an array with a head index: taking is O(1), and the consumed
  // front is cut off in bulk so the sent lines can be collected.
  let kinds: Array<"stdout" | "stderr"> = [];
  let lines: string[] = [];
  let head = 0;
  let active = false;
  let idle: Promise<void> = Promise.resolve();

  const pump = async (): Promise<void> => {
    while (head < lines.length) {
      if (sink.aborted) {
        kinds = [];
        lines = [];
        head = 0;
        break;
      }
      const data = JSON.stringify({ stream: kinds[head], line: lines[head] });
      head++;
      if (head >= COMPACT_AT && head * 2 > lines.length) {
        kinds = kinds.slice(head);
        lines = lines.slice(head);
        head = 0;
      }
      try {
        await sink.writeSSE({ event: "progress", data });
      } catch {
        // A write to a closed client is not an error for the install.
      }
    }
    kinds = [];
    lines = [];
    head = 0;
    active = false;
  };

  return {
    progress(streamKind, line) {
      kinds.push(streamKind);
      lines.push(hideRelayToken(line));
      if (!active) {
        active = true;
        idle = pump();
      }
    },
    async writeFinal(message) {
      while (active) await idle;
      await sink.writeSSE(message);
    },
  };
}
