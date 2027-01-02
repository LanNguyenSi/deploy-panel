"use client";

import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { getServer, getApps, getAppsUpstream, getServerRelayStatus, selfUpdateServerRelay, deployApp, getDeployStatus, rollbackApp, getAppLogs, getAppPreflight, syncServer, tagApp, hideApp, setAppLiveUrl, bulkDeploy, setServerUnreachableAlert, type AppUpstream, type AppWithCount, type RelayMode, type ServerRelayStatus } from "@/lib/api";
import { classifyDeployOutcome, deployStatusBadge, serverStatusBadge } from "@/lib/status";
import { describeRollbackResult } from "@/lib/rollback";
import { useToast } from "@/components/Toast";
import { useConfirm } from "@/components/ConfirmDialog";
import { usePrompt } from "@/components/PromptDialog";
import { useScheduleDialog } from "@/components/ScheduleDialog";
import { requestPermission, notifyDeployResult } from "@/lib/notifications";
import { isPinned, togglePin } from "@/lib/pinned";
import EnvVarsPanel from "@/components/EnvVarsPanel";
import AppSecretsPanel from "@/components/AppSecretsPanel";
import { DeployOutcomeNote, DeployStepList, HistoryWarningNote, isBlockedSteps, normalizeDeploySteps, type DeployStep } from "@/components/DeploySteps";
import { BULK_POLL_MS, UNKNOWN_BADGE, UNKNOWN_HINT, bulkSummary, describeFailures, failuresFromLog, initialBulkEntries, isBlockedEntry, isRolledBackEntry, isSettled, isUnknownEntry, pollingStopped, type BulkResult } from "@/lib/bulk-deploy";
import { ServerReinstallDialog } from "@/components/ServerReinstallDialog";
import { ServerUpdateImageDialog } from "@/components/ServerUpdateImageDialog";
import { DeviceRelayUpdateNote } from "@/components/DeviceRelayUpdateNote";
import { AlertsSwitch, ServerMetricHistory } from "@/components/ServerMetricHistory";
import { contactText, deviceStatus, isDevice, isUnreachable, lastReadingAt, readLive, systemName, type Live } from "@/lib/devices";
import { countOutdated, describeUpstream, failedUpstream, formatCheckedAt, githubCompareUrl, shortSha } from "@/lib/upstream";
import { EmptyStateIcon } from "@/components/EmptyStateIcon";

type DeployLogState = { status: string; steps: DeployStep[]; historyWarning?: string | null };
type Panel = { type: "logs" | "deploy" | "preflight" | "env" | "secrets"; app: string };

// Single-app deploy polling: 2 s while polls succeed; after a failed poll the
// delay doubles (2 s, 4 s, 8 s, ...) capped at 15 s, and resets to 2 s after
// the next successful poll: a self-deploy takes the panel's own backend down,
// so poll errors are transient, not the deploy's outcome. The bound is the
// backstop: past it the status is simply unknown until a reload.
const DEPLOY_POLL_MS = 2000;
const DEPLOY_POLL_MAX_MS = 15000;
const DEPLOY_POLL_DEADLINE_MS = 15 * 60 * 1000;
// How often a device page asks for a live reading and the last contact; the backend samples once a minute.
const CONTACT_REFRESH_MS = 60_000;

export default function ServerDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [serverName, setServerName] = useState("");
  const [serverHost, setServerHost] = useState("");
  const [serverRelayMode, setServerRelayMode] = useState<RelayMode | null>(null);
  const [serverHasHostKey, setServerHasHostKey] = useState(false);
  const [serverRelayDir, setServerRelayDir] = useState<string | null>(null);
  const [serverRelayComposeFile, setServerRelayComposeFile] = useState<string | null>(null);
  // null until the server has loaded, so the switch never shows a guessed value.
  const [storedAlerts, setStoredAlerts] = useState<boolean | null>(null);
  // A new object whenever a save of the switch starts or ends, so a load can
  // tell whether its alert value may predate a save.
  const alertSave = useRef({ saving: false });
  const [storedUnreachableAlert, setStoredUnreachableAlert] = useState<boolean | null>(null);
  // null until the role is known: nothing only a server can do shows before.
  const [device, setDevice] = useState<boolean | null>(null);
  const [platform, setPlatform] = useState<string | null>(null);
  const [contact, setContact] = useState<{ status: string; lastSeenAt: string | null } | null>(null);
  // The newest stored reading of a device: null until asked, `reading` undefined when it could not be read.
  const [lookup, setLookup] = useState<{ reading: string | null | undefined } | null>(null);
  const [live, setLive] = useState<Live>(null);
  const [reinstallOpen, setReinstallOpen] = useState(false);
  const [updateImageOpen, setUpdateImageOpen] = useState(false);
  const [relayStatus, setRelayStatus] = useState<ServerRelayStatus | null>(null);
  const [selfUpdatingRelay, setSelfUpdatingRelay] = useState(false);
  const [apps, setApps] = useState<AppWithCount[]>([]);
  // Upstream staleness arrives after the list: null = not arrived yet, "failed" = request failed.
  const [upstream, setUpstream] = useState<Record<string, AppUpstream> | "failed" | null>(null);
  const upstreamSeq = useRef(0);
  // Per-app deploy poll chains (a self-rescheduling setTimeout each): the
  // pending timer of every running deploy and one unmount flag, so no poll is
  // scheduled and no state is updated after the page unmounts.
  const deployPollTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const deployPollCancelled = useRef(false);
  // The pending reloads that follow bulk deploys, three per deploy.
  const reloadTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  // Upstream requests still in flight (a stale one may outlive a newer one), so an app the current map does not cover yet shows "Checking".
  const [upstreamInFlight, setUpstreamInFlight] = useState(0);
  const [loading, setLoading] = useState(true);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [logs, setLogs] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  // Deploys are tracked per app so two apps can deploy at the same time.
  const [deploying, setDeploying] = useState<Set<string>>(new Set());
  const [deployLogs, setDeployLogs] = useState<Record<string, DeployLogState>>({});
  const [preflight, setPreflight] = useState<{ passed: boolean; checks: Array<{ name: string; passed: boolean; message: string }> } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkDeploying, setBulkDeploying] = useState(false);
  const [bulkResult, setBulkResult] = useState<BulkResult | null>(null);
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const { prompt: promptDialog } = usePrompt();
  const scheduleDialog = useScheduleDialog();

  function toggleSelect(name: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  }

  function toggleSelectAll() {
    if (selected.size === apps.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(apps.map((a) => a.name)));
    }
  }

  async function handleBulkDeploy() {
    if (selected.size === 0) return;
    const names = Array.from(selected);
    const ok = await confirm({
      title: "Bulk Deploy",
      message: `Deploy ${names.length} app${names.length > 1 ? "s" : ""}?\n\n${names.join(", ")}`,
      confirmLabel: `Deploy ${names.length}`,
    });
    if (!ok) return;

    setBulkDeploying(true);
    try {
      const result = await bulkDeploy(id, names);
      toast(`${result.deploys.length} deploys started`, "success");
      setBulkResult({ entries: initialBulkEntries(result.deploys), polls: 0 });
      setSelected(new Set());
      // Start polling for completion
      reloadLater(5000);
      reloadLater(15000);
      reloadLater(30000);
    } catch (err: any) {
      toast(`Bulk deploy failed: ${err.message}`, "error");
    } finally {
      setBulkDeploying(false);
    }
  }

  // A page that is already gone, left while the bulk deploy request was still
  // running, starts no reload: the unmount cleanup has run and cannot clear it.
  function reloadLater(ms: number) {
    if (deployPollCancelled.current) return;
    reloadTimers.current.push(setTimeout(() => load(), ms));
  }

  // Bulk deploys answer 202 before the relay has judged them, so a deploy that
  // the relay blocks at preflight only shows up in its stored log. Poll each
  // pending deploy (first poll at once, then every BULK_POLL_MS) and keep the
  // outcome, with the failed checks, in the result panel.
  useEffect(() => {
    if (!bulkResult || pollingStopped(bulkResult) || bulkResult.entries.every(isSettled)) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const entries = await Promise.all(
        bulkResult.entries.map(async (entry) => {
          if (isSettled(entry)) return entry;
          try {
            const { deploy: d } = await getDeployStatus(id, entry.app, entry.deployId);
            if (d.status === "running") return entry;
            return { ...entry, status: d.status, outcome: d.outcome ?? null, failures: d.status === "success" ? [] : failuresFromLog(d.log) };
          } catch {
            return entry;
          }
        }),
      );
      if (!cancelled) setBulkResult({ entries, polls: bulkResult.polls + 1 });
    }, bulkResult.polls === 0 ? 0 : BULK_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [bulkResult, id]);

  async function loadUpstream() {
    const seq = ++upstreamSeq.current;
    setUpstreamInFlight((n) => n + 1);
    try {
      const data = await getAppsUpstream(id);
      if (seq === upstreamSeq.current) setUpstream(data.upstream);
    } catch {
      if (seq === upstreamSeq.current) setUpstream("failed");
    } finally {
      setUpstreamInFlight((n) => n - 1);
    }
  }

  async function loadRelayStatus() {
    try {
      const status = await getServerRelayStatus(id);
      setRelayStatus(status);
    } catch {
      setRelayStatus(null);
    }
  }

  async function handleRelaySelfUpdate() {
    setSelfUpdatingRelay(true);
    try {
      const res = await selfUpdateServerRelay(id);
      if (res.status === "pending") {
        // Not a failure: the relay's own record says it is still running or
        // could not verify the new revision.
        toast(`Relay self-update pending: ${res.message ?? "check the relay status again shortly"}`, "info");
        await load();
        return;
      }
      const prevShort = res.previousRevision ? res.previousRevision.slice(0, 7) : "previous";
      const nextShort = res.relayRevision ? res.relayRevision.slice(0, 7) : "latest";
      toast(`Relay updated (${prevShort} → ${nextShort})`, "success");
      await load();
    } catch (err: any) {
      toast(`Relay self-update failed: ${err.message}`, "error");
    } finally {
      setSelfUpdatingRelay(false);
    }
  }

  async function load(): Promise<boolean> {
    // One check for every reload: an action whose request ends after the
    // page was left starts no reload at all. The flag starts as "not left"
    // and the arm effect below re-arms it on every mount, so the first
    // load under StrictMode still runs. Returns whether the load ran and did
    // not find a device, so the first-load effect starts the sync only then.
    if (deployPollCancelled.current) return false;
    const alertSaveAtStart = alertSave.current;
    // A load that fails before the server answered says nothing about the role.
    let syncable = true;
    try {
      // The server answers first: a device has no apps to ask for.
      const serverData = await getServer(id);
      const metricsOnly = isDevice(serverData.server);
      syncable = !metricsOnly;
      const appsData = metricsOnly || deployPollCancelled.current ? null : await getApps(id);
      setDevice(metricsOnly);
      setPlatform(serverData.server.platform ?? null);
      setContact({ status: serverData.server.status, lastSeenAt: serverData.server.lastSeenAt });
      setServerName(serverData.server.name);
      setServerHost(serverData.server.host);
      // A load that started before or during a save may answer with the old value.
      if (!alertSaveAtStart.saving && alertSaveAtStart === alertSave.current) {
        setStoredAlerts(serverData.server.alertsEnabled ?? null);
      }
      // A device page has no action that reloads, so no reload races this switch's save.
      setStoredUnreachableAlert(serverData.server.alertUnreachable ?? null);
      setServerRelayMode((serverData.server.relayMode as RelayMode | null | undefined) ?? null);
      setServerHasHostKey(Boolean(serverData.server.hasHostKeyPinned));
      setServerRelayDir(serverData.server.relayDir ?? null);
      setServerRelayComposeFile(serverData.server.relayComposeFile ?? null);
      if (appsData) setApps(appsData.apps);
      // A page left while this load was running sends no follow-up request.
      if (!deployPollCancelled.current) {
        if (!metricsOnly) void loadUpstream();
        void loadRelayStatus();
      }
    } catch (err) {
      console.error("Failed to load:", err);
    } finally {
      setLoading(false);
    }
    return syncable;
  }

  async function autoSync() {
    setSyncing(true);
    try {
      await syncServer(id);
      // A page left while the sync was running sends no follow-up request.
      if (deployPollCancelled.current) return;
      const appsData = await getApps(id);
      if (deployPollCancelled.current) return;
      setApps(appsData.apps);
      void loadUpstream();
    } catch {
      // Silent fail — sync is best-effort
    } finally {
      setSyncing(false);
    }
  }

  useEffect(() => {
    void load().then((syncable) => {
      // Only a load that actually ran starts the sync, and only while the
      // page is still open: under StrictMode the second load returns at
      // once, and its promise must not start the sync before the first
      // load has finished.
      if (syncable && !deployPollCancelled.current) void autoSync();
    });
  }, [id]);

  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function look() {
      // Side by side, not one after the other: a sleeping relay answers only at its timeout.
      await Promise.all([
        readLive(id).then(({ live }) => {
          if (!cancelled) setLive(live);
        }),
        lastReadingAt(id)
          .catch(() => undefined)
          .then((found) => {
            // A failed refresh keeps what an earlier look found.
            if (!cancelled) setLookup((last) => (found === undefined && last ? last : { reading: found }));
          }),
      ]);
      if (!cancelled) timer = setTimeout(look, CONTACT_REFRESH_MS);
    }
    void look();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [device, id]);

  // Unmount: cancel every deploy poll chain and pending reload. The flag also
  // stops a poll already in flight from touching state after the page is gone.
  function cancelDeployPoll() {
    deployPollCancelled.current = true;
    deployPollTimers.current.forEach((t) => clearTimeout(t));
    deployPollTimers.current.clear();
    reloadTimers.current.forEach((t) => clearTimeout(t));
  }

  function markDeploying(name: string, on: boolean) {
    setDeploying((prev) => {
      if (prev.has(name) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  function setDeployLogFor(name: string, log: DeployLogState | null) {
    setDeployLogs((prev) => {
      const next = { ...prev };
      if (log) next[name] = log;
      else delete next[name];
      return next;
    });
  }

  // Arm the flag in the effect, not in handleDeploy: a page unmounted while
  // the deploy POST is still pending must stay cancelled; the remount re-arms
  // it (React StrictMode's double mount included).
  useEffect(() => {
    deployPollCancelled.current = false;
    return cancelDeployPoll;
  }, []);

  async function handleDeploy(name: string) {
    requestPermission(); // Ask once, browser remembers the answer
    const ok = await confirm({ title: "Deploy", message: `Deploy "${name}"?`, confirmLabel: "Deploy" });
    if (!ok) return;

    if (deploying.has(name)) return;
    markDeploying(name, true);
    setPanel({ type: "deploy", app: name });
    setLogs(null);
    setPreflight(null);
    setDeployLogFor(name, { status: "running", steps: [] });
    setApps((prev) => prev.map((a) => a.name === name ? { ...a, status: "deploying" } : a));

    try {
      const { deploy } = await deployApp(id, name, { force: true });

      // A self-deploy restarts the panel's own backend, so every poll inside
      // the restart window fails: a poll error is transient, never the deploy's
      // outcome. Chain one setTimeout per poll (no interval to leak), doubling
      // the delay after each failed poll (2 s, 4 s, 8 s, ... capped at 15 s),
      // back to 2 s after a successful one, until the row leaves "running" or
      // the 15-minute bound passes; past the bound the status is unknown.
      const deadline = Date.now() + DEPLOY_POLL_DEADLINE_MS;
      let failedPolls = 0;
      const nextPollDelay = () =>
        failedPolls === 0
          ? DEPLOY_POLL_MS
          : Math.min(DEPLOY_POLL_MS * 2 ** (failedPolls - 1), DEPLOY_POLL_MAX_MS);

      const poll = async () => {
        if (deployPollCancelled.current) return;
        let terminal: { status: string; steps: DeployStep[] } | null = null;
        try {
          const { deploy: d } = await getDeployStatus(id, name, deploy.id);
          if (deployPollCancelled.current) return;
          let steps: DeployStep[] = [];
          if (d.log) {
            try {
              steps = normalizeDeploySteps(JSON.parse(d.log));
            } catch {}
          }
          setDeployLogFor(name, { status: d.status, steps, historyWarning: d.historyWarning });
          if (d.status !== "running") terminal = { status: d.status, steps };
          failedPolls = 0;
        } catch {
          failedPolls += 1;
        }
        if (deployPollCancelled.current) return;

        if (terminal) {
          markDeploying(name, false);
          notifyDeployResult(name, terminal.status, classifyDeployOutcome(terminal.status, terminal.steps));
          await load();
          return;
        }
        if (Date.now() >= deadline) {
          markDeploying(name, false);
          setDeployLogFor(name, null);
          // The optimistic app status goes too: the load() below can still
          // fail (panel still down), and the badge must not stay deploying.
          setApps((prev) => prev.map((a) => (a.name === name ? { ...a, status: "unknown" } : a)));
          toast("Deploy status unknown: the panel stopped answering before the deploy finished. Reload the page to see the latest status.", "error");
          await load();
          return;
        }
        deployPollTimers.current.set(name, setTimeout(poll, nextPollDelay()));
      };
      deployPollTimers.current.set(name, setTimeout(poll, nextPollDelay()));
    } catch (err: any) {
      markDeploying(name, false);
      setDeployLogFor(name, null);
      toast(`Deploy failed: ${err.message ?? "unknown error"}`, "error");
      setApps((prev) => prev.map((a) => a.name === name ? { ...a, status: "unhealthy" } : a));
    }
  }

  // The panel shows one app at a time, so starting a second app's deploy moves
  // it away from the first while that deploy keeps polling. This only points
  // the panel back at a running deploy's own app; it never starts a deploy.
  function viewDeploy(name: string) {
    setPanel({ type: "deploy", app: name });
    // Close deleted the shown app's log: until this deploy's next poll writes
    // its real status again, show the same "running" state handleDeploy starts
    // with. Decide inside the updater so a log a poll wrote just before the
    // click is never overwritten.
    setDeployLogs((prev) => (prev[name] ? prev : { ...prev, [name]: { status: "running", steps: [] } }));
  }

  async function handleRollback(name: string) {
    const ok = await confirm({ title: "Rollback", message: `Rollback "${name}" to previous version?`, confirmLabel: "Rollback", danger: true });
    if (!ok) return;
    try {
      // agent-relay answers a blocked or failed rollback with HTTP 200 (same
      // convention as a blocked deploy), so a non-throwing response here is
      // NOT the same as success — inspect the body before toasting.
      const { deploy } = await rollbackApp(id, name);
      const outcome = describeRollbackResult(deploy);
      toast(outcome.message, outcome.ok ? "success" : "error");
      if (deploy.blocked && deploy.preflight) {
        // The toast only names the failing check(s) (see rollback.ts) —
        // reuse the same preflight panel the Preflight button opens to show
        // the full per-check messages instead of fetching them again.
        setPanel({ type: "preflight", app: name });
        setLogs(null);
        setPreflight(deploy.preflight);
      }
      await load();
    } catch (err: any) {
      toast(`Rollback failed: ${err.message}`, "error");
    }
  }

  async function handleSchedule(name: string) {
    // All the UX — datetime picker, presets, timezone display, pending
    // list, force flag — lives inside ScheduleDialog. The call site is
    // just a one-liner await.
    await scheduleDialog(id, name);
  }

  async function handleEditLiveUrl(app: AppWithCount) {
    const next = await promptDialog({
      title: `Live URL for "${app.name}"`,
      label: "Public URL (empty to clear)",
      initialValue: app.liveUrl ?? "",
      placeholder: "https://example.com",
      confirmLabel: "Save",
      validate: (v) => {
        const trimmed = v.trim();
        if (!trimmed) return null; // empty is allowed — clears the field
        try {
          const u = new URL(trimmed);
          if (u.protocol !== "http:" && u.protocol !== "https:") {
            return "Must start with http:// or https://";
          }
          return null;
        } catch {
          return "Not a valid URL";
        }
      },
    });
    if (next === null) return; // user cancelled
    const trimmed = next.trim();
    try {
      await setAppLiveUrl(id, app.name, trimmed || null);
      toast(trimmed ? "Live URL updated" : "Live URL cleared", "success");
      await load();
    } catch (err: any) {
      toast(`Live URL update failed: ${err.message}`, "error");
    }
  }

  async function handleLogs(name: string) {
    setPanel({ type: "logs", app: name });
    setLogs(null);
    setPreflight(null);
    try {
      const result = await getAppLogs(id, name, 100);
      setLogs(result.logs);
    } catch (err: any) {
      setLogs(`Error: ${err.message}`);
    }
  }

  async function handlePreflight(name: string) {
    setPanel({ type: "preflight", app: name });
    setPreflight(null);
    setLogs(null);
    try {
      const result = await getAppPreflight(id, name);
      setPreflight(result);
    } catch (err: any) {
      setPreflight({ passed: false, checks: [{ name: "error", passed: false, message: err.message }] });
    }
  }

  function closePanel() {
    setPanel(null);
    setLogs(null);
    // The shown app's log goes; every running deploy keeps its poll chain,
    // which writes that app's log again on its next poll.
    if (panel?.type === "deploy") setDeployLogFor(panel.app, null);
    setPreflight(null);
  }

  // The deploy panel shows the log of the app it was opened for.
  const deployLog = panel?.type === "deploy" ? deployLogs[panel.app] : undefined;
  const upstreamPending = upstream === null || upstreamInFlight > 0;
  const upstreamOf = (name: string): AppUpstream | undefined =>
    upstream === "failed" ? failedUpstream() : upstream?.[name];
  const outdatedCount = countOutdated(apps.map((a) => ({ upstream: upstreamOf(a.name) })));
  // Used for a device only; a server's page shows no status.
  const status = contact && deviceStatus(contact.status, live);
  const unreachable = status !== null && isUnreachable(status);
  const statusBadge = status === null ? null : serverStatusBadge(status);

  return (
    <main className="page-shell">
      <div style={{ marginBottom: "var(--space-4)" }}>
        <Link href="/servers" style={{ color: "var(--muted)", fontSize: "var(--text-sm)" }}>
          ← Back to Servers
        </Link>
      </div>

      <div className="page-header">
        <div>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)" }}>
            {device && status !== null && <span className={`status-dot status-dot-${unreachable ? "unknown" : status}`} />}
            <h1 className="page-title">{serverName || "Server"}</h1>
            {device && statusBadge && (
              <span className={`badge ${unreachable ? "badge-neutral" : statusBadge.className}`} title={statusBadge.title}>
                {statusBadge.label}
              </span>
            )}
            {relayStatus?.relayOutdated === true && (
              <span
                data-testid="relay-outdated-badge"
                className="badge badge-warning"
                title={`Running relay commit ${relayStatus.relayRevision ?? "unknown"} is behind published latest ${relayStatus.latestRevision ?? "unknown"}`}
              >
                <span aria-hidden="true">▲</span> Relay outdated ({relayStatus.relayRevision?.slice(0, 7) ?? "unknown"} → {relayStatus.latestRevision?.slice(0, 7) ?? "unknown"})
              </span>
            )}
            {relayStatus?.relayOutdated === false && relayStatus.relayRevision && (
              <span
                data-testid="relay-current-badge"
                className="badge badge-neutral"
                title={`Relay image revision ${relayStatus.relayRevision} matches latest published image`}
              >
                Relay {relayStatus.relayRevision.slice(0, 7)}
              </span>
            )}
          </div>
          {device ? (
            <p className="page-subtitle">
              {systemName(platform)} · Metrics · {serverHost}
              {contact && status !== null && lookup && ` · ${contactText(status, contact, lookup.reading)}`}
            </p>
          ) : (
            <p className="page-subtitle">{apps.length} app{apps.length !== 1 ? "s" : ""} registered
              {outdatedCount > 0 && (
                <>
                  {" · "}
                  <strong data-testid="outdated-count" style={{ color: "var(--warning-fg)" }}>
                    <span aria-hidden="true">▲</span> {outdatedCount} outdated
                  </strong>
                </>
              )}
            </p>
          )}
        </div>
        {device === false && (
          <div style={{ display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => void handleRelaySelfUpdate()}
              disabled={selfUpdatingRelay}
              className={relayStatus?.relayOutdated === true ? "btn btn-primary" : "btn btn-secondary"}
              title="Pull latest agent-relay image and recreate the relay container via the relay's self-update endpoint (no SSH required)."
            >
              {selfUpdatingRelay ? "Updating relay..." : "Update relay"}
            </button>
            <button
              onClick={() => setUpdateImageOpen(true)}
              className="btn btn-ghost"
              title="Fallback: pull latest agent-relay image + restart container via SSH (~30s). Does not re-run install.sh."
            >
              Update via SSH (fallback)
            </button>
            <button
              onClick={() => setReinstallOpen(true)}
              className="btn btn-ghost"
              title="Re-run install.sh on this server (mode switches, recovery). Takes 2–5 minutes."
            >
              Re-install Relay
            </button>
            <button
              onClick={async () => {
                setSyncing(true);
                try { await syncServer(id); await load(); toast("Synced successfully", "success"); }
                catch (err: any) { toast(`Sync failed: ${err.message}`, "error"); }
                finally { setSyncing(false); }
              }}
              disabled={syncing}
              className="btn btn-secondary"
            >
              {syncing ? "Syncing..." : "Sync from Relay"}
            </button>
          </div>
        )}
      </div>

      {device && relayStatus?.relayOutdated === true && (
        <p data-testid="relay-update-note" style={{ marginBottom: "var(--space-4)", fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
          <DeviceRelayUpdateNote />
        </p>
      )}

      {updateImageOpen && (
        <ServerUpdateImageDialog
          serverId={id}
          serverName={serverName}
          serverHost={serverHost}
          defaultRelayDir={serverRelayDir}
          defaultRelayComposeFile={serverRelayComposeFile}
          onClose={() => setUpdateImageOpen(false)}
          onUpdated={() => {
            void load();
            toast("Relay image updated", "success");
          }}
        />
      )}

      {reinstallOpen && (
        <ServerReinstallDialog
          serverId={id}
          serverName={serverName}
          serverHost={serverHost}
          defaultMode={serverRelayMode}
          hasHostKeyPinned={serverHasHostKey}
          defaultRelayDir={serverRelayDir}
          onClose={() => setReinstallOpen(false)}
          onReinstalled={() => {
            void load();
            toast("Relay re-installed", "success");
          }}
        />
      )}

      <ServerMetricHistory serverId={id}>
        {storedAlerts !== null && <AlertsSwitch serverId={id} stored={storedAlerts} onStored={setStoredAlerts} onSaving={(saving) => { alertSave.current = { saving }; }} label={device ? "Alerts for this device" : undefined} />}
        {device && storedUnreachableAlert !== null && (
          <AlertsSwitch
            serverId={id}
            stored={storedUnreachableAlert}
            onStored={setStoredUnreachableAlert}
            onSaving={() => {}}
            label="Unreachable alert"
            subject="Unreachable alerts"
            hint="Does not fire while the alerts for this device are off."
            save={setServerUnreachableAlert}
          />
        )}
      </ServerMetricHistory>

      {/* Bulk deploy toolbar */}
      {!loading && apps.length > 1 && (
        <div style={{
          display: "flex", alignItems: "center", gap: "var(--space-3)",
          marginBottom: "var(--space-3)", padding: "var(--space-2) var(--space-3)",
          background: selected.size > 0 ? "var(--primary-muted)" : "transparent",
          borderRadius: "var(--radius)", transition: "background var(--transition)",
        }}>
          <label style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", cursor: "pointer", fontSize: "var(--text-sm)", color: "var(--text-secondary)" }}>
            <input
              type="checkbox"
              checked={selected.size === apps.length && apps.length > 0}
              onChange={toggleSelectAll}
              style={{ accentColor: "var(--primary)", width: 24, height: 24, margin: 0, flexShrink: 0 }}
            />
            {selected.size > 0 ? `${selected.size} selected` : "Select all"}
          </label>
          {selected.size > 0 && (
            <>
              <button onClick={handleBulkDeploy} disabled={bulkDeploying} className="btn btn-primary btn-sm">
                {bulkDeploying ? "Deploying..." : `Deploy ${selected.size} app${selected.size > 1 ? "s" : ""}`}
              </button>
              <button onClick={() => setSelected(new Set())} className="btn btn-secondary btn-sm">Clear</button>
            </>
          )}
        </div>
      )}

      {/* Bulk deploy outcome: which apps were blocked or failed, and why */}
      {bulkResult && (
        <section
          className="card"
          aria-label="Bulk deploy result"
          style={{ marginBottom: "var(--space-3)", padding: "var(--space-3) var(--space-4)", display: "grid", gap: "var(--space-2)" }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-3)" }}>
            <h2 style={{ fontSize: "var(--text-md)", fontWeight: 600, margin: 0 }}>Bulk deploy result</h2>
            <button onClick={() => setBulkResult(null)} className="btn btn-secondary btn-sm">Dismiss</button>
          </div>
          {/* Live region: only this short line is announced when the polling progresses */}
          <p role="status" style={{ margin: 0, color: "var(--muted)", fontSize: "var(--text-sm)" }}>
            {bulkSummary(bulkResult)}
          </p>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: "var(--space-2)" }}>
            {bulkResult.entries.map((entry) => {
              const unknown = isUnknownEntry(entry, bulkResult);
              const badge = unknown ? UNKNOWN_BADGE : deployStatusBadge(entry.status, isBlockedEntry(entry), isRolledBackEntry(entry) ? entry.outcome : null);
              return (
                <li key={entry.app} style={{ fontSize: "var(--text-sm)" }}>
                  <span style={{ fontWeight: 500 }}>{entry.app}</span>{" "}
                  <span className={`badge ${badge.className}`}>{badge.label}</span>
                  {unknown && (
                    <div style={{ color: "var(--text-secondary)", marginTop: "var(--space-1)", overflowWrap: "anywhere" }}>
                      {UNKNOWN_HINT}
                    </div>
                  )}
                  {entry.status !== "running" && entry.status !== "success" && (
                    <div style={{ color: "var(--text-secondary)", marginTop: "var(--space-1)", overflowWrap: "anywhere" }}>
                      {entry.failures.length > 0 ? describeFailures(entry.failures) : "no failure details recorded"}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {loading ? (
        <div style={{ display: "grid", gap: "var(--space-3)" }}>
          {[1, 2, 3].map((i) => (
            <div key={i} className="card skeleton" style={{ height: 100 }} />
          ))}
        </div>
      ) : device ? null : apps.length === 0 ? (
        <div className="card empty-state">
          <EmptyStateIcon name="package" />
          <div className="empty-state-title">No apps found</div>
          <div className="empty-state-text">Deploy an app via agent-relay to see it here.</div>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: "var(--space-3)" }}>
          {apps.map((app) => (
            <div key={app.id} className="card" style={{ padding: "var(--space-4) var(--space-5)" }}>
              {/* App header */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)", marginBottom: "var(--space-3)" }}>
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-3)" }}>
                  {apps.length > 1 && (
                    <input
                      type="checkbox"
                      checked={selected.has(app.name)}
                      onChange={() => toggleSelect(app.name)}
                      aria-label={`Select ${app.name}`}
                      style={{ accentColor: "var(--primary)", width: 24, height: 24, margin: 0, flexShrink: 0 }}
                    />
                  )}
                  <span className={`status-dot status-dot-${app.status}`} />
                  <span style={{ fontWeight: 600, fontSize: "var(--text-md)" }}>{app.name}</span>
                  <button
                    onClick={() => { togglePin(id, serverName, app.name); setApps([...apps]); }}
                    title={isPinned(id, app.name) ? "Unpin from dashboard" : "Pin to dashboard"}
                    aria-label={isPinned(id, app.name) ? "Unpin from dashboard" : "Pin to dashboard"}
                    aria-pressed={isPinned(id, app.name)}
                    className="glyph-btn"
                    style={{ color: isPinned(id, app.name) ? "var(--warning)" : "var(--muted)" }}
                  >
                    {isPinned(id, app.name) ? "★" : "☆"}
                  </button>
                  <TagBadge tag={app.tag} />
                  {app.liveUrl && (
                    <a
                      href={app.liveUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-secondary btn-sm"
                      style={{ textDecoration: "none" }}
                      title={`Open ${app.liveUrl}`}
                    >
                      Open ↗
                    </a>
                  )}
                  <button
                    onClick={() => handleEditLiveUrl(app)}
                    title={app.liveUrl ? "Edit live URL" : "Set live URL"}
                    aria-label={app.liveUrl ? "Edit live URL" : "Set live URL"}
                    className="glyph-btn"
                  >
                    {app.liveUrl ? "✎" : "+ URL"}
                  </button>
                  <span style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>
                    {app._count.deploys} deploy{app._count.deploys !== 1 ? "s" : ""}
                  </span>
                </div>
                <span style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)" }}>
                  <span className={`badge badge-${app.status === "healthy" ? "success" : app.status === "unhealthy" ? "danger" : app.status === "deploying" ? "info" : "neutral"}`}>
                    {app.status}
                  </span>
                  {app.status === "healthy" && app.lastDeployOutcome === "rolled_back_healthy" && (
                    <span
                      className="badge badge-warning"
                      title="The last deploy failed and was rolled back; the app is healthy on its previous version"
                    >
                      running previous version
                    </span>
                  )}
                </span>
              </div>

              <UpstreamLine app={app} upstream={upstreamOf(app.name)} pending={upstreamPending} />

              {/* Action buttons — primary separated from secondary */}
              <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap" }}>
                <button onClick={() => handleDeploy(app.name)} disabled={deploying.has(app.name)} className="btn btn-primary btn-sm">
                  {deploying.has(app.name) ? "Deploying..." : "Deploy"}
                </button>
                {deploying.has(app.name) && (
                  <button onClick={() => viewDeploy(app.name)} className="btn btn-secondary btn-sm">View progress</button>
                )}

                <div className="action-group-secondary">
                  <button onClick={() => handleRollback(app.name)} className="btn btn-secondary btn-sm">Rollback</button>
                  <button onClick={() => handleLogs(app.name)} className="btn btn-secondary btn-sm">Logs</button>
                  <button onClick={() => handlePreflight(app.name)} className="btn btn-secondary btn-sm">Preflight</button>
                  <button onClick={() => handleSchedule(app.name)} className="btn btn-secondary btn-sm">Schedule</button>
                  <button
                    onClick={() => setPanel(panel?.app === app.name && panel.type === "env" ? null : { type: "env", app: app.name })}
                    className="btn btn-secondary btn-sm"
                  >
                    Env
                  </button>
                  <button
                    onClick={() => setPanel(panel?.app === app.name && panel.type === "secrets" ? null : { type: "secrets", app: app.name })}
                    className="btn btn-secondary btn-sm"
                  >
                    Secrets
                  </button>
                </div>

                <div className="action-group-secondary">
                  <select
                    value={app.tag ?? ""}
                    onChange={async (e) => {
                      const val = e.target.value || null;
                      await tagApp(id, app.name, val);
                      await load();
                    }}
                    className="select-native"
                    aria-label={`Deployment tag for ${app.name}`}
                  >
                    <option value="">No tag</option>
                    <option value="production">Production</option>
                    <option value="development">Development</option>
                    <option value="ignored">Ignored</option>
                  </select>
                  <button
                    onClick={async () => {
                      const ok = await confirm({ title: "Hide App", message: `Hide "${app.name}" from this server?`, confirmLabel: "Hide", danger: true });
                      if (!ok) return;
                      await hideApp(id, app.name);
                      toast(`"${app.name}" hidden`, "info");
                      await load();
                    }}
                    className="btn btn-danger btn-sm"
                  >
                    Hide
                  </button>
                </div>
              </div>

              {/* Expandable panels */}
              {panel?.app === app.name && (
                <div className="animate-slide-up" style={{ marginTop: "var(--space-4)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "var(--space-2)" }}>
                    <span style={{ fontSize: "var(--text-sm)", fontWeight: 600, color: "var(--text-secondary)" }}>
                      {panel.type === "logs" && "Application Logs"}
                      {panel.type === "deploy" && "Deploy Progress"}
                      {panel.type === "preflight" && "Preflight Checks"}
                      {panel.type === "env" && "Environment Variables"}
                      {panel.type === "secrets" && "Secrets"}
                    </span>
                    <button onClick={closePanel} className="btn btn-secondary btn-sm">Close</button>
                  </div>

                  {/* Env vars */}
                  {panel.type === "env" && (
                    <EnvVarsPanel
                      serverId={id}
                      appName={app.name}
                      onError={(msg) => toast(msg, "error")}
                    />
                  )}

                  {/* Secrets */}
                  {panel.type === "secrets" && (
                    <AppSecretsPanel
                      serverId={id}
                      appName={app.name}
                      onError={(msg) => toast(msg, "error")}
                    />
                  )}

                  {/* Logs */}
                  {panel.type === "logs" && (
                    <pre className="log-panel">
                      {logs === null ? "Loading logs..." : logs}
                    </pre>
                  )}

                  {/* Deploy log */}
                  {panel.type === "deploy" && deployLog && (
                    <div className="log-panel" style={{ fontFamily: "inherit", whiteSpace: "normal" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", marginBottom: "var(--space-3)" }}>
                        <span style={{ fontWeight: 600 }}>Status:</span>
                        {(() => {
                          const blocked = isBlockedSteps(deployLog.steps);
                          const outcome = classifyDeployOutcome(deployLog.status, deployLog.steps);
                          const badge = deployStatusBadge(deployLog.status, blocked, outcome);
                          return (
                            <span className={`badge ${badge.className}`}>
                              {(blocked && deployLog.status === "failed") || outcome === "rolled_back_healthy"
                                ? badge.label
                                : deployLog.status}
                            </span>
                          );
                        })()}
                      </div>
                      <DeployOutcomeNote
                        outcome={classifyDeployOutcome(deployLog.status, deployLog.steps)}
                        steps={deployLog.steps}
                        style={{ marginBottom: "var(--space-3)" }}
                      />
                      <HistoryWarningNote warning={deployLog.historyWarning} style={{ marginBottom: "var(--space-3)" }} />
                      {deployLog.steps.length === 0 && deployLog.status === "running" && (
                        <div style={{ color: "var(--muted)", fontSize: "var(--text-sm)" }}>Waiting for steps...</div>
                      )}
                      <DeployStepList steps={deployLog.steps} />
                    </div>
                  )}

                  {/* Preflight */}
                  {panel.type === "preflight" && preflight && (
                    <div className="log-panel" style={{ fontFamily: "inherit", whiteSpace: "normal" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", marginBottom: "var(--space-3)" }}>
                        <span className={`badge badge-${preflight.passed ? "success" : "danger"}`}>
                          {preflight.passed ? "✓ All checks passed" : "✗ Checks failed"}
                        </span>
                      </div>
                      <div style={{ display: "grid", gap: "var(--space-2)" }}>
                        {preflight.checks.map((check, i) => (
                          <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: "var(--space-2)", fontSize: "var(--text-sm)" }}>
                            <span style={{ color: check.passed ? "var(--success)" : "var(--danger)", flexShrink: 0, marginTop: 2 }}>
                              {check.passed ? "✓" : "✗"}
                            </span>
                            <div style={{ overflowWrap: "anywhere" }}>
                              <span style={{ fontWeight: 500, color: "var(--text)" }}>{check.name}</span>
                              <span style={{ color: "var(--muted)", marginLeft: "var(--space-2)" }}>{check.message}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </main>
  );
}

function TagBadge({ tag }: { tag: string | null }) {
  if (!tag) return null;
  return <span className={`tag tag-${tag}`}>{tag}</span>;
}

function UpstreamLine({ app, upstream: up, pending }: { app: AppWithCount; upstream: AppUpstream | undefined; pending: boolean }) {
  const view = describeUpstream(up, pending);
  const compare = view.state === "outdated" ? githubCompareUrl(app.repoUrl, up) : null;
  const checked = formatCheckedAt(up?.checkedAt);
  return (
    <div
      data-testid={`upstream-${app.name}`}
      style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)", marginBottom: "var(--space-3)", fontSize: "var(--text-xs)", color: "var(--muted)" }}
    >
      <span className={`badge ${view.badgeClass}`}>
        <span aria-hidden="true">{view.icon}</span> {view.label}
      </span>
      {view.state === "checking" ? null : view.state === "unknown" ? (
        <span>{view.reason}</span>
      ) : (
        <>
          <span>
            deployed <code>{shortSha(up?.deployedCommit)}</code>
            {up?.branch ? ` on ${up.branch}` : ""}
          </span>
          <span>
            remote <code>{shortSha(up?.remoteHead)}</code>
          </span>
        </>
      )}
      {checked && <span>checked {checked}</span>}
      {compare && (
        <a href={compare} target="_blank" rel="noopener noreferrer">
          Compare on GitHub ↗
        </a>
      )}
    </div>
  );
}
