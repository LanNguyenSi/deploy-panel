// The relay's deploy-id capability is read from the version on the
// authenticated GET /api/health, never from the public GET /health (which the
// relay may drop): the version is a build field, so it only comes from the
// endpoint behind the bearer. A capability that cannot be read is false, and
// assessTargetReached's history inference then applies.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    deploy: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock("../src/lib/relay.js", () => ({
  relayRequest: vi.fn(),
}));

import { relayRequest } from "../src/lib/relay.js";
import { checkDeployTarget } from "../src/lib/deploy-target.js";

const mRelay = relayRequest as unknown as ReturnType<typeof vi.fn>;

const START = new Date("2026-10-06T10:00:00.000Z");
const HEAD = "abc1234";
const OWN_ID = "11111111-1111-4111-8111-111111111111";

const entry = (over: Record<string, unknown> = {}) => ({
  status: "success",
  commitAfter: HEAD,
  createdAt: new Date(START.getTime() + 150_000).toISOString(),
  durationMs: 140_000,
  triggeredBy: "api",
  ...over,
});

const detail = (recentDeploys: Array<Record<string, unknown>>, commit = HEAD) => ({
  app: { commit, recentDeploys },
});

/** Paths the panel asked the relay for, in call order. */
function paths(): string[] {
  return mRelay.mock.calls.map((c) => (c[0] as { path: string }).path);
}

beforeEach(() => {
  mRelay.mockReset();
});

describe("checkDeployTarget reads the relay version on /api/health", () => {
  it("asks exactly /api/health and the app detail, and never the public /health", async () => {
    mRelay.mockImplementation(async ({ path }: { path: string }) =>
      path === "/api/health" ? { status: "ok", version: "0.6.0" } : detail([entry()]),
    );

    const verdict = await checkDeployTarget({ id: OWN_ID, appId: "a1", createdAt: START }, "srv", "thd");

    expect(paths()).toEqual(["/api/apps/thd", "/api/health"]);
    expect(paths()).not.toContain("/health");
    // An id-capable relay (0.6.0) whose history holds no entry for this id is
    // not reached: the version read decided, the timing correlation is skipped.
    expect(verdict.reached).toBe(false);
  });

  it("a version below the minimum is no capability: the history inference judges", async () => {
    mRelay.mockImplementation(async ({ path }: { path: string }) =>
      path === "/api/health" ? { status: "ok", version: "0.5.9" } : detail([entry()]),
    );

    const verdict = await checkDeployTarget({ id: OWN_ID, appId: "a1", createdAt: START }, "srv", "thd");

    expect(paths()).toContain("/api/health");
    expect(verdict.reached).toBe(true);
  });

  it("a versionless answer is no capability either", async () => {
    mRelay.mockImplementation(async ({ path }: { path: string }) =>
      path === "/api/health" ? { status: "ok" } : detail([entry()]),
    );

    const verdict = await checkDeployTarget({ id: OWN_ID, appId: "a1", createdAt: START }, "srv", "thd");

    expect(verdict.reached).toBe(true);
  });

  it("an unreadable /api/health falls back to the history inference", async () => {
    mRelay.mockImplementation(async ({ path }: { path: string }) => {
      if (path === "/api/health") throw new Error("ECONNREFUSED");
      return detail([entry()]);
    });

    const verdict = await checkDeployTarget({ id: OWN_ID, appId: "a1", createdAt: START }, "srv", "thd");

    expect(paths()).toEqual(["/api/apps/thd", "/api/health"]);
    expect(verdict.reached).toBe(true);
  });

  it("an unauthorized /api/health answer (a server row with no stored relay token) leaves the capability unknown", async () => {
    // relayRequest rejects with a RelayError for a relay 401; the capability
    // read only cares that the version could not be read.
    mRelay.mockImplementation(async ({ path }: { path: string }) => {
      if (path === "/api/health") {
        throw new Error("Relay error (401): unauthorized");
      }
      return detail([entry()]);
    });

    const verdict = await checkDeployTarget({ id: OWN_ID, appId: "a1", createdAt: START }, "srv", "thd");

    expect(paths()).toContain("/api/health");
    expect(verdict.reached).toBe(true);
  });
});
