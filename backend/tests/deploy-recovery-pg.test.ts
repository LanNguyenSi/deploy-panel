import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@prisma/client";

/**
 * The App-card guard of connection-lost recovery (settleRecoveredAppCard in
 * lib/deploy-recovery.ts) against a REAL Postgres.
 *
 * The rest of the backend suite mocks Prisma, so the relation filter the guard
 * sends (`deploys: { none: { ... NOT: { kind, status } } }`) is only ever
 * compared as an object there. This file runs it: it applies the committed
 * migrations to a scratch schema, seeds Deploy rows of each kind and state, and
 * checks which of them keep the App card, with the same filter production uses
 * (newerRowsKeepCard) and once end to end through recoverBrokenDeploy.
 *
 * Gated on DEPLOY_PANEL_PG_TEST_URL, a Postgres connection URL for a database
 * the test may create and drop a schema in (for example
 * postgresql://postgres:postgres@localhost:5432/deploy_panel). Without it the
 * suite is skipped, which the backend-test job (no Postgres) relies on; the
 * migrations job in .github/workflows/ci.yml sets it. To run it locally:
 *
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=postgres postgres:16
 *   DEPLOY_PANEL_PG_TEST_URL=postgresql://postgres:postgres@localhost:55432/postgres \
 *     npx vitest run tests/deploy-recovery-pg.test.ts      (from backend/)
 */

const baseUrl = process.env.DEPLOY_PANEL_PG_TEST_URL;
const enabled = typeof baseUrl === "string" && baseUrl.length > 0;
if (!enabled) {
  console.warn(
    "[deploy-recovery-pg] skipped: DEPLOY_PANEL_PG_TEST_URL is not set, so the App-card guard filter was not run against a real Postgres",
  );
}

vi.mock("../src/lib/post-deploy-gate.js", () => ({ verifyDeployHealth: vi.fn() }));
vi.mock("../src/lib/relay.js", () => ({ relayRequest: vi.fn() }));

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const schemaPath = path.join(repoRoot, "backend/prisma/schema.prisma");

const START = new Date("2026-10-06T10:00:00.000Z");
const LATER = new Date(START.getTime() + 90_000);
const EARLIER = new Date(START.getTime() - 90_000);

type Row = { id: string; status: string; createdAt: Date; kind?: string };

describe.skipIf(!enabled)("App-card guard of connection-lost recovery on a real Postgres", () => {
  // A generated name made of hex digits only, so quoting it into DDL is safe.
  const schema = `dp_pg_test_${randomBytes(6).toString("hex")}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  let newerRowsKeepCard: (typeof import("../src/lib/deploy-recovery.js"))["newerRowsKeepCard"];
  let recoverBrokenDeploy: (typeof import("../src/lib/deploy-recovery.js"))["recoverBrokenDeploy"];
  let verifyDeployHealth: ReturnType<typeof vi.fn>;
  let serverSeq = 0;

  const urlFor = (schemaName: string) => {
    const u = new URL(baseUrl as string);
    u.searchParams.set("schema", schemaName);
    return u.toString();
  };

  beforeAll(async () => {
    const { PrismaClient: Client } = await import("@prisma/client");
    const scratchUrl = urlFor(schema);
    // `migrate deploy` creates the schema when it is missing and applies every
    // committed migration to it, so the column and its default come from the
    // migration SQL, not from schema.prisma.
    execFileSync(path.join(repoRoot, "node_modules/.bin/prisma"), ["migrate", "deploy", "--schema", schemaPath], {
      env: { ...process.env, DATABASE_URL: scratchUrl },
      stdio: "pipe",
    });
    admin = new Client({ datasourceUrl: baseUrl });
    db = new Client({ datasourceUrl: scratchUrl });
    // deploy-recovery.ts builds its client from DATABASE_URL on first import.
    process.env.DATABASE_URL = scratchUrl;
    const mod = await import("../src/lib/deploy-recovery.js");
    newerRowsKeepCard = mod.newerRowsKeepCard;
    recoverBrokenDeploy = mod.recoverBrokenDeploy;
    verifyDeployHealth = (await import("../src/lib/post-deploy-gate.js")).verifyDeployHealth as unknown as ReturnType<
      typeof vi.fn
    >;
  }, 120_000);

  afterAll(async () => {
    try {
      await admin?.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin?.$disconnect();
      await db?.$disconnect();
      const { prisma } = await import("../src/lib/prisma.js");
      await prisma.$disconnect();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** One server and one app with `deploy d1` (the dropped one, still running) plus the given rows. */
  async function seed(rows: Row[]) {
    const n = ++serverSeq;
    const server = await db.server.create({ data: { name: `srv-${n}`, host: `host-${n}.example.test` } });
    const app = await db.app.create({
      data: { serverId: server.id, name: "my-app", path: "/home/deploy/apps/my-app", status: "deploying" },
    });
    const created = { appId: app.id, serverId: server.id, ids: new Map<string, string>() };
    for (const row of [{ id: "dropped", status: "running", createdAt: START }, ...rows]) {
      const made = await db.deploy.create({
        data: {
          serverId: server.id,
          appId: app.id,
          status: row.status,
          createdAt: row.createdAt,
          // An absent kind is the column default, as for a row written by a route that never names one.
          ...(row.kind === undefined ? {} : { kind: row.kind }),
        },
      });
      created.ids.set(row.id, made.id);
    }
    return created;
  }

  /** The guard's exact statement: does the card write land (count 1) or not (count 0)? */
  async function guardedWrite(seeded: Awaited<ReturnType<typeof seed>>): Promise<number> {
    const { count } = await db.app.updateMany({
      where: { id: seeded.appId, deploys: newerRowsKeepCard(seeded.ids.get("dropped") as string, START) },
      data: { status: "unhealthy" },
    });
    return count;
  }

  it("the migration adds the column with the default deploy, and a row inserted without a kind reads back as a deploy", async () => {
    const seeded = await seed([{ id: "plain", status: "success", createdAt: LATER }]);
    const row = await db.deploy.findUnique({ where: { id: seeded.ids.get("plain") as string } });
    expect(row?.kind).toBe("deploy");
    const columns = await db.$queryRawUnsafe<Array<{ is_nullable: string; column_default: string }>>(
      `SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = 'deploys' AND column_name = 'kind'`,
    );
    expect(columns).toHaveLength(1);
    expect(columns[0].is_nullable).toBe("NO");
    expect(columns[0].column_default).toContain("deploy");
  });

  const CASES: Array<{ name: string; rows: Row[]; writes: boolean }> = [
    { name: "no other row at all", rows: [], writes: true },
    {
      name: "only older rows of every kind",
      rows: [
        { id: "o1", status: "failed", createdAt: EARLIER, kind: "deploy" },
        { id: "o2", status: "rolled_back", createdAt: EARLIER, kind: "rollback" },
        { id: "o3", status: "running", createdAt: EARLIER, kind: "rollback" },
      ],
      writes: true,
    },
    { name: "a newer real deploy that is running", rows: [{ id: "n", status: "running", createdAt: LATER, kind: "deploy" }], writes: false },
    { name: "a newer real deploy that finished", rows: [{ id: "n", status: "success", createdAt: LATER, kind: "deploy" }], writes: false },
    { name: "a newer real deploy that failed", rows: [{ id: "n", status: "failed", createdAt: LATER, kind: "deploy" }], writes: false },
    { name: "a newer row without a kind (the default)", rows: [{ id: "n", status: "failed", createdAt: LATER }], writes: false },
    { name: "a newer rollback that is still running", rows: [{ id: "n", status: "running", createdAt: LATER, kind: "rollback" }], writes: true },
    { name: "a newer rollback that finished (rolled_back)", rows: [{ id: "n", status: "rolled_back", createdAt: LATER, kind: "rollback" }], writes: false },
    { name: "a newer rollback that finished (failed)", rows: [{ id: "n", status: "failed", createdAt: LATER, kind: "rollback" }], writes: false },
    { name: "a newer rollback that finished (interrupted)", rows: [{ id: "n", status: "interrupted", createdAt: LATER, kind: "rollback" }], writes: false },
    { name: "a newer rollback that finished (success)", rows: [{ id: "n", status: "success", createdAt: LATER, kind: "rollback" }], writes: false },
    { name: "a newer refused scheduled row", rows: [{ id: "n", status: "failed", createdAt: LATER, kind: "refused" }], writes: true },
    { name: "a newer refused row that was left running", rows: [{ id: "n", status: "running", createdAt: LATER, kind: "refused" }], writes: true },
    { name: "a newer row of a kind this code does not know", rows: [{ id: "n", status: "failed", createdAt: LATER, kind: "future-kind" }], writes: false },
    {
      name: "a running rollback and a refused row, then a real deploy after them",
      rows: [
        { id: "n1", status: "running", createdAt: LATER, kind: "rollback" },
        { id: "n2", status: "failed", createdAt: new Date(LATER.getTime() + 1_000), kind: "refused" },
        { id: "n3", status: "running", createdAt: new Date(LATER.getTime() + 2_000), kind: "deploy" },
      ],
      writes: false,
    },
    {
      name: "a running rollback and a refused row only",
      rows: [
        { id: "n1", status: "running", createdAt: LATER, kind: "rollback" },
        { id: "n2", status: "failed", createdAt: new Date(LATER.getTime() + 1_000), kind: "refused" },
      ],
      writes: true,
    },
    { name: "a row created in the same millisecond as the dropped one", rows: [{ id: "n", status: "running", createdAt: START, kind: "deploy" }], writes: true },
  ];

  for (const c of CASES) {
    it(`${c.name}: the card write ${c.writes ? "lands" : "is blocked"}`, async () => {
      const seeded = await seed(c.rows);
      expect(await guardedWrite(seeded)).toBe(c.writes ? 1 : 0);
      const app = await db.app.findUnique({ where: { id: seeded.appId } });
      expect(app?.status).toBe(c.writes ? "unhealthy" : "deploying");
    });
  }

  it("a newer row of ANOTHER app does not block the card", async () => {
    const seeded = await seed([]);
    const other = await db.app.create({
      data: { serverId: seeded.serverId, name: "other-app", path: "/home/deploy/apps/other-app" },
    });
    await db.deploy.create({
      data: { serverId: seeded.serverId, appId: other.id, status: "running", createdAt: LATER, kind: "deploy" },
    });
    expect(await guardedWrite(seeded)).toBe(1);
  });

  // End to end: the verdict and the card are written by recoverBrokenDeploy
  // itself, over the same rows.
  describe("recoverBrokenDeploy over real rows", () => {
    const recover = async (rows: Row[]) => {
      verifyDeployHealth.mockResolvedValue({ healthy: false, reason: "service web is restarting" });
      const seeded = await seed(rows);
      await recoverBrokenDeploy(seeded.ids.get("dropped") as string, seeded.appId, seeded.serverId, "my-app", "socket hang up");
      const app = await db.app.findUnique({ where: { id: seeded.appId } });
      const dropped = await db.deploy.findUnique({ where: { id: seeded.ids.get("dropped") as string } });
      return { app, dropped };
    };

    it("a newer rollback still running: the dropped deploy's verdict and its card are written", async () => {
      const { app, dropped } = await recover([{ id: "n", status: "running", createdAt: LATER, kind: "rollback" }]);
      expect(dropped?.status).toBe("failed");
      expect(app?.status).toBe("unhealthy");
    });

    it("a newer refused scheduled row: the dropped deploy's verdict and its card are written", async () => {
      const { app, dropped } = await recover([{ id: "n", status: "failed", createdAt: LATER, kind: "refused" }]);
      expect(dropped?.status).toBe("failed");
      expect(app?.status).toBe("unhealthy");
    });

    it("a newer real deploy: the verdict lands on the dropped row, the card stays with the newer deploy", async () => {
      const { app, dropped } = await recover([{ id: "n", status: "running", createdAt: LATER, kind: "deploy" }]);
      expect(dropped?.status).toBe("failed");
      expect(app?.status).toBe("deploying");
    });

    it("a newer finished rollback: the verdict lands on the dropped row, the card stays as the rollback left it", async () => {
      const { app, dropped } = await recover([{ id: "n", status: "rolled_back", createdAt: LATER, kind: "rollback" }]);
      expect(dropped?.status).toBe("failed");
      expect(app?.status).toBe("deploying");
    });
  });
});
