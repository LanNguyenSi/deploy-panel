// Route-level encryption-at-rest coverage for `Server.relayToken`
// (lib/relay-token.ts): the write paths store ciphertext (POST /api/servers,
// PATCH /api/servers/:id; the install and re-install writes are covered in
// install-relay-route.test.ts and reinstall-relay-route.test.ts), and the
// GET /api/servers/:id/system read opens it before sending the bearer.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findUnique: vi.fn(),
      // POST /servers reads the registered hosts, so the host-comparison probe
      // of the create route needs a reply: none by default.
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

// Public DNS answer so the non-admin target checks stay inert.
vi.mock("node:dns", () => ({
  promises: {
    lookup: vi.fn().mockResolvedValue([{ address: "203.0.113.4", family: 4 }]),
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

import { prisma } from "../src/lib/prisma.js";
import { serversRouter } from "../src/routes/servers.js";
import { openRelayToken, sealRelayToken } from "../src/lib/relay-token.js";
import { Hono } from "hono";

const mServer = prisma.server as unknown as {
  findUnique: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

type ActorVars = { Variables: { userId?: string; isAdmin?: boolean; authType?: string } };

function appFor(
  actor: { userId: string | null; isAdmin: boolean; authType?: string } = { userId: null, isAdmin: true },
) {
  const app = new Hono<ActorVars>();
  app.use("/*", async (c, next) => {
    if (actor.userId) c.set("userId", actor.userId);
    c.set("isAdmin", actor.isAdmin);
    if (actor.authType) c.set("authType", actor.authType);
    await next();
  });
  app.route("/servers", serversRouter as unknown as Hono<ActorVars>);
  return app;
}

const asJson = (method: string, body: unknown) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const row = (relayToken: string | null) => ({
  id: "srv-a",
  userId: null,
  name: "a",
  host: "a.example",
  relayUrl: "https://relay.example.com",
  relayToken,
  hostKeySha256: null,
  relayMode: null,
  status: "online",
  sshKeyPath: null,
  lastSeenAt: null,
  alertsEnabled: true,
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/servers seals a submitted relayToken", () => {
  it("stores ciphertext, not the submitted plaintext", async () => {
    mServer.findMany.mockResolvedValue([]); // no server on that host yet
    mServer.create.mockResolvedValue(row("ignored"));
    const res = await appFor().request(
      "/servers",
      asJson("POST", { name: "vps", host: "203.0.113.7", relayUrl: "https://relay.example.com", relayToken: "PLAIN-SUBMITTED-token" }),
    );
    expect(res.status).toBe(201);
    const stored = mServer.create.mock.calls[0]?.[0].data.relayToken;
    expect(stored).not.toBe("PLAIN-SUBMITTED-token");
    expect(openRelayToken(stored)).toBe("PLAIN-SUBMITTED-token");
    // The response never carries the token in any form.
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("PLAIN-SUBMITTED-token");
    expect(JSON.stringify(body)).not.toContain(stored);
    expect(body.server.hasRelayToken).toBe(true);
  });

  it("a create without relayToken stores no relayToken key", async () => {
    mServer.findMany.mockResolvedValue([]);
    mServer.create.mockResolvedValue(row(null));
    const res = await appFor().request(
      "/servers",
      asJson("POST", { name: "vps", host: "203.0.113.8" }),
    );
    expect(res.status).toBe(201);
    expect(mServer.create.mock.calls[0]?.[0].data.relayToken).toBeUndefined();
  });

  it("an empty submitted relayToken stores null, not a sealed empty string", async () => {
    // "" submitted means "no token": sealing it would be a truthy
    // ciphertext, so the panel would send `Bearer ` and report
    // hasRelayToken true.
    mServer.findMany.mockResolvedValue([]);
    mServer.create.mockResolvedValue(row(null));
    const res = await appFor().request(
      "/servers",
      asJson("POST", { name: "vps", host: "203.0.113.10", relayToken: "" }),
    );
    expect(res.status).toBe(201);
    const data = mServer.create.mock.calls[0]?.[0].data;
    expect("relayToken" in data).toBe(true); // submitted: the key is written...
    expect(data.relayToken).toBeNull(); // ...as null, never as ciphertext
    const body = await res.json();
    expect(body.server.hasRelayToken).toBe(false);
  });
});

describe("PATCH /api/servers/:id seals a submitted relayToken", () => {
  it("stores ciphertext opened back to the submitted plaintext", async () => {
    mServer.findUnique.mockResolvedValue(row("old-or-null"));
    mServer.update.mockResolvedValue(row("ignored"));
    const res = await appFor().request("/servers/srv-a", asJson("PATCH", { relayToken: "NEW-PLAIN-token" }));
    expect(res.status).toBe(200);
    const data = mServer.update.mock.calls[0]?.[0].data;
    expect(data.relayToken).not.toBe("NEW-PLAIN-token");
    expect(openRelayToken(data.relayToken)).toBe("NEW-PLAIN-token");
  });

  it("a PATCH without relayToken never writes the column", async () => {
    mServer.findUnique.mockResolvedValue(row("untouched"));
    mServer.update.mockResolvedValue(row("untouched"));
    const res = await appFor().request("/servers/srv-a", asJson("PATCH", { name: "renamed" }));
    expect(res.status).toBe(200);
    expect(mServer.update.mock.calls[0]?.[0].data.relayToken).toBeUndefined();
  });

  it("an empty submitted relayToken clears the column to null instead of sealing it", async () => {
    mServer.findUnique.mockResolvedValue(row("old-plain-token"));
    mServer.update.mockResolvedValue(row(null));
    const res = await appFor().request("/servers/srv-a", asJson("PATCH", { relayToken: "" }));
    expect(res.status).toBe(200);
    const data = mServer.update.mock.calls[0]?.[0].data;
    expect("relayToken" in data).toBe(true); // submitted: the column is written...
    expect(data.relayToken).toBeNull(); // ...with null, never with sealed ""
  });
});

describe("PATCH /api/servers/:id audit entry", () => {
  const stored = () => ({
    ...row(sealRelayToken("stored-secret")),
    relayUrl: "https://user:pw-old@relay.example.com/base",
    sshKeyPath: "/keys/a",
  });
  const patch = async (
    before: ReturnType<typeof row> | ReturnType<typeof stored>,
    body: Record<string, unknown>,
  ) => {
    mServer.findUnique.mockResolvedValue(before);
    mServer.update.mockResolvedValue({ ...before, ...body, relayToken: before.relayToken });
    const res = await appFor().request("/servers/srv-a", asJson("PATCH", body));
    expect(res.status).toBe(200);
    return vi.mocked(prisma.auditLog.create).mock.calls.map((c) => c[0].data);
  };

  it.each<{ name: string; body: Record<string, unknown>; detail: string; before?: () => ReturnType<typeof row> }>([
    { name: "name", body: { name: "b" }, detail: "name" },
    { name: "key path", body: { sshKeyPath: "/keys/b" }, detail: "sshKeyPath" },
    { name: "host", body: { host: "b.example" }, detail: "host: a.example -> b.example" },
    {
      name: "host with userinfo, an @ in the password",
      body: { host: "root:secret@secret-pw@b.example" },
      detail: "host: a.example -> b.example (userinfo changed)",
    },
    {
      name: "userinfo and path of the relay URL changed together",
      body: { relayUrl: "https://user:secret-pw@relay.example.com/other" },
      detail:
        "relayUrl: https://relay.example.com/base -> https://relay.example.com/other (userinfo changed)",
    },
    {
      name: "only the path, the userinfo unchanged",
      body: { relayUrl: "https://user:pw-old@relay.example.com/other" },
      detail: "relayUrl: https://relay.example.com/base -> https://relay.example.com/other",
    },
    {
      name: "only the userinfo of the relay URL",
      body: { relayUrl: "https://user:secret-pw@relay.example.com/base" },
      detail:
        "relayUrl: https://relay.example.com/base -> https://relay.example.com/base (userinfo changed)",
    },
    {
      name: "port, query and fragment, the userinfo unchanged",
      body: { relayUrl: "https://user:pw-old@relay.example.com:8443/base?a=1#top" },
      detail: "relayUrl: https://relay.example.com/base -> https://relay.example.com:8443/base?a=1#top",
    },
    {
      name: "only the user name, the password unchanged",
      body: { relayUrl: "https://other:pw-old@relay.example.com/base" },
      detail:
        "relayUrl: https://relay.example.com/base -> https://relay.example.com/base (userinfo changed)",
    },
    {
      name: "the colon between user name and password moved",
      body: { relayUrl: "https://userp:w-old@relay.example.com/base" },
      detail:
        "relayUrl: https://relay.example.com/base -> https://relay.example.com/base (userinfo changed)",
    },
    {
      name: "only the userinfo of the relay URL removed",
      body: { relayUrl: "https://relay.example.com/base" },
      detail:
        "relayUrl: https://relay.example.com/base -> https://relay.example.com/base (userinfo changed)",
    },
    {
      name: "only a user name added",
      body: { relayUrl: "http://secret-user@new.example.com" },
      detail: "relayUrl: http://new.example.com -> http://new.example.com/ (userinfo changed)",
      before: () => ({ ...row(null), relayUrl: "http://new.example.com" }),
    },
    {
      name: "only userinfo added to the host",
      body: { host: "root:secret-pw@a.example" },
      detail: "host: a.example -> a.example (userinfo changed)",
    },
    {
      name: "only the password of the host",
      body: { host: "root:secret-pw@a.example" },
      detail: "host: a.example -> a.example (userinfo changed)",
      before: () => ({ ...row(null), host: "root:pw-old@a.example" }),
    },
    {
      name: "only the user name of the host",
      body: { host: "admin:pw-old@a.example" },
      detail: "host: a.example -> a.example (userinfo changed)",
      before: () => ({ ...row(null), host: "root:pw-old@a.example" }),
    },
    {
      name: "another spelling of a relay URL without userinfo shows both",
      body: { relayUrl: "http://new.example.com/" },
      detail: "relayUrl: http://new.example.com -> http://new.example.com/",
      before: () => ({ ...row(null), relayUrl: "http://new.example.com" }),
    },
    {
      name: "relay URL without a host part is hidden",
      body: { relayUrl: "user:secret-pw@new.example.com:3001" },
      detail: "relayUrl: https://relay.example.com/base -> address hidden: host unclear as written",
    },
    {
      // A stored hidden value: the change is named, the userinfo is not judged.
      name: "from one hidden relay URL to another",
      body: { relayUrl: "https://new.example.com/c@d" },
      detail:
        "relayUrl: address hidden: host unclear as written -> address hidden: host unclear as written",
      before: () => ({ ...row(null), relayUrl: "https://new.example.com/a@b" }),
    },
    {
      name: "from a hidden relay URL to one with userinfo",
      body: { relayUrl: "https://user:secret-pw@new.example.com" },
      detail: "relayUrl: address hidden: host unclear as written -> https://new.example.com/",
      before: () => ({ ...row(null), relayUrl: "https://new.example.com/a@b" }),
    },
    {
      name: "first relay URL",
      body: { relayUrl: "http://new.example.com" },
      detail: "relayUrl: (none) -> http://new.example.com",
      before: () => ({ ...row(null), relayUrl: null as unknown as string }),
    },
    { name: "new token", body: { relayToken: "new-secret" }, detail: "relayToken: set" },
    { name: "cleared token", body: { relayToken: "" }, detail: "relayToken: cleared" },
    {
      name: "token over a value that does not open",
      body: { relayToken: "new-secret" },
      detail: "relayToken: set",
      before: () => row("v1:AAA:BBB:CCC"),
    },
    {
      name: "several fields, one of them unchanged",
      body: { name: "b", host: "a.example", relayToken: "new-secret" },
      detail: "name, relayToken: set",
    },
    { name: "alerts turned off", body: { alertsEnabled: false }, detail: "alertsEnabled: off" },
    {
      name: "alerts turned on again, with a new name",
      body: { name: "b", alertsEnabled: true },
      detail: "name, alertsEnabled: on",
      before: () => ({ ...row(null), alertsEnabled: false }),
    },
  ])("names what changed: $name", async ({ body, detail, before }) => {
    const entries = await patch(before ? before() : stored(), body);
    expect(entries).toEqual([
      expect.objectContaining({ action: "server.update", detail }),
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/secret|pw-old/);
  });

  it.each<{ name: string; body: Record<string, unknown>; before?: () => ReturnType<typeof row> }>([
    { name: "empty body", body: {} },
    {
      name: "every stored value resent, the token included",
      body: {
        name: "a",
        host: "a.example",
        relayUrl: "https://user:pw-old@relay.example.com/base",
        sshKeyPath: "/keys/a",
        relayToken: "stored-secret",
        alertsEnabled: true,
      },
    },
    { name: "clearing a token that is not set", body: { relayToken: "" }, before: () => row(null) },
  ])("writes none when nothing changes: $name", async ({ body, before }) => {
    expect(await patch(before ? before() : stored(), body)).toEqual([]);
  });

  // The audit page shows a non-admin the entries of their own actorUserId.
  it("records the target, the actor and the owner who made the change", async () => {
    const before = { ...row(null), userId: "user-a" as unknown as null };
    mServer.findUnique.mockResolvedValue(before);
    mServer.update.mockResolvedValue({ ...before, host: "b.example" });
    const owner = { userId: "user-a", isAdmin: false, authType: "session" };
    const res = await appFor(owner).request("/servers/srv-a", asJson("PATCH", { host: "b.example" }));
    expect(res.status).toBe(200);
    expect(vi.mocked(prisma.auditLog.create).mock.calls.map((c) => c[0].data)).toEqual([
      {
        action: "server.update",
        target: "a (b.example)",
        detail: "host: a.example -> b.example",
        actor: "session",
        actorUserId: "user-a",
      },
    ]);
  });

  it("stores alertsEnabled and answers with it", async () => {
    mServer.findUnique.mockResolvedValue(row(null));
    mServer.update.mockResolvedValue({ ...row(null), alertsEnabled: false });
    const res = await appFor().request("/servers/srv-a", asJson("PATCH", { alertsEnabled: false }));
    expect(res.status).toBe(200);
    expect(mServer.update.mock.calls[0]?.[0].data.alertsEnabled).toBe(false);
    expect(((await res.json()) as { server: { alertsEnabled: boolean } }).server.alertsEnabled).toBe(false);
  });

  it.each(["false", 0, null])("refuses alertsEnabled %j with 400 and writes nothing", async (alertsEnabled) => {
    mServer.findUnique.mockResolvedValue(row(null));
    const res = await appFor().request("/servers/srv-a", asJson("PATCH", { alertsEnabled }));
    expect(res.status).toBe(400);
    expect(mServer.update).not.toHaveBeenCalled();
  });

  it("writes none when the update fails", async () => {
    mServer.findUnique.mockResolvedValue(stored());
    mServer.update.mockRejectedValue(new Error("gone"));
    const res = await appFor().request("/servers/srv-a", asJson("PATCH", { name: "b" }));
    expect(res.status).toBe(404);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});

describe("GET /api/servers/:id/system", () => {
  it("opens the sealed stored token before sending the bearer", async () => {
    mServer.findUnique.mockResolvedValue(row(sealRelayToken("system-bearer-token")));
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ cpu: 1 }));
    const res = await appFor().request("/servers/srv-a/system");
    expect(res.status).toBe(200);
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ Authorization: "Bearer system-bearer-token" });
    fetchSpy.mockRestore();
  });

  it("a stored value that does not open answers 502 and never issues the fetch", async () => {
    mServer.findUnique.mockResolvedValue(row("v1:AAA:BBB:CCC"));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
    const res = await appFor().request("/servers/srv-a/system");
    expect(res.status).toBe(502);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// Guards the invariant every fixture above leans on: sealing is per-call
// (random IV), so a stored value equal to its own plaintext would mean the
// write path bypassed sealRelayToken.
describe("write-path guard", () => {
  it("sealRelayToken output is never equal to its input", () => {
    expect(sealRelayToken("x")).not.toBe("x");
  });
});

describe("audit target of a host with a user and password part", () => {
  const withUserinfo = { ...row(null), host: "root:secret-pw@a.example" };

  it.each([
    { action: "server.create", url: "/servers", init: asJson("POST", { name: "a", host: withUserinfo.host }) },
    { action: "server.delete", url: "/servers/srv-a", init: { method: "DELETE" } },
  ])("$action names the host alone", async ({ action, url, init }) => {
    // The create route lists the servers on the host (none here), the delete
    // route reads the row.
    mServer.findMany.mockResolvedValue([]);
    mServer.findUnique.mockResolvedValue(withUserinfo);
    mServer.create.mockResolvedValue(withUserinfo);
    mServer.delete.mockResolvedValue(withUserinfo);
    const res = await appFor().request(url, init);
    expect(res.ok).toBe(true);
    const entries = vi.mocked(prisma.auditLog.create).mock.calls.map((c) => [c[0].data.action, c[0].data.target]);
    expect(entries).toEqual([[action, "a (a.example)"]]);
  });
});

describe("audit: what is shown of a host or relay URL", () => {
  const HIDDEN = "address hidden: host unclear as written";
  const OLD = "https://relay.example.com/base";

  it.each<{ value: string; shown: string; relayShown?: string; userPart: boolean }>([
    { value: "https://other.example.com/base", shown: "https://other.example.com/base", userPart: false },
    { value: "https://u:secret-pw@h.example/base", shown: "https://h.example/base", userPart: true },
    { value: "https://u:secret-pw@h.example\\base", shown: "https://h.example/base", userPart: true },
    // An SSH host; a relay URL of that form names no host.
    { value: "user:secret-pw@h.example", shown: "h.example", relayShown: HIDDEN, userPart: false },
    { value: "evil.example.org:443/x@relay.example.com", shown: "relay.example.com", relayShown: HIDDEN, userPart: false },
    // The host of these is evil.example.org, not what follows the "@".
    { value: "https://evil.example.org/x@relay.example.com/base", shown: HIDDEN, userPart: false },
    { value: "https://evil.example.org\\x@relay.example.com/base", shown: HIDDEN, userPart: false },
    { value: "https://evil.example.org?x@relay.example.com/base", shown: HIDDEN, userPart: false },
    { value: "https://evil.example.org#x@relay.example.com/base", shown: HIDDEN, userPart: false },
    { value: "http:evil/x@relay.example.com", shown: HIDDEN, userPart: false },
    // Parsed as a URL, these leave part of the password as host or path.
    { value: "http:se/kret@h.example", shown: HIDDEN, userPart: false },
    { value: "http://u:12/ss@h.example", shown: HIDDEN, userPart: false },
    { value: "http:se/x@h.example/..", shown: HIDDEN, userPart: false },
    { value: "http:sekret@h.example", shown: HIDDEN, userPart: false },
    { value: "http:se/a://kret@h.example", shown: HIDDEN, userPart: false },
  ])("$value is shown as $shown", async ({ value, shown, relayShown, userPart }) => {
    mServer.findUnique.mockResolvedValueOnce({ ...row(null), relayUrl: OLD });
    mServer.update.mockResolvedValue({ ...row(null), relayUrl: value });
    const patched = await appFor().request("/servers/srv-a", asJson("PATCH", { relayUrl: value }));
    expect(patched.status).toBe(200);
    mServer.findMany.mockResolvedValueOnce([]);
    mServer.create.mockResolvedValue({ ...row(null), host: value });
    const created = await appFor().request("/servers", asJson("POST", { name: "a", host: value }));
    expect(created.status).toBe(201);

    const [change, creation] = vi.mocked(prisma.auditLog.create).mock.calls.map((c) => c[0].data);
    const note = userPart ? " (userinfo changed)" : "";
    expect(change?.detail).toBe(`relayUrl: ${OLD} -> ${relayShown ?? shown}${note}`);
    expect(creation?.target).toBe(`a (${shown})`);
  });
});
