import { API_BASE as BASE } from "./base-url";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...init?.headers },
    credentials: "include",
    ...init,
  });

  if (res.status === 401) {
    if (typeof window !== "undefined") {
      window.location.href = "/login";
    }
    throw new Error("Authentication required");
  }

  if (!res.ok) {
    // Backends answer with `{ message }` (human text, sometimes next to an
    // `error` code) or only `{ error }` (sync's 500). `message` wins when both
    // are strings, so an error code never hides the readable text.
    const err = (await res.json().catch(() => null)) as { message?: unknown; error?: unknown } | null;
    const text =
      typeof err?.message === "string" && err.message
        ? err.message
        : typeof err?.error === "string" && err.error
          ? err.error
          : "Request failed";
    throw Object.defineProperty(new Error(text), "status", { value: res.status });
  }

  return res.json() as Promise<T>;
}

// ── Types ───────────────────────────────────────────────────────────────────

export interface Server {
  id: string;
  name: string;
  host: string;
  status: string;
  lastSeenAt: string | null;
  createdAt: string;
  /** Last-known install mode (greenfield / existing-traefik / port-only / null). */
  relayMode?: string | null;
  relayUrl?: string | null;
  /** Absolute install dir on the VPS (default /opt/agent-relay). Null on legacy rows. */
  relayDir?: string | null;
  /** Compose filename override. Null = default docker-compose.yml. Non-null for prod-override installs. */
  relayComposeFile?: string | null;
  /** Whether alerts are on for this server. */
  alertsEnabled?: boolean;
  /** Whether the alert for a server that stops answering is on; needs `alertsEnabled` too. */
  alertUnreachable?: boolean;
  /** `metrics` is a device (see lib/devices.ts); null or absent counts as a full server. */
  relayRole?: "full" | "metrics" | null;
  /** The Node platform name the relay reports, e.g. `darwin`. */
  platform?: string | null;
  /** Indicates we have a pinned host-key fingerprint stored — re-install will pin against it. */
  hasHostKeyPinned?: boolean;
}

/** Deployed commit vs remote branch head, as reported by the relay (via the backend). */
export interface AppUpstream {
  branch: string | null;
  deployedCommit: string | null;
  remoteHead: string | null;
  checkedAt: string | null;
  state: "current" | "behind" | "unknown";
  reason?: string;
}

export interface App {
  id: string;
  serverId: string;
  name: string;
  status: string;
  health: string | null;
  tag: string | null;
  liveUrl: string | null;
  lastDeployAt: string | null;
  repoUrl?: string | null;
  /** How the newest deploy ended (list endpoint only); null when there is no verdict. */
  lastDeployOutcome?: import("./status").DeployOutcome | null;
}

export interface Deploy {
  id: string;
  serverId: string;
  appId: string;
  commitBefore: string | null;
  commitAfter: string | null;
  status: string;
  duration: number | null;
  log: string | null;
  triggeredBy: string | null;
  createdAt: string;
  /** How a finished deploy ended (single-deploy status endpoint); null when there is no verdict. */
  outcome?: import("./status").DeployOutcome | null;
  /** The relay ran the deploy or rollback but could not save its own history entry; absent or null without a warning. */
  historyWarning?: string | null;
}

// ── API Functions ───────────────────────────────────────────────────────────

export async function getHealth(): Promise<{ status: string }> {
  return request("/api/health");
}

// ── Servers ────────────────────────────────────────────────────────────────

export interface ServerWithCount extends Server {
  _count: { apps: number };
}

export async function getServers(): Promise<{ servers: ServerWithCount[] }> {
  return request("/api/servers");
}

export async function getServer(id: string): Promise<{ server: Server & { apps: App[] } }> {
  return request(`/api/servers/${id}`);
}

export type RelayMode = "auto" | "greenfield" | "existing-traefik" | "port-only";

/**
 * SSE event emitted by POST /api/servers/install-relay. Shape mirrors
 * `event: <name>` + `data: <json>` frames from the backend route.
 */
export type InstallRelayEvent =
  | { event: "progress"; data: { stream: "stdout" | "stderr"; line: string } }
  | {
      event: "done";
      data: {
        serverId: string;
        name: string;
        host: string;
        relayUrl: string;
        relayMode?: RelayMode;
      };
    }
  | { event: "error"; data: { kind: string; message: string } };

export interface InstallRelayRequest {
  name: string;
  host: string;
  sshUser?: string;
  sshPort?: number;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshPassphrase?: string;
  relayDomain?: string;
  traefikEmail?: string;
  appsDir?: string;
  /** install.sh v0.2.0 env surface. */
  relayMode?: RelayMode;
  traefikNetwork?: string;
  traefikCertResolver?: string;
  relayBind?: string;
  /** SHA-256 host-key fingerprint captured during the pre-install probe. */
  expectedHostKeySha256?: string;
}

// Mirror of the backend probe-vps shape. Shape is stable because the
// wizard treats it as read-only and only drills into `suggestedMode` /
// `suggestedTraefikNetwork` for the pre-fill.
export type Port80Owner =
  | { kind: "free" }
  | { kind: "traefik"; name: string; image: string }
  | { kind: "docker"; name: string; image: string }
  | { kind: "proc"; process: string }
  | { kind: "unknown" };

export interface VpsProbeResult {
  port80: Port80Owner;
  port443: Port80Owner;
  containers: Array<{ name: string; image: string; ports: string; networks: string[] }>;
  networks: string[];
  suggestedMode: "greenfield" | "existing-traefik" | "port-only";
  suggestedTraefikNetwork?: string;
}

export interface ProbeVpsRequest {
  host: string;
  sshUser?: string;
  sshPort?: number;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshPassphrase?: string;
}

export interface ProbeVpsResponse {
  probe: VpsProbeResult;
  /** SHA-256 fingerprint of the host key presented during the probe. */
  hostKeySha256?: string;
}

export async function probeVps(req: ProbeVpsRequest): Promise<ProbeVpsResponse> {
  const res = await fetch(`${BASE}/api/servers/probe-vps`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({ message: `HTTP ${res.status}` }))) as {
      error?: string;
      message?: string;
    };
    const err = new Error(body.message ?? `probe failed (HTTP ${res.status})`) as Error & {
      kind?: string;
    };
    err.kind = body.error ?? "probe_failed";
    throw err;
  }
  return (await res.json()) as ProbeVpsResponse;
}

/**
 * Stream install-relay events. Uses a POST + fetch ReadableStream
 * because EventSource only supports GET. The returned async iterator
 * yields parsed events in order until the server closes the stream or
 * an `error`/`done` terminal frame arrives.
 *
 * If the initial POST fails the HTTP-request layer (non-200), this
 * yields a single synthetic `{ event: "error", data }` frame so the
 * caller can render it identically to server-emitted error frames.
 */
// Generic SSE-frame reader used by both first-install and re-install.
// Exposed as an internal helper because both routes emit the same
// `progress`/`done`/`error` envelope; only the URL differs.
async function* sseStream<T extends { event: string; data: unknown }>(
  url: string,
  body: unknown,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  const res = await fetch(`${BASE}${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    credentials: "include",
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const errBody = (await res
      .json()
      .catch(() => ({ message: `HTTP ${res.status}` }))) as {
      error?: string;
      message?: string;
    };
    yield {
      event: "error",
      data: {
        kind: errBody.error ?? "http_error",
        message: errBody.message ?? `request failed with status ${res.status}`,
      },
    } as T;
    return;
  }
  if (!res.body) {
    yield { event: "error", data: { kind: "no_body", message: "server returned empty stream" } } as T;
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let frameEnd: number;
    while ((frameEnd = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, frameEnd);
      buf = buf.slice(frameEnd + 2);
      let eventName = "message";
      let dataStr = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (dataStr.length === 0) continue;
      let data: unknown;
      try {
        data = JSON.parse(dataStr);
      } catch {
        yield {
          event: "error",
          data: { kind: "parse_error", message: `malformed data frame: ${dataStr.slice(0, 120)}` },
        } as T;
        continue;
      }
      yield { event: eventName, data } as T;
    }
  }
}

export async function* installRelayStream(
  req: InstallRelayRequest,
  signal?: AbortSignal,
): AsyncGenerator<InstallRelayEvent> {
  yield* sseStream<InstallRelayEvent>("/api/servers/install-relay", req, signal);
}

export interface ReinstallRelayRequest {
  sshUser?: string;
  sshPort?: number;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshPassphrase?: string;
  /** install.sh v0.2.0 env surface — defaults derived from the stored relayMode if omitted. */
  relayMode?: RelayMode;
  traefikNetwork?: string;
  traefikCertResolver?: string;
  relayBind?: string;
  relayDomain?: string;
  traefikEmail?: string;
  appsDir?: string;
  /** Override / backfill the relay's install dir on the VPS (default /opt/agent-relay). */
  relayDir?: string;
  /** Override / backfill the compose filename (default docker-compose.yml). */
  relayComposeFile?: string;
  /** Force a fresh AUTH_TOKEN on the VPS instead of preserving the current one. */
  rotateToken?: boolean;
}

export type ReinstallRelayEvent =
  | { event: "progress"; data: { stream: "stdout" | "stderr"; line: string } }
  | {
      event: "done";
      data: {
        serverId: string;
        name: string;
        host: string;
        relayUrl: string;
        tokenRotated: boolean;
        /** True when the VPS-side .env was wiped out-of-band and install.sh emitted a different token than DB. */
        tokenDiverged?: boolean;
        relayMode?: RelayMode;
      };
    }
  | { event: "error"; data: { kind: string; message: string } };

export async function* reinstallRelayStream(
  serverId: string,
  req: ReinstallRelayRequest,
  signal?: AbortSignal,
): AsyncGenerator<ReinstallRelayEvent> {
  yield* sseStream<ReinstallRelayEvent>(
    `/api/servers/${encodeURIComponent(serverId)}/install-relay`,
    req,
    signal,
  );
}

export interface UpdateRelayImageRequest {
  sshUser?: string;
  sshPort?: number;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshPassphrase?: string;
  /** Override / backfill the relay's install dir on the VPS (default /opt/agent-relay). */
  relayDir?: string;
  /** Override / backfill the compose filename (default docker-compose.yml). Useful for prod overrides. */
  relayComposeFile?: string;
}

export type UpdateRelayImageEvent =
  | { event: "progress"; data: { stream: "stdout" | "stderr"; line: string } }
  | {
      event: "done";
      data: {
        serverId: string;
        name: string;
        host: string;
        /** Whether the post-update health probe on /health returned 200. */
        healthOk: boolean;
      };
    }
  | { event: "error"; data: { kind: string; message: string } };

export async function* updateRelayImageStream(
  serverId: string,
  req: UpdateRelayImageRequest,
  signal?: AbortSignal,
): AsyncGenerator<UpdateRelayImageEvent> {
  yield* sseStream<UpdateRelayImageEvent>(
    `/api/servers/${encodeURIComponent(serverId)}/update-relay-image`,
    req,
    signal,
  );
}

export async function createServer(data: { name: string; host: string; relayUrl?: string; relayToken?: string }): Promise<{ server: Server }> {
  return request("/api/servers", { method: "POST", body: JSON.stringify(data) });
}

export async function deleteServer(id: string): Promise<void> {
  return request(`/api/servers/${id}`, { method: "DELETE" });
}

export async function setServerAlerts(id: string, alertsEnabled: boolean): Promise<{ server: Server }> {
  return request(`/api/servers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ alertsEnabled }) });
}

export async function setServerUnreachableAlert(id: string, alertUnreachable: boolean): Promise<{ server: Server }> {
  return request(`/api/servers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ alertUnreachable }) });
}

/** Turns a device back into a server the panel deploys to; only a panel login may. */
export async function treatAsServer(id: string): Promise<{ server: Server }> {
  return request(`/api/servers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ relayRole: "full" }) });
}

export type MetricRange = "24h" | "7d" | "30d";

/** One time bucket of the stored history; a value without a reading is null, never 0. */
export interface MetricBucket {
  start: string;
  cpuPercent: number | null;
  memoryPercent: number | null;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  diskPercent: number | null;
}

export async function getServerMetrics(
  id: string,
  range: MetricRange,
): Promise<{ range: MetricRange; bucketSeconds: number; buckets: MetricBucket[] }> {
  return request(`/api/servers/${encodeURIComponent(id)}/metrics?range=${range}`);
}

/** The stored relay role and the one the relay reported, when a test finds them different. */
export interface RoleMismatch {
  stored: "full" | "metrics" | null;
  reported: "full" | "metrics";
}

export async function testServer(id: string): Promise<{ status: string; message?: string; roleMismatch?: RoleMismatch }> {
  return request(`/api/servers/${id}/test`, { method: "POST" });
}

/** The relay's answer, passed through unchecked: any value can be missing or null. */
export interface SystemMetrics {
  cpu?: { usage?: number | null } | null;
  memory?: { usedMb?: number | null; totalMb?: number | null } | null;
  disk?: { used?: string | null; total?: string | null; percent?: string | null } | null;
  uptime?: number | null;
}

export async function getServerSystem(id: string): Promise<SystemMetrics> {
  return request(`/api/servers/${id}/system`);
}

export interface ServerRelayStatus {
  relayRevision: string | null;
  latestRevision: string | null;
  relayOutdated: boolean | null;
  state: "current" | "outdated" | "unknown";
}

export interface RelaySelfUpdateResponse {
  /** "online" (updated), or "pending" (HTTP 202: the relay has not finished or could not verify). */
  status: string;
  /** Present when the relay's own record decided the outcome. */
  source?: "relay_record";
  /** Pending only: why, and the relay's own state / error text. */
  message?: string;
  relayStatus?: "in_progress" | "unverified";
  relayError?: string | null;
  previousRevision: string | null;
  relayRevision: string | null;
  latestRevision: string | null;
  relayOutdated: boolean | null;
}

export async function getServerRelayStatus(id: string): Promise<ServerRelayStatus> {
  return request(`/api/servers/${encodeURIComponent(id)}/relay-status`);
}

export async function selfUpdateServerRelay(
  id: string,
  options?: { tag?: string },
): Promise<RelaySelfUpdateResponse> {
  return request(`/api/servers/${encodeURIComponent(id)}/relay-self-update`, {
    method: "POST",
    body: JSON.stringify(options ?? {}),
  });
}

// ── Apps ───────────────────────────────────────────────────────────────────

export interface AppWithCount extends App {
  _count: { deploys: number };
}

export async function getApps(serverId: string): Promise<{ apps: AppWithCount[] }> {
  return request(`/api/servers/${serverId}/apps`);
}

/** Staleness per app name; served separately so the app list never waits on the relay. */
export async function getAppsUpstream(serverId: string): Promise<{ upstream: Record<string, AppUpstream> }> {
  return request(`/api/servers/${serverId}/apps/upstream`);
}

export async function deployApp(serverId: string, name: string, options?: { branch?: string; force?: boolean }): Promise<{ deploy: { id: string; status: string } }> {
  return request(`/api/servers/${serverId}/apps/${name}/deploy`, { method: "POST", body: JSON.stringify(options ?? {}) });
}

// Default matches single-deploy semantics: preflight is NOT bypassed
// unless the caller explicitly opts in. The earlier `force = true`
// default meant one click silently skipped preflight for every app in
// the batch — exactly the scenario where preflight matters most.
// Callers that really want to bypass preflight for a bulk must pass true.
export async function bulkDeploy(
  serverId: string,
  apps: string[],
  force = false,
): Promise<{
  deploys: Array<{ app: string; deployId: string; status: string; error?: string }>;
}> {
  return request(`/api/servers/${serverId}/apps/bulk-deploy`, {
    method: "POST",
    body: JSON.stringify({ apps, force }),
  });
}

export async function getDeployStatus(serverId: string, appName: string, deployId: string): Promise<{ deploy: Deploy }> {
  return request(`/api/servers/${serverId}/apps/${appName}/deploys/${deployId}`);
}

export interface RollbackResponse {
  deploy: {
    id: string;
    success?: boolean;
    blocked?: boolean;
    commitBefore?: string | null;
    commitAfter?: string | null;
    preflight?: { passed: boolean; checks: Array<{ name: string; passed: boolean; message: string }> };
    historyWarning?: string;
  };
}

export async function rollbackApp(serverId: string, name: string, toCommit?: string): Promise<RollbackResponse> {
  return request(`/api/servers/${serverId}/apps/${name}/rollback`, { method: "POST", body: JSON.stringify({ to_commit: toCommit }) });
}

export async function getAppLogs(serverId: string, name: string, lines = 50): Promise<{ logs: string }> {
  return request(`/api/servers/${serverId}/apps/${name}/logs?lines=${lines}`);
}

export async function tagApp(serverId: string, name: string, tag: string | null): Promise<{ app: App }> {
  return request(`/api/servers/${serverId}/apps/${name}/tag`, { method: "PATCH", body: JSON.stringify({ tag }) });
}

export async function setAppLiveUrl(
  serverId: string,
  name: string,
  liveUrl: string | null,
): Promise<{ app: App }> {
  return request(`/api/servers/${serverId}/apps/${name}/live-url`, {
    method: "PATCH",
    body: JSON.stringify({ liveUrl }),
  });
}

export async function hideApp(serverId: string, name: string): Promise<void> {
  return request(`/api/servers/${serverId}/apps/${name}`, { method: "DELETE" });
}

// ── App env vars ──────────────────────────────────────────────────────────

export interface EnvEntry {
  key: string;
  /** null when the backend does not show the value (`managed` or `masked`). */
  value: string | null;
  sensitive: boolean;
  /** The app has a stored secret for this key. */
  managed?: true;
  /** The caller is shown no value at all (API keys). */
  masked?: true;
}

export interface EnvVarChange {
  id: string;
  appId: string;
  key: string;
  changeType: "create" | "update" | "delete";
  actor: string | null;
  createdAt: string;
}

export async function getAppEnv(
  serverId: string,
  name: string,
): Promise<{ entries: EnvEntry[] }> {
  return request(`/api/servers/${serverId}/apps/${name}/env`);
}

export async function setAppEnv(
  serverId: string,
  name: string,
  /** `value: null` keeps the value the relay has now. */
  entries: { key: string; value: string | null }[],
): Promise<{ entries: EnvEntry[]; changes: number; needsRedeploy: boolean }> {
  return request(`/api/servers/${serverId}/apps/${name}/env`, {
    method: "PUT",
    body: JSON.stringify({ entries }),
  });
}

export async function getAppEnvHistory(
  serverId: string,
  name: string,
): Promise<{ changes: EnvVarChange[] }> {
  return request(`/api/servers/${serverId}/apps/${name}/env/history`);
}

// ── App secrets ───────────────────────────────────────────────────────────
//
// Unlike the plain env-vars proxy above (source of truth = the VPS
// filesystem), these are owned by the panel's own DB and re-applied into
// the deploy dir's .env by the deploy flow on every deploy, so they survive
// `git clean -fdx` / re-clone on the VPS. Write-only: a value is never
// returned once set — only the key name and whether it's set.

export interface MaskedSecret {
  key: string;
  set: true;
  updatedAt: string;
}

export async function getAppSecrets(
  serverId: string,
  name: string,
): Promise<{ secrets: MaskedSecret[]; requiredEnvKeys: string[] }> {
  return request(`/api/servers/${serverId}/apps/${name}/secrets`);
}

export async function setAppSecret(
  serverId: string,
  name: string,
  key: string,
  value: string,
): Promise<{ key: string; set: true }> {
  return request(`/api/servers/${serverId}/apps/${name}/secrets/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });
}

export async function deleteAppSecret(
  serverId: string,
  name: string,
  key: string,
): Promise<{ deleted: boolean }> {
  return request(`/api/servers/${serverId}/apps/${name}/secrets/${encodeURIComponent(key)}`, {
    method: "DELETE",
  });
}

export async function setRequiredEnvKeys(
  serverId: string,
  name: string,
  keys: string[],
): Promise<{ requiredEnvKeys: string[] }> {
  return request(`/api/servers/${serverId}/apps/${name}/required-env-keys`, {
    method: "PUT",
    body: JSON.stringify({ keys }),
  });
}

// ── Scheduled Deploys ─────────────────────────────────────────────────────

export interface ScheduledDeployInfo {
  id: string;
  serverId: string;
  appName: string;
  scheduledFor: string;
  force: boolean;
  status: string;
  deployId: string | null;
  createdAt: string;
  server: { name: string };
}

export async function getScheduledDeploys(status = "pending"): Promise<{ scheduled: ScheduledDeployInfo[] }> {
  return request(`/api/scheduled?status=${status}`);
}

export async function scheduleDeploy(server: string, app: string, scheduledFor: string, force = false): Promise<{ scheduled: ScheduledDeployInfo }> {
  return request("/api/scheduled", { method: "POST", body: JSON.stringify({ server, app, scheduledFor, force }) });
}

export async function cancelScheduledDeploy(id: string): Promise<{ cancelled: boolean }> {
  return request(`/api/scheduled/${id}`, { method: "DELETE" });
}

// ── API Keys ──────────────────────────────────────────────────────────────

export interface ApiKeyInfo {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt: string | null;
  createdAt: string;
  /** GitHub login of the key's user; null when the key belongs to no user. */
  owner: string | null;
}

export async function getApiKeys(): Promise<{ keys: ApiKeyInfo[] }> {
  return request("/api/api-keys");
}

export async function createApiKey(name: string): Promise<{ key: { id: string; name: string; secret: string; prefix: string; createdAt: string }; warning: string }> {
  return request("/api/api-keys", { method: "POST", body: JSON.stringify({ name }) });
}

export async function revokeApiKey(id: string): Promise<{ deleted: boolean }> {
  return request(`/api/api-keys/${id}`, { method: "DELETE" });
}

export async function syncServer(serverId: string): Promise<{ synced: boolean; apps: number; created: number; updated: number }> {
  return request(`/api/servers/${serverId}/sync`, { method: "POST" });
}

export async function getAppPreflight(serverId: string, name: string): Promise<{ passed: boolean; checks: Array<{ name: string; passed: boolean; message: string }> }> {
  return request(`/api/servers/${serverId}/apps/${name}/preflight`);
}

// ── Deploys ────────────────────────────────────────────────────────────────

/** A row of `GET /api/deploys`: no raw log, only the derived `blocked` flag (true for a deploy blocked at preflight, not a relay 409 conflict). */
export interface DeployWithRelations extends Omit<Deploy, "log"> {
  blocked: boolean;
  /** The stored row kind: `deploy`, `rollback` or `refused`. */
  kind?: string;
  /** Backend verdict for a finished deploy (see lib/status.ts); null when it has none, absent from an older backend. */
  outcome?: import("./status").DeployOutcome | null;
  app: { name: string };
  server: { name: string; host: string };
}

export interface DeployDetail extends Deploy {
  app: { name: string; repoUrl: string | null; branch: string };
  server: { name: string; host: string };
  /** Parsed `Deploy.log`; usually a steps array, but older rows hold other shapes: render via normalizeDeploySteps. */
  steps: unknown;
  outcome?: import("./status").DeployOutcome | null;
  compareUrl: string | null;
}

export async function getDeployDetail(id: string): Promise<{ deploy: DeployDetail }> {
  return request(`/api/deploys/${id}`);
}

// ── Audit ─────────────────────────────────────────────────────────────────

export interface AuditEntry {
  id: string;
  action: string;
  target: string | null;
  detail: string | null;
  actor: string | null;
  createdAt: string;
}

export async function getAuditLog(params?: { action?: string; limit?: number; offset?: number }): Promise<{ entries: AuditEntry[]; total: number }> {
  const query = new URLSearchParams();
  if (params?.action) query.set("action", params.action);
  if (params?.limit) query.set("limit", String(params.limit));
  if (params?.offset) query.set("offset", String(params.offset));
  return request(`/api/audit?${query}`);
}

// ── Deploys ────────────────────────────────────────────────────────────────

export async function getDeploys(params?: { serverId?: string; appId?: string; status?: string; limit?: number; offset?: number; excludeBusy?: boolean }): Promise<{ deploys: DeployWithRelations[]; total: number }> {
  const query = new URLSearchParams();
  if (params?.serverId) query.set("serverId", params.serverId);
  if (params?.appId) query.set("appId", params.appId);
  if (params?.status) query.set("status", params.status);
  if (params?.limit) query.set("limit", String(params.limit));
  if (params?.offset != null) query.set("offset", String(params.offset));
  if (params?.excludeBusy) query.set("excludeBusy", "true");
  return request(`/api/deploys?${query}`);
}

/**
 * `request` throws a non-2xx answer as an Error carrying the HTTP status
 * (non-enumerable, so it still compares equal to a bare `Error(text)`);
 * this reads it back, e.g. to tell a 403 from other failures.
 */
export function errorStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}
