// Preflight and a deploy have to agree on whether the connect guard lets the
// panel reach a relay, for an administrator too: the deploy's own read of the
// app's .env carries no actor, so the server row decides. A file of its own,
// because the route tests replace streamDeploy and the transport; here both,
// the provisioning and the guard are real, and a loopback server stands in
// for the relay and records what reaches it.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    app: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    deploy: { create: vi.fn(), update: vi.fn().mockResolvedValue({}), findUnique: vi.fn(), findFirst: vi.fn() },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    appSecret: { findMany: vi.fn().mockResolvedValue([]) },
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

// Both start after the relay was reached or refused and would wait or retry.
vi.mock("../src/lib/deploy-recovery.js", async (original) => ({
  ...(await original<typeof import("../src/lib/deploy-recovery.js")>()),
  recoverBrokenDeploy: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/lib/post-deploy-gate.js", async (original) => ({
  ...(await original<typeof import("../src/lib/post-deploy-gate.js")>()),
  verifyDeployHealth: vi.fn().mockResolvedValue({ healthy: true }),
}));

import { prisma } from "../src/lib/prisma.js";
import { config } from "../src/config/index.js";
import { appsRouter } from "../src/routes/apps.js";
import { recoverBrokenDeploy } from "../src/lib/deploy-recovery.js";

const db = prisma as unknown as Record<"server" | "app" | "deploy", Record<string, ReturnType<typeof vi.fn>>>;

let relay: Server;
let relayUrl: string;
let received: string[];

beforeEach(async () => {
  vi.clearAllMocks();
  config.TRUSTED_RELAY_SERVER_IDS.length = 0;
  received = [];
  relay = createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    req.resume();
    const body = req.url?.endsWith("/preflight")
      ? { passed: true, checks: [] }
      : req.url?.includes("/deploy")
        ? { success: true, steps: [] }
        : { entries: [] };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
});

afterEach(async () => {
  relay.closeAllConnections();
  await new Promise<void>((resolve) => relay.close(() => resolve()));
});

const panel = new Hono<{ Variables: { isAdmin?: boolean; authType?: string } }>();
panel.use("/*", async (c, next) => {
  c.set("isAdmin", true);
  c.set("authType", "session");
  await next();
});
panel.route("/servers/:serverId/apps", appsRouter as unknown as Hono<any>);

describe("an administrator's preflight and deploy on a server with a private relay address", () => {
  it.each([
    { row: "an owned row that is not listed", userId: "user-a", trusted: [] as string[], allowed: false },
    { row: "an owned row listed in TRUSTED_RELAY_SERVER_IDS", userId: "user-a", trusted: ["srv-a"], allowed: true },
    { row: "a row without an owner", userId: null, trusted: [] as string[], allowed: true },
  ])("agree for $row (allowed: $allowed)", async ({ userId, trusted, allowed }) => {
    config.TRUSTED_RELAY_SERVER_IDS.push(...trusted);
    const server = { id: "srv-a", userId, name: "vps-a", host: "203.0.113.10", relayUrl, relayToken: null };
    db.server.findUnique.mockResolvedValue(server);
    db.server.findFirst.mockResolvedValue(server);
    const app = { id: "app-1", name: "myapp", status: "healthy", requiredEnvKeys: [], liveUrl: null };
    db.app.findUnique.mockResolvedValue(app);
    db.app.upsert.mockResolvedValue(app);
    db.deploy.create.mockResolvedValue({ id: "dep-1" });

    const preflight = await panel.request("/servers/srv-a/apps/myapp/preflight");
    expect(preflight.status).toBe(200);
    expect(((await preflight.json()) as { passed: boolean }).passed).toBe(allowed);

    received = [];
    const deploy = await panel.request("/servers/srv-a/apps/myapp/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(deploy.status).toBe(202);
    if (allowed) {
      await vi.waitFor(() => expect(received).toContainEqual(expect.stringMatching(/^POST .*\/deploy/)));
    } else {
      await vi.waitFor(() => expect(recoverBrokenDeploy).toHaveBeenCalled());
      expect(received).toEqual([]);
    }
  });
});
