import type { Config } from "./config.js";

// App.id is `String @id @default(uuid())` (backend/prisma/schema.prisma):
// a standard RFC 4122 uuid, case-insensitively.
// Lowercase only: App.id comes from Prisma's uuid() default, which emits
// lowercase hex, and the id/name lookups in listDeploys compare with strict
// equality. A case-mismatched value must fall into the not-found branch
// rather than being forwarded as an app_id the backend will never match.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isAppId(value: string): boolean {
  return UUID_RE.test(value);
}

export interface DeployInfo {
  id: string; status: string; server: string; app: string;
  commitBefore?: string; commitAfter?: string; duration?: number;
  steps: unknown[]; triggeredBy?: string; createdAt: string;
  /** Verdict computed by the backend (classifyDeployOutcome); absent from older backends. */
  outcome?: DeployOutcome | null;
  /** The relay ran the deploy or rollback but could not save its own history entry; absent without a warning. */
  historyWarning?: string;
}

/** See backend/src/lib/deploy-log.ts: `rolled_back_healthy` is a failed deploy whose automatic rollback passed its health check. */
export type DeployOutcome = "success" | "rolled_back_healthy" | "outage";

/**
 * The panel could not be reached, a reverse proxy answered 502/503/504
 * because the panel behind it is gone, or something in front of the panel
 * answered a 404 that is not the panel's own JSON error. The panel replaces
 * its own containers when it deploys itself, so this is what a self-deploy
 * looks like from here; the tools turn it into a message that names the deploy.
 */
export class PanelConnectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PanelConnectionError";
  }
}

/** Statuses a proxy in front of the panel answers while the panel itself is down or restarting. */
const PROXY_DOWN_STATUSES = new Set([502, 503, 504]);

/**
 * A 404 is the panel's own only when the parsed body is a JSON object with a
 * non-blank string in `error` or in `message`. Any other 404 (non-JSON,
 * non-object JSON, or an object without such a field) came from in front of
 * the panel, so it is a connection error like 502/503/504, not a panel answer.
 */
function isPanel404(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  return nonBlank(record.error) !== undefined || nonBlank(record.message) !== undefined;
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A readable reason for a rejected fetch: fetch's TypeError says only "fetch failed", the cause names the socket error. */
function describeFetchFailure(e: unknown): string {
  const base = e instanceof Error ? nonBlank(e.message) ?? e.name : String(e);
  const cause = e instanceof Error ? (e.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
  const detail = nonBlank(cause?.code) ?? nonBlank(cause?.message);
  return detail && !base.includes(detail) ? `${base}: ${detail}` : base;
}

export class DeployPanelClient {
  private readonly apiUrl: string;
  private readonly apiKey: string;

  constructor(config: Config) {
    this.apiUrl = config.apiUrl;
    this.apiKey = config.apiKey;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.apiUrl}${path}`, {
        method,
        headers: {
          "Authorization": `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new PanelConnectionError(`could not reach the panel at ${this.apiUrl} (${describeFetchFailure(e)})`, { cause: e });
    }

    if (!res.ok) {
      let body: unknown;
      let parsed = false;
      try {
        body = await res.json();
        parsed = true;
      } catch {
        // Read once: a parse failure is not the panel's JSON error.
        body = undefined;
      }
      // Decide on the parsed body before the statusText fallback below, or
      // an HTTP/1.1 proxy 404 with status text "Not Found" would count as a
      // panel message. The fallback only supplies the detail text.
      const panel404 = res.status === 404 && parsed && isPanel404(body);
      const record = parsed && body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
      // Precedence: a non-blank `message` wins; otherwise a non-blank string
      // `error` is used (with the status, so a bare code stays readable);
      // otherwise the status line. A blank or non-string `error` is not text.
      // A blank message must not win over the status line: over HTTP/2 the
      // status text is empty, so a proxy's 502 used to surface as an Error
      // with an empty message.
      const bodyMessage = parsed ? nonBlank(record?.message) : undefined;
      const bodyError = parsed ? nonBlank(record?.error) : undefined;
      const message = parsed
        ? bodyMessage ?? (bodyError ? `${bodyError} (HTTP ${res.status})` : `HTTP ${res.status}`)
        : nonBlank(res.statusText) ?? `HTTP ${res.status}`;
      if (PROXY_DOWN_STATUSES.has(res.status) || (res.status === 404 && !panel404)) {
        const detail = parsed ? (bodyMessage ?? bodyError) : nonBlank(res.statusText);
        throw new PanelConnectionError(`the panel answered HTTP ${res.status} (${detail ?? "no detail"})`);
      }
      throw new Error(message);
    }

    return res.json() as Promise<T>;
  }

  async listServers() {
    return this.request<{ servers: Array<{ id: string; name: string; host: string; status: string; appCount: number }> }>("GET", "/api/v1/servers");
  }

  async listApps(serverId?: string) {
    const qs = serverId ? `?${new URLSearchParams({ server_id: serverId })}` : "";
    return this.request<{ apps: Array<{ id: string; name: string; status: string; tag: string | null; server: { id: string; name: string } }> }>("GET", `/api/v1/apps${qs}`);
  }

  async deploy(server: string, app: string, options?: { force?: boolean; ref?: string }) {
    return this.request<{ deploy: { id: string; status: string; server: string; app: string; triggeredBy: string } }>("POST", "/api/v1/deploy", {
      server, app, force: options?.force, ref: options?.ref,
    });
  }

  async getDeployStatus(deployId: string) {
    return this.request<{ deploy: DeployInfo }>("GET", `/api/v1/deploy/${deployId}`);
  }

  async listDeploys(options?: { app?: string; server?: string; status?: string; limit?: number }) {
    const params = new URLSearchParams();

    // server_id accepts a name or an id: GET /api/v1/deploys resolves it on
    // the backend via findOwnedServerByIdOrName (v1.ts), the same helper
    // used by listApps/deploy/rollback, so the raw value is forwarded as-is.
    if (options?.server) params.set("server_id", options.server);

    // GET /api/v1/deploys has a name filter now too (v1.ts): `app` matches
    // the app name through the relation, scoped to server_id when given and
    // spanning every visible server when not (one name on several servers
    // matches all of them), while app_id stays a raw id filter. Resolve the
    // app here via listApps instead, scoped to the same server filter so the
    // resolution and the final query agree on which app is meant: the tool's
    // `app` takes a name or an id and the two backend parameters each take
    // only one form, and an ambiguous name must raise the error below rather
    // than silently merge deploys from several same-named apps.
    if (options?.app) {
      const { apps } = await this.listApps(options.server);
      const idMatch = apps.find((a) => a.id === options.app);
      const nameMatches = apps.filter((a) => a.name === options.app);

      if (idMatch) {
        params.set("app_id", idMatch.id);
      } else if (nameMatches.length === 1) {
        params.set("app_id", nameMatches[0].id);
      } else if (nameMatches.length > 1) {
        const servers = nameMatches.map((a) => a.server.name).join(", ");
        throw new Error(`App "${options.app}" is ambiguous: it exists on ${servers}. Pass server to disambiguate.`);
      } else if (isAppId(options.app)) {
        // GET /api/v1/apps drops apps tagged "ignored" (v1.ts), so an
        // existing app that happens to be ignored never shows up in the
        // listApps() call above even though the backend's own /deploys
        // route would accept its id just fine. If the unmatched value is
        // shaped like an App.id (uuid, see schema.prisma), forward it as
        // app_id instead of erroring.
        params.set("app_id", options.app);
      } else {
        throw new Error(`App "${options.app}" not found (apps tagged "ignored" are not listed; pass the app id instead)`);
      }
    }

    if (options?.status) params.set("status", options.status);
    params.set("limit", String(options?.limit ?? 10));

    return this.request<{
      deploys: Array<{
        id: string;
        server: string;
        app: string;
        status: string;
        commitBefore: string | null;
        commitAfter: string | null;
        duration: number | null;
        outcome?: DeployOutcome | null;
        triggeredBy: string | null;
        createdAt: string;
      }>;
      total: number;
    }>("GET", `/api/v1/deploys?${params.toString()}`);
  }

  async preflight(server: string, app: string) {
    return this.request<{ passed: boolean; checks: Array<{ name: string; passed: boolean; message: string }> }>("POST", "/api/v1/preflight", { server, app });
  }

  async rollback(server: string, app: string, toCommit?: string) {
    // `to_commit` is sent only when given: without it the body is exactly
    // { server, app } (the backend's default target is the previous
    // version), and a present-but-empty string is NOT filtered out here;
    // the backend rejects it with 400, which surfaces as a tool error.
    return this.request<{ deploy: { id: string; status: string; server: string; app: string; triggeredBy: string } }>("POST", "/api/v1/rollback", {
      server, app,
      ...(toCommit !== undefined ? { to_commit: toCommit } : {}),
    });
  }

  async pollDeploy(deployId: string, intervalMs = 5000, timeoutMs = 300000): Promise<{ deploy: DeployInfo }> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const result = await this.getDeployStatus(deployId);
      if (result.deploy.status !== "running") return result;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Deploy ${deployId} timed out after ${timeoutMs / 1000}s`);
  }
}
