"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  getServers,
  createServer,
  deleteServer,
  testServer,
  getServerRelayStatus,
  selfUpdateServerRelay,
  treatAsServer,
  type RoleMismatch,
  type ServerWithCount,
  type SystemMetrics,
  type ServerRelayStatus,
} from "@/lib/api";
import { useToast } from "@/components/Toast";
import { useConfirm } from "@/components/ConfirmDialog";
import { serverStatusBadge } from "@/lib/status";
import { contactText, deviceStatus, isDevice, isUnreachable, lastReadingAt, readLive, systemName, type Live } from "@/lib/devices";
import { DeviceRelayUpdateNote } from "@/components/DeviceRelayUpdateNote";
import { ServerInstallWizard } from "@/components/ServerInstallWizard";
import { ServerUpdateImageDialog } from "@/components/ServerUpdateImageDialog";
import { EmptyStateIcon } from "@/components/EmptyStateIcon";

function shortRev(rev: string | null | undefined): string {
  return rev ? rev.slice(0, 7) : "unknown";
}

/** The list on screen and the number of the load that fetched it. */
type ServerList = { servers: ServerWithCount[]; seq: number };

/** `prev` with the value of one card set, or removed when there is none. */
function withCard<T>(prev: Record<string, T>, id: string, value: T | undefined): Record<string, T> {
  const next = { ...prev };
  if (value === undefined) delete next[id];
  else next[id] = value;
  return next;
}

export default function ServersPage() {
  const [list, setList] = useState<ServerList>({ servers: [], seq: 0 });
  const { servers } = list;
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [updatingRelay, setUpdatingRelay] = useState<string | null>(null);
  const [sshFallbackServer, setSshFallbackServer] = useState<ServerWithCount | null>(null);
  const [metrics, setMetrics] = useState<Record<string, SystemMetrics>>({});
  const [relayStatuses, setRelayStatuses] = useState<Record<string, ServerRelayStatus>>({});
  // Newest stored reading of each unreachable device; undefined when it could not be read.
  const [readings, setReadings] = useState<Record<string, string | null | undefined>>({});
  // What the last test of a server found, until another test or a role change.
  const [mismatches, setMismatches] = useState<Record<string, RoleMismatch>>({});
  const [live, setLive] = useState<Record<string, Live>>({});
  // The card the user tested or changed last, with the group it was in then and,
  // once the action reloads, the number of that load.
  const acted = useRef<{ id: string; device: boolean; seq?: number } | null>(null);
  const loadSeq = useRef(0);
  // The number of the load behind each value on screen; an older one never replaces it.
  const applied = useRef<Record<string, number>>({});
  const { toast } = useToast();
  const { confirm } = useConfirm();

  // A card that changes its group is mounted anew and drops the focus; put it
  // on the card's name, unless the user has meanwhile moved it elsewhere.
  useEffect(() => {
    const last = acted.current;
    if (!last) return;
    const server = list.servers.find((s) => s.id === last.id);
    if (server && isDevice(server) !== last.device) {
      acted.current = null;
      if (document.activeElement === document.body) {
        document.querySelector<HTMLElement>(`a[href="/servers/${server.id}"]`)?.focus();
      }
    } else if (last.seq !== undefined && list.seq >= last.seq) {
      // The action left the card where it was; a later change is not its doing.
      acted.current = null;
    }
  }, [list]);

  /** Takes note of load `seq` for `key`; false when a newer load has already answered it. */
  function isNewest(key: string, seq: number) {
    if (seq < (applied.current[key] ?? 0)) return false;
    applied.current[key] = seq;
    return true;
  }

  // Each value of a card is replaced when its own request settles, so a card keeps
  // what it last knew until then and a slow device holds back only itself.
  async function loadReading(s: ServerWithCount, seq: number) {
    // Fails for a server without a relay too; the card then shows dashes.
    const { system, live } = await readLive(s.id);
    if (!isNewest(`live:${s.id}`, seq)) return;
    setMetrics((prev) => withCard(prev, s.id, system));
    setLive((prev) => withCard(prev, s.id, live));
    let reading: { at: string | null | undefined } | undefined;
    if (isDevice(s) && isUnreachable(deviceStatus(s.status, live))) {
      try {
        reading = { at: await lastReadingAt(s.id) };
      } catch {
        reading = { at: undefined }; // the card says it is not known
      }
    }
    if (!isNewest(`reading:${s.id}`, seq)) return;
    setReadings((prev) => {
      const next = { ...prev };
      if (reading) next[s.id] = reading.at;
      else delete next[s.id];
      return next;
    });
  }

  async function loadRelayStatus(id: string, seq: number) {
    let status: ServerRelayStatus | undefined;
    try {
      status = await getServerRelayStatus(id);
    } catch { /* ignore — fail soft to unknown */ }
    if (isNewest(`relay:${id}`, seq)) setRelayStatuses((prev) => withCard(prev, id, status));
  }

  /**
   * Shows the list as soon as it has arrived; the cards then fill in one by one.
   * Resolves with the list, or, for `waitFor`, once that card has its values too.
   */
  async function load(waitFor?: string) {
    const seq = ++loadSeq.current;
    try {
      const data = await getServers();
      if (!isNewest("list", seq)) return;
      setList({ servers: data.servers, seq });
      const cards = data.servers.map((s) => ({
        id: s.id,
        done: Promise.allSettled([loadReading(s, seq), loadRelayStatus(s.id, seq)]),
      }));
      await cards.find((c) => c.id === waitFor)?.done;
    } catch (err) {
      console.error("Failed to load servers:", err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    const interval = setInterval(load, 30000);
    return () => clearInterval(interval);
  }, []);

  function setMismatch(id: string, mismatch: RoleMismatch | undefined) {
    setMismatches((prev) => {
      const next = { ...prev };
      if (mismatch) next[id] = mismatch;
      else delete next[id];
      return next;
    });
  }

  async function handleTest(server: ServerWithCount) {
    const { id } = server;
    const device = isDevice(server);
    const mark: NonNullable<typeof acted.current> = { id, device };
    acted.current = mark;
    setTesting(id);
    try {
      const result = await testServer(id);
      const failed = device && isUnreachable(result.status) ? "info" : "error";
      toast(`${device ? "Device" : "Server"} ${result.status}${result.message ? ` — ${result.message}` : ""}`, result.status === "online" ? "success" : failed);
      // An answer without a role says nothing, so only a reachable relay clears a notice.
      if (result.roleMismatch || result.status === "online") setMismatch(id, result.roleMismatch);
      mark.seq = loadSeq.current + 1;
      await load(id);
    } catch (err: any) {
      if (acted.current === mark) acted.current = null;
      toast(`Test failed: ${err.message}`, "error");
    } finally {
      setTesting(null);
    }
  }

  async function handleRelaySelfUpdate(server: ServerWithCount) {
    setUpdatingRelay(server.id);
    try {
      const result = await selfUpdateServerRelay(server.id);
      toast(
        `Relay on "${server.name}" updated (${shortRev(result.previousRevision)} → ${shortRev(result.relayRevision)})`,
        "success",
      );
      await load(server.id);
    } catch (err: any) {
      toast(`Relay self-update failed: ${err.message}`, "error");
    } finally {
      setUpdatingRelay(null);
    }
  }

  async function handleTreatAsServer(server: ServerWithCount) {
    const ok = await confirm({
      title: "Treat as server",
      message: `Treat "${server.name}" as a server? Deploys become possible: the panel can then deploy to it, change it and open SSH to it.`,
      confirmLabel: "Treat as server",
    });
    if (!ok) return;
    const mark: NonNullable<typeof acted.current> = { id: server.id, device: true };
    acted.current = mark;
    try {
      await treatAsServer(server.id);
      setMismatch(server.id, undefined);
      toast(`"${server.name}" is now treated as a server`, "success");
      mark.seq = loadSeq.current + 1;
      await load(server.id);
    } catch (err: any) {
      if (acted.current === mark) acted.current = null;
      toast(`Change failed: ${err.message}`, "error");
    }
  }

  async function handleDelete(server: ServerWithCount) {
    const { id, name } = server;
    const device = isDevice(server);
    const ok = await confirm(
      device
        ? {
            title: "Remove Device",
            message: `Remove "${name}"? This also removes its metric history.`,
            confirmLabel: "Remove",
            danger: true,
          }
        : {
            title: "Delete Server",
            message: `Delete "${name}"? This also removes all associated apps and deploy history.`,
            confirmLabel: "Delete",
            danger: true,
          },
    );
    if (!ok) return;
    try {
      await deleteServer(id);
      toast(device ? `Device "${name}" removed` : `Server "${name}" deleted`, "success");
      await load();
    } catch (err: any) {
      toast(`Delete failed: ${err.message}`, "error");
    }
  }

  const devices = servers.filter(isDevice);
  const deployable = servers.filter((s) => !isDevice(s));
  const count = (n: number, noun: string) => `${n} ${noun}${n !== 1 ? "s" : ""}`;

  function renderCard(s: ServerWithCount) {
    const device = isDevice(s);
    const rs = relayStatuses[s.id];
    const isOutdated = rs?.relayOutdated === true;
    // A server keeps showing its stored status.
    const status = device ? deviceStatus(s.status, live[s.id]) : s.status;
    const unreachable = device && isUnreachable(status);
    // An unreachable device is often just asleep: grey, not red.
    const badge = unreachable
      ? { ...serverStatusBadge(status), className: "badge-neutral" }
      : serverStatusBadge(status);
    const mismatch = mismatches[s.id];
    // A notice about the role the entry has meanwhile taken on would be stale.
    const reported = mismatch && (mismatch.reported === "metrics") !== device ? mismatch.reported : null;
    return (
    <div key={s.id} className="card" style={{ padding: "var(--space-4) var(--space-5)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "var(--space-3)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)", minWidth: 0 }}>
          <span className={`status-dot status-dot-${unreachable ? "unknown" : status}`} />
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)" }}>
              <Link href={`/servers/${s.id}`} style={{ fontWeight: 600, color: "var(--text)", fontSize: "var(--text-md)" }}>
                {s.name}
              </Link>
              {isOutdated && (
                <span
                  data-testid={`relay-outdated-${s.id}`}
                  className="badge badge-warning"
                  title={`Running relay commit ${rs?.relayRevision ?? "unknown"} is behind published latest ${rs?.latestRevision ?? "unknown"}`}
                >
                  <span aria-hidden="true">▲</span> Relay outdated ({shortRev(rs?.relayRevision)} → {shortRev(rs?.latestRevision)})
                </span>
              )}
              {rs?.relayOutdated === false && rs.relayRevision && (
                <span
                  data-testid={`relay-current-${s.id}`}
                  className="badge badge-neutral"
                  title={`Relay image revision ${rs.relayRevision} matches latest published image`}
                >
                  Relay {shortRev(rs.relayRevision)}
                </span>
              )}
            </div>
            <div style={{ fontSize: "var(--text-sm)", color: "var(--muted)", marginTop: 2 }}>
              {s.host} · {device ? `${systemName(s.platform)} · Metrics` : count(s._count.apps, "app")}
              {unreachable && s.id in readings && ` · ${contactText(status, s, readings[s.id])}`}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)" }}>
          <span className={`badge ${badge.className}`} title={badge.title}>
            {badge.label}
          </span>
          {badge.hint && (
            <span
              data-testid={`status-hint-${s.id}`}
              style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}
            >
              {badge.hint}
            </span>
          )}
          {!device && isOutdated && (
            <button
              type="button"
              onClick={() => void handleRelaySelfUpdate(s)}
              disabled={updatingRelay === s.id}
              className="btn btn-primary btn-sm"
            >
              {updatingRelay === s.id ? "Updating relay..." : "Update relay"}
            </button>
          )}
          {!device && (
            <button
              type="button"
              onClick={() => setSshFallbackServer(s)}
              className="btn btn-secondary btn-sm"
            >
              Update via SSH (fallback)
            </button>
          )}
          <button onClick={() => handleTest(s)} disabled={testing === s.id} className="btn btn-secondary btn-sm">
            {testing === s.id ? "Testing..." : "Test"}
          </button>
          <button onClick={() => handleDelete(s)} className="btn btn-danger btn-sm">
            {device ? "Remove" : "Delete"}
          </button>
        </div>
      </div>
      {reported && (
        <div role="status" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-3)", marginTop: "var(--space-3)", fontSize: "var(--text-sm)", color: "var(--warning-fg)" }}>
          <span>
            {reported === "full"
              ? "The relay now reports that it can deploy. This entry is still stored as a device."
              : "The relay reports that it only gives metrics. This entry is still stored as a server."}
          </span>
          {reported === "full" && (
            <button type="button" onClick={() => void handleTreatAsServer(s)} className="btn btn-secondary btn-sm">
              Treat as server
            </button>
          )}
        </div>
      )}
      {device && isOutdated && (
        <p data-testid={`relay-update-note-${s.id}`} style={{ marginTop: "var(--space-3)", fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          <DeviceRelayUpdateNote />
        </p>
      )}
      {/* Health metrics */}
      {/* `live` holds an entry once the first reading has settled, answered or not. */}
      <HealthMetrics system={metrics[s.id]} pending={!(s.id in live)} />
    </div>
    );
  }

  return (
    <main className="page-shell">
      <div className="page-header">
        <div>
          <h1 className="page-title">Servers</h1>
          <p className="page-subtitle">
            {count(deployable.length, "server")}
            {devices.length > 0 && ` and ${count(devices.length, "device")}`} configured
          </p>
        </div>
        <button onClick={() => setShowForm(!showForm)} className="btn btn-primary">
          {showForm ? "Cancel" : "+ Add Server"}
        </button>
      </div>

      {showForm && (
        <div className="animate-slide-up">
          <ServerAddPanel
            onDone={() => {
              setShowForm(false);
              toast("Server added", "success");
              load();
            }}
            onCancel={() => setShowForm(false)}
          />
        </div>
      )}

      {loading ? (
        <div style={{ display: "grid", gap: "var(--space-3)" }}>
          {[1, 2].map((i) => (
            <div key={i} className="card skeleton" style={{ height: 80 }} />
          ))}
        </div>
      ) : servers.length === 0 ? (
        <div className="card empty-state">
          <EmptyStateIcon name="server" />
          <div className="empty-state-title">No servers configured</div>
          <div className="empty-state-text">Add a server to start managing your deployments.</div>
        </div>
      ) : (
        devices.length === 0 ? (
          <div style={{ display: "grid", gap: "var(--space-3)" }}>{deployable.map(renderCard)}</div>
        ) : (
          <div style={{ display: "grid", gap: "var(--space-6)" }}>
            {deployable.length > 0 && <ServerGroup title="Servers">{deployable.map(renderCard)}</ServerGroup>}
            <ServerGroup title="Devices">{devices.map(renderCard)}</ServerGroup>
          </div>
        )
      )}

      {sshFallbackServer && (
        <ServerUpdateImageDialog
          serverId={sshFallbackServer.id}
          serverName={sshFallbackServer.name}
          serverHost={sshFallbackServer.host}
          defaultRelayDir={sshFallbackServer.relayDir ?? null}
          defaultRelayComposeFile={sshFallbackServer.relayComposeFile ?? null}
          onClose={() => setSshFallbackServer(null)}
          onUpdated={() => {
            void load();
            toast("Relay image updated", "success");
          }}
        />
      )}
    </main>
  );
}

function ServerGroup({ title, children }: { title: string; children: React.ReactNode }) {
  const id = `group-${title.toLowerCase()}`;
  return (
    <section aria-labelledby={id} style={{ display: "grid", gap: "var(--space-3)" }}>
      <h2 id={id} style={{ fontSize: "var(--text-md)", fontWeight: 600 }}>{title}</h2>
      {children}
    </section>
  );
}

/**
 * Parent panel for the add-server flow. Offers two entry points:
 * "Install relay for me" (SSH-wizard from ServerInstallWizard) and
 * "I already have a relay" (legacy manual form). The choice is
 * local state — no deep links, no cookies; refresh resets to the
 * chooser.
 */
function ServerAddPanel({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [mode, setMode] = useState<"choose" | "wizard" | "manual">("choose");

  if (mode === "wizard") {
    return (
      <ServerInstallWizard
        onCreated={onDone}
        onCancel={onCancel}
        onSwitchToManual={() => setMode("manual")}
      />
    );
  }
  if (mode === "manual") {
    return <AddServerForm onCreated={onDone} onCancel={onCancel} onSwitchToWizard={() => setMode("wizard")} />;
  }
  return (
    <div className="card" style={{ padding: "var(--space-5)", marginBottom: "var(--space-6)" }}>
      <h2 style={{ fontSize: "var(--text-md)", fontWeight: 600, marginBottom: "var(--space-2)" }}>
        Add Server
      </h2>
      <p style={{ fontSize: "var(--text-sm)", color: "var(--muted)", marginBottom: "var(--space-4)" }}>
        How do you want to connect this server?
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "var(--space-3)" }}>
        <button
          type="button"
          className="card"
          onClick={() => setMode("wizard")}
          style={{
            padding: "var(--space-4)",
            textAlign: "left",
            cursor: "pointer",
            border: "1px solid var(--border)",
            background: "var(--surface)",
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>Install relay for me</div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>
            Runs agent-relay&apos;s installer on a fresh VPS via ephemeral SSH.
            Credentials are used once and discarded.
          </div>
        </button>
        <button
          type="button"
          className="card"
          onClick={() => setMode("manual")}
          style={{
            padding: "var(--space-4)",
            textAlign: "left",
            cursor: "pointer",
            border: "1px solid var(--border)",
            background: "var(--surface)",
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>I already have a relay</div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>
            Paste the URL and token from a relay you already installed.
          </div>
        </button>
      </div>
      <div style={{ marginTop: "var(--space-3)", textAlign: "right" }}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function AddServerForm({
  onCreated,
  onCancel,
  onSwitchToWizard,
}: {
  onCreated: () => void;
  onCancel?: () => void;
  onSwitchToWizard?: () => void;
}) {
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [relayUrl, setRelayUrl] = useState("");
  const [relayToken, setRelayToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);

    try {
      await createServer({ name, host, relayUrl: relayUrl || undefined, relayToken: relayToken || undefined });
      onCreated();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="card" style={{ padding: "var(--space-5)", marginBottom: "var(--space-6)" }}>
      <h2 style={{ fontSize: "var(--text-md)", fontWeight: 600, marginBottom: "var(--space-4)" }}>Add Server</h2>
      <div className="grid-form">
        <div>
          <label htmlFor="srv-name" style={{ display: "block", fontSize: "var(--text-xs)", color: "var(--muted)", marginBottom: "var(--space-1)", fontWeight: 500 }}>
            Server name
          </label>
          <input id="srv-name" type="text" placeholder="e.g. Production VPS" value={name} onChange={(e) => setName(e.target.value)} required className="input" aria-describedby={error ? "srv-form-error" : undefined} />
        </div>
        <div>
          <label htmlFor="srv-host" style={{ display: "block", fontSize: "var(--text-xs)", color: "var(--muted)", marginBottom: "var(--space-1)", fontWeight: 500 }}>
            Host
          </label>
          <input id="srv-host" type="text" placeholder="e.g. 192.168.1.100" value={host} onChange={(e) => setHost(e.target.value)} required className="input" aria-describedby={error ? "srv-form-error" : undefined} />
        </div>
        <div>
          <label htmlFor="srv-relay-url" style={{ display: "block", fontSize: "var(--text-xs)", color: "var(--muted)", marginBottom: "var(--space-1)", fontWeight: 500 }}>
            Relay URL <span style={{ color: "var(--muted)" }}>(optional)</span>
          </label>
          <input id="srv-relay-url" type="url" placeholder="https://relay.example.com" value={relayUrl} onChange={(e) => setRelayUrl(e.target.value)} className="input" aria-describedby={error ? "srv-form-error" : undefined} />
        </div>
        <div>
          <label htmlFor="srv-relay-token" style={{ display: "block", fontSize: "var(--text-xs)", color: "var(--muted)", marginBottom: "var(--space-1)", fontWeight: 500 }}>
            Relay token <span style={{ color: "var(--muted)" }}>(optional)</span>
          </label>
          <input id="srv-relay-token" type="text" placeholder="Token" value={relayToken} onChange={(e) => setRelayToken(e.target.value)} className="input" aria-describedby={error ? "srv-form-error" : undefined} />
        </div>
      </div>
      {error && (
        <p role="alert" id="srv-form-error" className="form-error" style={{ marginTop: "var(--space-3)" }}>
          {error}
        </p>
      )}
      <div style={{ marginTop: "var(--space-4)", display: "flex", gap: "var(--space-2)", alignItems: "center" }}>
        <button type="submit" disabled={submitting} className="btn btn-primary">
          {submitting ? "Adding..." : "Add Server"}
        </button>
        {onSwitchToWizard && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onSwitchToWizard}>
            Or install a relay via SSH
          </button>
        )}
        {onCancel && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} style={{ marginLeft: "auto" }}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** A finite number, or null for everything a relay may send instead. */
function reading(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * CPU, RAM and disk of one server card; a value that is still being read shows a
 * placeholder, one that is not there a dash, never 0.
 */
function HealthMetrics({ system, pending }: { system: SystemMetrics | null | undefined; pending: boolean }) {
  const usedMb = reading(system?.memory?.usedMb);
  // A total of 0 is the relay's answer for memory it could not read.
  const totalMb = reading(system?.memory?.totalMb) || null;
  const disk = parseInt(system?.disk?.percent ?? "", 10);

  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-4)", marginTop: "var(--space-3)", paddingTop: "var(--space-3)", borderTop: "1px solid var(--border)" }}>
      <MetricBar label="CPU" pending={pending} value={reading(system?.cpu?.usage)} max={100} unit="%" />
      <MetricBar label="RAM" pending={pending} value={totalMb === null ? null : usedMb} max={totalMb ?? 0} unit="MB" />
      <MetricBar label="Disk" pending={pending} value={reading(disk)} max={100} unit="%" />
    </div>
  );
}

function MetricBar({ label, value, max, unit, pending }: { label: string; value: number | null; max: number; unit: string; pending: boolean }) {
  const pct = value !== null && max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const color = pct > 90 ? "var(--danger)" : pct > 75 ? "var(--warning)" : "var(--primary)";

  return (
    <div data-testid={`metric-${label.toLowerCase()}`} style={{ flex: "1 1 120px", minWidth: 120 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: "var(--space-2)", fontSize: "var(--text-xs)", color: "var(--muted)", marginBottom: 4 }}>
        <span>{label}</span>
        <span style={{ whiteSpace: "nowrap" }}>
          {pending ? (
            <>
              <span aria-hidden="true" className="skeleton" style={{ display: "inline-block", width: 32, height: 10 }} />
              <span className="sr-only">loading</span>
            </>
          ) : value === null ? (
            <>
              <span aria-hidden="true">–</span>
              <span className="sr-only">no value</span>
            </>
          ) : unit === "MB" ? `${value}/${max} ${unit}` : `${Math.round(pct)}${unit}`}
        </span>
      </div>
      <div style={{ height: 4, background: "var(--border)", borderRadius: 2, overflow: "hidden" }}>
        <div data-testid="metric-fill" style={{ height: "100%", width: `${pct}%`, background: color, borderRadius: 2, transition: "width 0.3s ease" }} />
      </div>
    </div>
  );
}
