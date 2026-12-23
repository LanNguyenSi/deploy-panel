"use client";

// Fleet-wide "what's going to deploy soon" overview. Complements the
// per-app ScheduleDialog, which answers "what's queued for this app?" —
// this page answers "what's queued across everything, and do I want any
// of it?". Backed by the existing `GET /api/scheduled` endpoint, which
// is already fleet-wide.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  cancelScheduledDeploy,
  getScheduledDeploys,
  type ScheduledDeployInfo,
} from "@/lib/api";
import { useConfirm } from "@/components/ConfirmDialog";
import { useScheduleDialog } from "@/components/ScheduleDialog";
import { useToast } from "@/components/Toast";
import { EmptyStateIcon } from "@/components/EmptyStateIcon";

// Named `TimeWindow` (not `Window`) to avoid shadowing the DOM lib's
// global `Window` type. Matching local state below is `timeWindow` for
// the same reason — a stray `window.location` in a future edit must not
// bind to a filter-enum string.
type TimeWindow = "1h" | "24h" | "7d" | "all";

const WINDOW_OPTIONS: Array<{ value: TimeWindow; label: string; ms: number | null }> = [
  { value: "1h", label: "Next 1h", ms: 60 * 60 * 1000 },
  { value: "24h", label: "Next 24h", ms: 24 * 60 * 60 * 1000 },
  { value: "7d", label: "Next 7d", ms: 7 * 24 * 60 * 60 * 1000 },
  { value: "all", label: "All", ms: null },
];

const REFRESH_INTERVAL_MS = 30_000;

export default function ScheduledPage() {
  const [items, setItems] = useState<ScheduledDeployInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [timeWindow, setTimeWindow] = useState<TimeWindow>("24h");
  const [forceOnly, setForceOnly] = useState(false);
  const [selectedServers, setSelectedServers] = useState<Set<string>>(new Set());
  // Ids the user just cancelled locally. The 30s poll can briefly
  // re-fetch a cancelled row if the backend hasn't propagated the
  // delete yet; we filter those ids out for a short grace period so
  // cancelled rows don't resurrect in front of the operator.
  const [recentlyCancelled, setRecentlyCancelled] = useState<Set<string>>(new Set());

  const confirmHook = useConfirm();
  const scheduleDialog = useScheduleDialog();
  const { toast } = useToast();

  const load = useCallback(async () => {
    try {
      const { scheduled } = await getScheduledDeploys("pending");
      setItems((prev) => {
        // Drop anything the user just cancelled locally — see
        // recentlyCancelled above. Uses the latest ref via functional
        // setState so the setInterval closure stays stable.
        void prev;
        return scheduled;
      });
      setError(null);
    } catch (err) {
      setError((err as Error).message || "Failed to load scheduled deploys");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [load]);

  // Unique server list for the filter, derived from the current data.
  // Using the data itself (instead of a separate /api/servers fetch)
  // keeps the filter honest: a server with zero pending items simply
  // doesn't appear, which matches what the table can actually show.
  const servers = useMemo(() => {
    const map = new Map<string, string>();
    for (const it of items) map.set(it.serverId, it.server.name);
    return Array.from(map, ([id, name]) => ({ id, name })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [items]);

  const filtered = useMemo(() => {
    const windowMs = WINDOW_OPTIONS.find((w) => w.value === timeWindow)?.ms ?? null;
    const cutoff = windowMs == null ? Infinity : Date.now() + windowMs;
    return items
      .filter((it) => !recentlyCancelled.has(it.id))
      .filter((it) => new Date(it.scheduledFor).getTime() <= cutoff)
      .filter((it) => !forceOnly || it.force)
      .filter((it) => selectedServers.size === 0 || selectedServers.has(it.serverId))
      .sort(
        (a, b) =>
          new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime(),
      );
  }, [items, timeWindow, forceOnly, selectedServers, recentlyCancelled]);

  function toggleServer(id: string) {
    setSelectedServers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleCancel(item: ScheduledDeployInfo) {
    const ok = await confirmHook.confirm({
      title: "Cancel scheduled deploy",
      message: `Cancel the scheduled deploy of ${item.appName} on ${item.server.name} at ${new Date(item.scheduledFor).toLocaleString()}?`,
      confirmLabel: "Cancel deploy",
      danger: true,
    });
    if (!ok) return;
    try {
      await cancelScheduledDeploy(item.id);
      // Optimistic local removal + 60s suppression so the next poll
      // can't resurrect a row the backend is still propagating.
      setItems((prev) => prev.filter((i) => i.id !== item.id));
      setRecentlyCancelled((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });
      setTimeout(() => {
        setRecentlyCancelled((prev) => {
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }, 60_000);
      toast("Scheduled deploy cancelled", "success");
    } catch (err) {
      toast((err as Error).message || "Cancel failed", "error");
    }
  }

  async function handleReschedule(item: ScheduledDeployInfo) {
    // Reuse the shared ScheduleDialog — operator picks a new time and
    // optionally cancels the old row themselves from the dialog's
    // "Pending schedules for this app" list. We deliberately do NOT
    // auto-cancel the old row: silently deleting the original would
    // look like a bug if the reschedule submission fails.
    await scheduleDialog(item.serverId, item.appName);
    // Dialog closes → refresh so any new/cancelled rows from inside
    // the dialog show up immediately.
    load();
  }

  return (
    <main className="page-shell">
      <div className="page-header">
        <div>
          <h1 className="page-title">Scheduled</h1>
          <p className="page-subtitle">
            {filtered.length} pending deploy{filtered.length === 1 ? "" : "s"}
            {items.length !== filtered.length && ` (of ${items.length})`}
          </p>
        </div>
        <div className="filter-group" role="group" aria-label="Time window">
          {WINDOW_OPTIONS.map((w) => (
            <button
              key={w.value}
              onClick={() => setTimeWindow(w.value)}
              className={`btn btn-sm ${timeWindow === w.value ? "btn-primary" : "btn-secondary"}`}
              aria-pressed={timeWindow === w.value}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      {servers.length > 0 && (
        <div
          className="card"
          style={{
            padding: "var(--space-3)",
            marginBottom: "var(--space-4)",
            display: "flex",
            gap: "var(--space-3)",
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          <div
            style={{
              fontSize: "var(--text-xs)",
              fontWeight: 600,
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              color: "var(--muted)",
            }}
          >
            Servers
          </div>
          {servers.map((s) => {
            const active = selectedServers.has(s.id);
            return (
              <button
                key={s.id}
                onClick={() => toggleServer(s.id)}
                className={`btn btn-sm ${active ? "btn-primary" : "btn-secondary"}`}
                aria-pressed={active}
              >
                {s.name}
              </button>
            );
          })}
          {selectedServers.size > 0 && (
            <button
              onClick={() => setSelectedServers(new Set())}
              className="btn btn-sm btn-secondary"
            >
              Clear
            </button>
          )}
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "var(--space-2)",
              fontSize: "var(--text-sm)",
              marginLeft: "auto",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={forceOnly}
              onChange={(e) => setForceOnly(e.target.checked)}
              style={{ accentColor: "var(--primary)", width: 24, height: 24, margin: 0, flexShrink: 0 }}
            />
            Force only
          </label>
        </div>
      )}

      {error && (
        <div
          className="card"
          style={{
            padding: "var(--space-3)",
            marginBottom: "var(--space-3)",
            borderColor: "var(--danger)",
            color: "var(--danger)",
          }}
        >
          {error}
        </div>
      )}

      {loading ? (
        <div style={{ display: "grid", gap: "var(--space-2)" }}>
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="skeleton" style={{ height: 48 }} />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="card empty-state">
          <EmptyStateIcon name="calendar" />
          <div className="empty-state-title">No deploys scheduled</div>
          <div className="empty-state-text">
            Schedule one from a server page or from an app card.
          </div>
        </div>
      ) : (
        <div className="card" style={{ overflowX: "auto" }}>
          <table className="table table-compact-mobile">
            <thead>
              <tr>
                <th>When</th>
                <th>Server</th>
                <th>App</th>
                <th className="col-hide-mobile">Force</th>
                <th className="col-hide-mobile">Created</th>
                <th style={{ textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => (
                <tr key={item.id}>
                  <td className="col-wrap-mobile">
                    <div style={{ fontFamily: "var(--font-mono-stack, monospace)" }}>
                      <div data-testid="when-date" style={{ whiteSpace: "nowrap" }}>
                        {new Date(item.scheduledFor).toLocaleDateString()}
                      </div>
                      <div data-testid="when-time" style={{ whiteSpace: "nowrap" }}>
                        {new Date(item.scheduledFor).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                      </div>
                    </div>
                    <div style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>
                      {relativeLabel(item.scheduledFor)}
                    </div>
                  </td>
                  <td className="col-wrap-mobile" style={{ fontWeight: 500 }}>{item.server.name}</td>
                  <td className="col-wrap-mobile" style={{ fontFamily: "var(--font-mono-stack, monospace)" }}>
                    {item.appName}
                  </td>
                  <td className="col-hide-mobile">
                    {item.force ? (
                      <span className="badge badge-warning">force</span>
                    ) : (
                      <span style={{ color: "var(--muted)" }}>—</span>
                    )}
                  </td>
                  <td className="col-hide-mobile" style={{ color: "var(--muted)", fontSize: "var(--text-xs)" }}>
                    {timeAgo(item.createdAt)}
                  </td>
                  <td className="col-actions-mobile" style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <button
                      onClick={() => handleReschedule(item)}
                      className="btn btn-sm btn-secondary"
                    >
                      Reschedule
                    </button>
                    <button
                      onClick={() => handleCancel(item)}
                      className="btn btn-sm btn-secondary"
                    >
                      Unschedule
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}

function relativeLabel(iso: string, now = Date.now()): string {
  const diff = new Date(iso).getTime() - now;
  if (diff < 0) return "past";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "imminent";
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `in ${days}d`;
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
