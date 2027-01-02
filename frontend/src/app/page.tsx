"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { getServers, getDeploys, deployApp, type ServerWithCount, type DeployWithRelations } from "@/lib/api";
import { getPinnedApps, type PinnedApp } from "@/lib/pinned";
import { useToast } from "@/components/Toast";
import { useConfirm } from "@/components/ConfirmDialog";
import { EmptyStateIcon } from "@/components/EmptyStateIcon";
import { StatusPanel } from "@/components/DashboardStatusPanel";
import { summarizeDashboardStatus } from "@/lib/dashboard-status";
import { deployStatusBadge, serverStatusBadge } from "@/lib/status";
import { isDevice } from "@/lib/devices";

export default function DashboardPage() {
  const [entries, setEntries] = useState<ServerWithCount[]>([]);
  const [deploys, setDeploys] = useState<DeployWithRelations[]>([]);
  const [loading, setLoading] = useState(true);
  const [pinned, setPinned] = useState<PinnedApp[]>([]);
  const { toast } = useToast();
  const { confirm } = useConfirm();

  useEffect(() => {
    setPinned(getPinnedApps());
    function loadAll() {
      Promise.all([getServers(), getDeploys({ limit: 10, excludeBusy: true })])
        .then(([s, d]) => {
          setEntries(s.servers);
          setDeploys(d.deploys);
        })
        .catch(console.error)
        .finally(() => setLoading(false));
    }

    loadAll();
    const interval = setInterval(loadAll, 15000);
    return () => clearInterval(interval);
  }, []);

  if (loading) {
    return (
      <main className="page-shell">
        <div className="page-header">
          <div>
            <div className="skeleton" style={{ width: 200, height: 28, marginBottom: "var(--space-2)" }} />
            <div className="skeleton" style={{ width: 160, height: 16 }} />
          </div>
        </div>
        <div className="card skeleton" style={{ height: 96, marginBottom: "var(--space-4)" }} />
        <div className="skeleton" style={{ width: 280, height: 16, marginBottom: "var(--space-8)" }} />
      </main>
    );
  }

  // A device is only measured: everything below that says "server" leaves it out.
  const servers = entries.filter((s) => !isDevice(s));
  const devices = entries.length - servers.length;
  const online = servers.filter((s) => s.status === "online").length;
  const totalApps = servers.reduce((sum, s) => sum + s._count.apps, 0);
  const recentSuccess = deploys.filter((d) => d.status === "success").length;
  const status = summarizeDashboardStatus(servers, deploys);

  return (
    <main className="page-shell">
      <div className="page-header">
        <div>
          <h1 className="page-title">Dashboard</h1>
          <p className="page-subtitle">Overview of your infrastructure</p>
        </div>
      </div>

      <StatusPanel status={status} deployCount={deploys.length} deviceCount={devices} />

      {/* Counters: secondary context, the status panel above is the lead */}
      <ul className="dashboard-counts" aria-label="Totals">
        <li><strong>{servers.length}</strong> {servers.length === 1 ? "server" : "servers"}{online > 0 && <> ({online} online)</>}{devices > 0 && <> and <strong>{devices}</strong> {devices === 1 ? "device" : "devices"}</>}</li>
        <li><strong>{totalApps}</strong> {totalApps === 1 ? "app" : "apps"}</li>
        <li>
          <strong>{deploys.length}</strong> recent {deploys.length === 1 ? "deploy" : "deploys"}
          {recentSuccess > 0 && <> ({recentSuccess} successful)</>}
        </li>
      </ul>

      {/* Pinned apps — quick deploy */}
      {pinned.length > 0 && (
        <section style={{ marginBottom: "var(--space-6)" }}>
          <h2 style={{ fontSize: "var(--text-md)", fontWeight: 600, marginBottom: "var(--space-3)" }}>Pinned Apps</h2>
          <div style={{ display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }}>
            {pinned.map((p) => (
              <div key={`${p.serverId}-${p.appName}`} className="card" style={{ padding: "var(--space-3) var(--space-4)", display: "flex", alignItems: "center", gap: "var(--space-3)" }}>
                <div>
                  <div style={{ fontWeight: 500, fontSize: "var(--text-sm)" }}>{p.appName}</div>
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>{p.serverName}</div>
                </div>
                <button
                  onClick={async () => {
                    const ok = await confirm({ title: "Deploy", message: `Deploy "${p.appName}" on ${p.serverName}?`, confirmLabel: "Deploy" });
                    if (!ok) return;
                    try {
                      await deployApp(p.serverId, p.appName, { force: true });
                      toast(`Deploy started: ${p.appName}`, "success");
                    } catch (err: any) {
                      toast(`Failed: ${err.message}`, "error");
                    }
                  }}
                  className="btn btn-primary btn-sm"
                >
                  Deploy
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="grid-two-col">
        {/* Server cards */}
        <section>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "var(--space-3)" }}>
            <h2 style={{ fontSize: "var(--text-md)", fontWeight: 600 }}>Servers</h2>
            <Link href="/servers" className="btn btn-secondary btn-sm">View all</Link>
          </div>
          {servers.length === 0 && devices > 0 ? (
            <div className="card empty-state" style={{ padding: "var(--space-8) var(--space-4)" }}>
              <EmptyStateIcon name="server" />
              <div className="empty-state-title">No servers to deploy to</div>
              <div className="empty-state-text">
                Your {devices === 1 ? "device is" : "devices are"} on the <Link href="/servers" style={{ textDecoration: "underline" }}>Servers page</Link>.
              </div>
            </div>
          ) : servers.length === 0 ? (
            <div className="card empty-state" style={{ padding: "var(--space-8) var(--space-4)" }}>
              <EmptyStateIcon name="server" />
              <div className="empty-state-title">No servers yet</div>
              <div className="empty-state-text">
                <Link href="/servers">Add your first server</Link> to start deploying.
              </div>
            </div>
          ) : (
            <div style={{ display: "grid", gap: "var(--space-2)" }}>
              {servers.map((s) => {
                const badge = serverStatusBadge(s.status);
                return (
                <Link key={s.id} href={`/servers/${s.id}`} className="card card-interactive" style={{ padding: "var(--space-3) var(--space-4)", display: "block" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)" }}>
                      <span className={`status-dot status-dot-${s.status}`} />
                      <div>
                        <div style={{ fontWeight: 600, color: "var(--text)" }}>{s.name}</div>
                        <div style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>
                          {s.host} · {s._count.apps} app{s._count.apps !== 1 ? "s" : ""}
                        </div>
                      </div>
                    </div>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)" }}>
                      <span className={`badge ${badge.className}`} title={badge.title}>
                        {badge.label}
                      </span>
                      {badge.hint && (
                        <span style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>
                          {badge.hint}
                        </span>
                      )}
                    </span>
                  </div>
                </Link>
                );
              })}
            </div>
          )}
        </section>

        {/* Recent deploys */}
        <section>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "var(--space-3)" }}>
            <h2 style={{ fontSize: "var(--text-md)", fontWeight: 600 }}>Recent Deploys</h2>
            <Link href="/deploys" className="btn btn-secondary btn-sm">View all</Link>
          </div>
          {deploys.length === 0 ? (
            <div className="card empty-state" style={{ padding: "var(--space-8) var(--space-4)" }}>
              <EmptyStateIcon name="deploy" />
              <div className="empty-state-title">No deployments yet</div>
              <div className="empty-state-text">Deploy an app to see activity here.</div>
            </div>
          ) : (
            <div className="card" style={{ overflow: "hidden" }}>
              {deploys.map((d, i) => {
                // A failed deploy whose rollback passed its health check is a warning (amber), not an outage.
                const rolledBackHealthy = d.status === "failed" && d.outcome === "rolled_back_healthy";
                const dotStatus = rolledBackHealthy ? "warning" : d.status;
                const statusLabel = rolledBackHealthy ? deployStatusBadge(d.status, d.blocked, d.outcome).label : d.status;
                return (
                <div
                  key={d.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "var(--space-3) var(--space-4)",
                    borderBottom: i < deploys.length - 1 ? "1px solid var(--border)" : "none",
                    fontSize: "var(--text-sm)",
                    transition: "background var(--transition-fast)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)" }}>
                    <span
                      className={`status-dot status-dot-${dotStatus}`}
                      role="img"
                      aria-label={`Status: ${statusLabel}`}
                      title={statusLabel}
                    />
                    <div>
                      <span style={{ fontWeight: 500, color: "var(--text)" }}>{d.app.name}</span>
                      <span style={{ color: "var(--muted)", marginLeft: "var(--space-2)" }}>
                        on {d.server.name}
                      </span>
                    </div>
                  </div>
                  <span style={{ color: "var(--muted)", fontSize: "var(--text-xs)" }}>
                    <span style={{ textTransform: "capitalize", marginRight: "var(--space-2)" }}>{statusLabel}</span>
                    {timeAgo(d.createdAt)}
                  </span>
                </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
