// Dashboard status summary: answers "is anything wrong or running right now"
// from the server list and the recent deploy list the dashboard already loads.
// Pure function so every state is unit-testable without rendering.

import { deployStatusBadge, type DeployOutcome } from "./status";

export interface StatusServer {
  id: string;
  name: string;
  status: string;
}

export interface StatusDeploy {
  id: string;
  status: string;
  blocked?: boolean;
  /** The stored row kind; `refused` rows never ran. */
  kind?: string;
  /** Backend verdict (see status.ts); `rolled_back_healthy` turns a failed deploy into a warning, not an outage. */
  outcome?: DeployOutcome | null;
  createdAt: string;
  serverId?: string;
  appId?: string;
  app: { name: string };
  server: { name: string };
}

export interface StatusIssue {
  key: string;
  /** What the issue is about, e.g. "srv-a" or "my-app on srv-a". */
  subject: string;
  /** Short state in words, e.g. "offline" or "last deploy failed". */
  detail: string;
  /** Status dot suffix (status-dot-<tone>). */
  tone: "offline" | "failed" | "no-relay" | "warning" | "unknown";
  href: string;
}

export interface RunningDeploy {
  key: string;
  subject: string;
}

export type DashboardLevel = "attention" | "running" | "unchecked" | "ok" | "empty";

export interface DashboardStatus {
  level: DashboardLevel;
  issues: StatusIssue[];
  running: RunningDeploy[];
  serversOnline: number;
  serversTotal: number;
  /** Servers whose status this summary does not recognize (offline, no-relay, auth and unknown are issues, not gaps). */
  serversUnchecked: number;
}

// Deploy outcomes that need a human. `success` is fine; `running` and `pending`
// are handled as in-flight, never as a problem. The tone follows the canonical
// badge mapping (deployStatusBadge): danger is red, warning is amber.
const PROBLEM_DEPLOY_STATUS = new Set(["failed", "interrupted", "rolled_back"]);

export function summarizeDashboardStatus(servers: StatusServer[], deploys: StatusDeploy[]): DashboardStatus {
  const issues: StatusIssue[] = [];

  for (const s of servers) {
    if (s.status === "offline") {
      issues.push({ key: `server-${s.id}`, subject: s.name, detail: "offline", tone: "offline", href: `/servers/${s.id}` });
    } else if (s.status === "auth") {
      issues.push({ key: `server-${s.id}`, subject: s.name, detail: "relay auth failed, check the relay token", tone: "warning", href: `/servers/${s.id}` });
    } else if (s.status === "no-relay") {
      issues.push({ key: `server-${s.id}`, subject: s.name, detail: "no relay installed", tone: "no-relay", href: `/servers/${s.id}` });
    } else if (s.status === "unknown") {
      issues.push({ key: `server-${s.id}`, subject: s.name, detail: "status unknown", tone: "unknown", href: `/servers/${s.id}` });
    }
  }

  // Only the newest deploy of each app on each server counts: a later success
  // supersedes an earlier failure, so a fixed problem stops showing up.
  const newestFirst = [...deploys].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const seen = new Set<string>();
  const running: RunningDeploy[] = [];
  for (const d of newestFirst) {
    const key = `${d.serverId ?? d.server.name}/${d.appId ?? d.app.name}`;
    const subject = `${d.app.name} on ${d.server.name}`;
    // A deploy the relay refused as busy (kind `refused`, no verdict) never
    // ran and must not hide the running deploy or the last result. A refused
    // scheduled deploy has a verdict and stays a failure to look at.
    if (d.kind === "refused" && !d.outcome) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    if (d.status === "running") running.push({ key: `run-${d.id}`, subject });
    if (PROBLEM_DEPLOY_STATUS.has(d.status)) {
      const badge = deployStatusBadge(d.status, d.blocked, d.outcome);
      const tone: StatusIssue["tone"] = badge.className === "badge-danger" ? "failed" : "warning";
      const label = badge.label.toLowerCase();
      issues.push({ key: `deploy-${d.id}`, subject, detail: `last deploy ${label}`, tone, href: "/deploys" });
    }
  }

  const serversOnline = servers.filter((s) => s.status === "online").length;
  // "Unchecked" is only for statuses this summary does not know how to
  // explain; offline, no-relay, auth and unknown are listed issues, not gaps.
  const serversUnchecked = servers.filter((s) => !["online", "offline", "auth", "no-relay", "unknown"].includes(s.status)).length;
  const level: DashboardLevel =
    issues.length > 0
      ? "attention"
      : running.length > 0
        ? "running"
        : servers.length === 0
          ? "empty"
          : serversUnchecked > 0
            ? "unchecked"
            : "ok";

  return { level, issues, running, serversOnline, serversTotal: servers.length, serversUnchecked };
}
