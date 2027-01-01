import { prisma } from "./prisma.js";
import { streamDeploy } from "./stream-deploy.js";
import { recoverStuckDeploys } from "./startup.js";
import { assertServerTargetsAllowed } from "../services/probe-guard.js";
import { isValidAppName } from "./app-name.js";
import { connectGuardRequired } from "./connect-guard.js";
import { isMetricsOnly } from "./relay-role.js";
import { audit } from "./audit.js";
import { isAllowedUser } from "../middleware/auth.js";

const CHECK_INTERVAL = 60_000; // 1 minute

export function startScheduler() {
  console.log("[scheduler] Started — checking for due deploys every 60s");
  setInterval(checkScheduled, CHECK_INTERVAL);
  // Also check immediately on startup
  setTimeout(checkScheduled, 5_000);

  // Stuck-deploy sweep, periodic (not just the one-shot boot-time call in
  // server.ts): a panel restart during a deploy that was still young at
  // boot time (e.g. the self-deploy case, where the panel replaces its own
  // container mid-deploy) used to never get swept once it aged past
  // STUCK_THRESHOLD_MS, because nothing ran recoverStuckDeploys again after
  // startup. Reusing CHECK_INTERVAL keeps it comfortably inside
  // startup.ts's 2-minute threshold without a second interval constant.
  // See deploy-recovery.ts's active-deploy registry for how this avoids touching a
  // deploy genuinely still streaming in this process.
  //
  // recoverStuckDeploys is an async function passed straight to
  // setInterval: a rejection from it would otherwise become an unhandled
  // rejection on every tick. Node >=20 (this package's engines pin)
  // defaults to --unhandled-rejections=throw, and prod runs as a single
  // container under `restart: unless-stopped`, so an unguarded rejection
  // here would crash and restart the process roughly once a minute on any
  // DB blip. server.ts's own boot-time call already wraps this the same
  // way; this closes the same gap for the periodic call.
  setInterval(() => {
    recoverStuckDeploys().catch((err) => {
      console.error("[scheduler] periodic stuck-deploy sweep failed:", err);
    });
  }, CHECK_INTERVAL);
}

export async function checkScheduled() {
  const now = new Date();

  const due = await prisma.scheduledDeploy.findMany({
    where: {
      status: "pending",
      scheduledFor: { lte: now },
    },
    include: { server: { include: { user: { select: { githubLogin: true } } } } },
  });

  for (const entry of due) {
    // A ScheduledDeploy row stored before `POST /api/scheduled` started
    // validating names can still carry a hostile app name (e.g. `../x`),
    // which the upsert below would put straight into an app row path and
    // streamDeploy into the relay URL. Cancel such an entry on sight: no
    // App row, no Deploy row, no relay call. The raw name is only ever
    // echoed into this log line, never trusted for anything else.
    if (!isValidAppName(entry.appName)) {
      await prisma.scheduledDeploy.update({
        where: { id: entry.id },
        data: { status: "cancelled" },
      });
      console.warn(`[scheduler] Cancelled scheduled deploy ${entry.id}: app name ${JSON.stringify(entry.appName)} is not a safe path segment`);
      await audit("schedule.cancel", entry.appName, "cancelled by the scheduler: app name is not a safe path segment", "scheduler", null);
      continue;
    }

    // The server became a device after the entry was made: cancel it before any
    // row or relay call, like an unsafe app name above.
    if (isMetricsOnly(entry.server)) {
      await prisma.scheduledDeploy.update({
        where: { id: entry.id },
        data: { status: "cancelled" },
      });
      console.warn(`[scheduler] Cancelled scheduled deploy ${entry.id}: metrics_only, the server's relay only reports metrics`);
      await audit("schedule.cancel", entry.appName, "cancelled by the scheduler: metrics_only, the server's relay only reports metrics", "scheduler", null);
      continue;
    }

    console.log(`[scheduler] Triggering scheduled deploy: ${entry.appName} on ${entry.server.name}`);

    // Mark as triggered
    await prisma.scheduledDeploy.update({
      where: { id: entry.id },
      data: { status: "triggered" },
    });

    // Find or create app
    const app = await prisma.app.upsert({
      where: { serverId_name: { serverId: entry.serverId, name: entry.appName } },
      update: {},
      create: { serverId: entry.serverId, name: entry.appName, path: `/home/deploy/apps/${entry.appName}` },
    });

    // Create deploy record
    const deploy = await prisma.deploy.create({
      data: {
        serverId: entry.serverId,
        appId: app.id,
        status: "running",
        triggeredBy: "scheduled",
      },
    });

    // Link deploy to scheduled entry
    await prisma.scheduledDeploy.update({
      where: { id: entry.id },
      data: { deployId: deploy.id },
    });

    // A server owned by a non-admin (userId set; null is the admin-shared
    // fleet) is checked with the owner's rights, since this runs with no
    // request actor. The owner has to pass the login allowlist (the rule of
    // requireAuth; the row does not say who scheduled the deploy), and the
    // server gets the same relayUrl host check as the request paths, so a
    // stored private or loopback relayUrl fails the deploy here instead of
    // making the panel call it. Either refusal leaves the scheduled entry
    // `triggered`, pointing at the failed deploy row, like any other failed
    // deploy.
    if (entry.server.userId) {
      let reason: string | null = null;
      if (!isAllowedUser(entry.server.user)) {
        reason =
          "scheduled deploy not run: owner_not_allowed, the GitHub login of the server owner is not in ALLOWED_GITHUB_LOGINS";
      } else {
        const check = await assertServerTargetsAllowed(
          { isAdmin: false },
          { relayUrl: entry.server.relayUrl },
          entry.server.id,
        );
        if (!check.ok) {
          reason =
            check.reason === "unparsable"
              ? "scheduled deploy not run: the stored relayUrl is not a valid URL"
              : "scheduled deploy not run: private_host, the stored relayUrl points at a private or loopback address";
        }
      }
      if (reason) {
        console.warn(`[scheduler] ${entry.appName} on ${entry.server.name}: ${reason}`);
        await prisma.deploy.update({
          where: { id: deploy.id },
          data: {
            status: "failed",
            // The row never dispatched and never touched the app card:
            // connection-lost recovery of an older deploy of the app must not
            // count it as a newer deploy (deploy-recovery.ts, newerRowsKeepCard).
            kind: "refused",
            // A JSON step array, like every other failure log (see stream-deploy.ts).
            log: JSON.stringify([{ name: "deploy", status: "failure", durationMs: 0, output: reason }]),
          },
        });
        continue;
      }
    }

    await prisma.app.update({ where: { id: app.id }, data: { status: "deploying" } });

    // Fire and forget — route through the SAME streamDeploy() every other
    // deploy trigger uses (panel button, bulk-deploy, v1 API), instead of a
    // second, divergent relayRequest call. Calling the relay directly here
    // used to skip BOTH the pre-deploy secret provisioning and the
    // required-env hard-fail gate (lib/provision-secrets.ts), reproducing
    // the exact METRICS_API_TOKEN incident for scheduled deploys: a
    // scheduled deploy would happily hit the relay even with a required key
    // missing. streamDeploy also already handles the SSE/JSON-fallback
    // relay response shapes and connection-lost recovery, so this removes a
    // second implementation of that instead of just adding the gate to it.
    streamDeploy({
      serverId: entry.serverId,
      deployId: deploy.id,
      appId: app.id,
      appName: entry.appName,
      relayUrl: entry.server.relayUrl ?? "",
      relayToken: entry.server.relayToken ?? null,
      relayRole: entry.server.relayRole,
      connectGuard: connectGuardRequired(entry.server),
      body: { force: entry.force },
      // upsert returned the row before the `deploying` update above, so this
      // is the status a preflight-blocked deploy restores.
      previousStatus: app.status,
    });
  }
}
