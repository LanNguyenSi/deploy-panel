/**
 * Progress relay for the routes that stream installer output to the browser
 * (install, re-install, relay image update).
 *
 * The SSH executor calls its output hooks synchronously and never waits, and
 * `stream.writeSSE` only settles once the client has taken the chunk. A client
 * that does not read therefore made every output line a pending write that
 * held its payload in memory. This relay counts the bytes of the progress
 * events that are still unsent and leaves a line out when sending it would
 * pass the cap. When the writes settle (the client caught up), or right before
 * the final event, one progress event reports how many lines were left out.
 *
 * Only progress is ever dropped. The final `done` and `error` events go
 * through `writeFinal`, which is never dropped and is written after every
 * progress event that was sent (writes on one stream keep their order).
 */

/** Cap on the bytes of progress events that are written but not yet taken by the client. */
export const PROGRESS_UNSENT_MAX_BYTES = 256 * 1024;

/** Framing the SSE encoding adds around one event's data, counted per event. */
const EVENT_OVERHEAD_BYTES = 32;

export interface ProgressSink {
  writeSSE(message: { event: string; data: string }): Promise<void>;
}

export interface ProgressRelay {
  /** Queue one output line; never throws and never waits for the client. */
  progress(streamKind: "stdout" | "stderr", line: string): void;
  /** Write a final event after the progress that was sent, preceded by the note if lines were left out. */
  writeFinal(message: { event: string; data: string }): Promise<void>;
}

export function createProgressRelay(sink: ProgressSink): ProgressRelay {
  let unsentBytes = 0;
  let leftOut = 0;

  const send = (data: string): Promise<void> => {
    const size = Buffer.byteLength(data) + EVENT_OVERHEAD_BYTES;
    unsentBytes += size;
    return sink
      .writeSSE({ event: "progress", data })
      .catch(() => {
        // A write to a closed client is not an error for the install.
      })
      .finally(() => {
        unsentBytes -= size;
        if (unsentBytes === 0) noteLeftOut();
      });
  };

  const noteData = (): string => {
    const line = `... ${leftOut} output line${leftOut === 1 ? "" : "s"} left out (the connection was too slow)`;
    leftOut = 0;
    return JSON.stringify({ stream: "stderr", line });
  };

  // Called when the client has taken everything written so far.
  const noteLeftOut = (): void => {
    if (leftOut > 0) void send(noteData());
  };

  return {
    progress(streamKind, line) {
      const data = JSON.stringify({ stream: streamKind, line });
      const size = Buffer.byteLength(data) + EVENT_OVERHEAD_BYTES;
      // An empty queue always takes a line, so a single long line is not lost
      // by a client that reads.
      if (unsentBytes > 0 && unsentBytes + size > PROGRESS_UNSENT_MAX_BYTES) {
        leftOut++;
        return;
      }
      void send(data);
    },
    async writeFinal(message) {
      if (leftOut > 0) void send(noteData());
      await sink.writeSSE(message);
    },
  };
}
