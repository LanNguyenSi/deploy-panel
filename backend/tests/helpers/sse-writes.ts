/**
 * Counts the `writeSSE` calls of Hono's SSE streams as the route makes them:
 * how many are pending at once, how many were started. Route tests install it
 * with `vi.mock("hono/streaming", ...)` so a stalled client can be checked
 * through the real route.
 */
export const sseWrites = {
  pending: 0,
  maxPending: 0,
  started: 0,
  reset() {
    this.pending = 0;
    this.maxPending = 0;
    this.started = 0;
  },
};

export function trackSseWrites(actual: typeof import("hono/streaming")): typeof import("hono/streaming") {
  return {
    ...actual,
    streamSSE: ((c: any, cb: (s: any) => Promise<void>, onError?: any) =>
      actual.streamSSE(
        c,
        (stream) => {
          const original = stream.writeSSE.bind(stream);
          stream.writeSSE = async (message) => {
            sseWrites.started++;
            sseWrites.pending++;
            sseWrites.maxPending = Math.max(sseWrites.maxPending, sseWrites.pending);
            try {
              await original(message);
            } finally {
              sseWrites.pending--;
            }
          };
          return cb(stream);
        },
        onError,
      )) as typeof actual.streamSSE,
  };
}
