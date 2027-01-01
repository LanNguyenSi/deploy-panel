/**
 * Resolve the newest published `ghcr.io/lannguyensi/agent-relay:latest` image
 * revision via GHCR's anonymous token + OCI manifest/config endpoints, and
 * compare it against a server's running relay revision, read on the
 * authenticated relay `/api/health` (see `relayHealthEndpoint`).
 *
 * Fail-soft rule: if GHCR is unreachable, rate-limited, returns an unexpected
 * shape, or the relay is unreachable / reports `"unknown"` (or no revision),
 * `relayOutdated` is `null` (state `"unknown"`), never `true`.
 */

import {
  classifyProbeError,
  probeStatusFromHttp,
  type ProbeFailureStatus,
} from "../services/server-status.js";
import { relayFetch } from "./relay-fetch.js";
import { readRelayJson } from "./relay-body.js";
import { connectGuardRequired } from "./connect-guard.js";
import { openRelayToken } from "./relay-token.js";

export const GHCR_TOKEN_URL =
  "https://ghcr.io/token?scope=repository:lannguyensi/agent-relay:pull";
export const GHCR_MANIFEST_URL =
  "https://ghcr.io/v2/lannguyensi/agent-relay/manifests/latest";
export const GHCR_MANIFEST_BY_DIGEST_PREFIX =
  "https://ghcr.io/v2/lannguyensi/agent-relay/manifests/";
export const GHCR_BLOB_URL_PREFIX =
  "https://ghcr.io/v2/lannguyensi/agent-relay/blobs/";

export const GHCR_CACHE_TTL_MS = 5 * 60 * 1000;
const GHCR_TIMEOUT_MS = 5_000;

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const BLOB_ACCEPT = [
  "application/vnd.oci.image.config.v1+json",
  "application/vnd.docker.container.image.v1+json",
  "application/json",
].join(", ");

interface CachedRevision {
  value: string;
  expiresAt: number;
}

let cachedLatestRevision: CachedRevision | null = null;

export function resetGhcrCache(): void {
  cachedLatestRevision = null;
}

/**
 * Normalize a commit SHA string. Accepts 7–40 hex characters.
 * Returns `null` for missing values, `"unknown"`, or non-hex strings.
 */
export function normalizeRevision(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "unknown") return null;
  if (!/^[0-9a-f]{7,40}$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Compare the relay's running revision against the newest published GHCR
 * revision. Returns `null` whenever either side is unknown/missing so an
 * unreachable relay or GHCR never produces a false `"outdated"` badge.
 */
export function computeRelayOutdated(
  relayRevision: string | null | undefined,
  latestRevision: string | null | undefined,
): boolean | null {
  const running = normalizeRevision(relayRevision);
  const latest = normalizeRevision(latestRevision);
  if (!running || !latest) return null;
  return running !== latest;
}

async function extractRevisionFromManifest(
  manifest: Record<string, any>,
  token: string,
): Promise<string | null> {
  const directAnnotation = normalizeRevision(
    manifest?.annotations?.["org.opencontainers.image.revision"],
  );
  if (directAnnotation) return directAnnotation;

  let configDigest: string | null =
    typeof manifest?.config?.digest === "string" ? manifest.config.digest : null;

  if (!configDigest && Array.isArray(manifest?.manifests) && manifest.manifests.length > 0) {
    for (const entry of manifest.manifests) {
      const entryRev = normalizeRevision(
        entry?.annotations?.["org.opencontainers.image.revision"],
      );
      if (entryRev) return entryRev;
    }

    const platformEntry =
      manifest.manifests.find(
        (m: any) =>
          typeof m?.digest === "string" &&
          m?.platform?.architecture &&
          m.platform.architecture !== "unknown",
      ) ?? manifest.manifests.find((m: any) => typeof m?.digest === "string");

    if (platformEntry?.digest) {
      const subRes = await fetch(
        `${GHCR_MANIFEST_BY_DIGEST_PREFIX}${platformEntry.digest}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: MANIFEST_ACCEPT,
          },
          signal: AbortSignal.timeout(GHCR_TIMEOUT_MS),
        },
      );
      if (!subRes.ok) return null;
      const subManifest = (await subRes.json()) as Record<string, any>;
      const subAnnotation = normalizeRevision(
        subManifest?.annotations?.["org.opencontainers.image.revision"],
      );
      if (subAnnotation) return subAnnotation;
      if (typeof subManifest?.config?.digest === "string") {
        configDigest = subManifest.config.digest;
      }
    }
  }

  if (!configDigest) return null;

  const blobRes = await fetch(`${GHCR_BLOB_URL_PREFIX}${configDigest}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: BLOB_ACCEPT,
    },
    signal: AbortSignal.timeout(GHCR_TIMEOUT_MS),
  });
  if (!blobRes.ok) return null;

  const blob = (await blobRes.json()) as Record<string, any>;
  return normalizeRevision(
    blob?.config?.Labels?.["org.opencontainers.image.revision"] ??
      blob?.container_config?.Labels?.["org.opencontainers.image.revision"],
  );
}

/**
 * Fetch the `org.opencontainers.image.revision` of
 * `ghcr.io/lannguyensi/agent-relay:latest`, cached in memory for 5 minutes.
 * Returns `null` on any network, auth, status, or parse failure.
 */
export async function getLatestRelayRevision(options?: {
  forceRefresh?: boolean;
  ttlMs?: number;
}): Promise<string | null> {
  const now = Date.now();
  if (
    !options?.forceRefresh &&
    cachedLatestRevision &&
    now < cachedLatestRevision.expiresAt
  ) {
    return cachedLatestRevision.value;
  }

  try {
    const tokenRes = await fetch(GHCR_TOKEN_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(GHCR_TIMEOUT_MS),
    });
    if (!tokenRes.ok) return null;

    const tokenData = (await tokenRes.json()) as {
      token?: string;
      access_token?: string;
    };
    const token = tokenData?.token || tokenData?.access_token;
    if (typeof token !== "string" || !token) return null;

    const manifestRes = await fetch(GHCR_MANIFEST_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: MANIFEST_ACCEPT,
      },
      signal: AbortSignal.timeout(GHCR_TIMEOUT_MS),
    });
    if (!manifestRes.ok) return null;

    const manifest = (await manifestRes.json()) as Record<string, any>;
    const revision = await extractRevisionFromManifest(manifest, token);
    if (!revision) return null;

    cachedLatestRevision = {
      value: revision,
      expiresAt: Date.now() + (options?.ttlMs ?? GHCR_CACHE_TTL_MS),
    };
    return revision;
  } catch {
    return null;
  }
}

export interface RelayHealthProbe {
  online: boolean;
  status: number | null;
  version: string | null;
  revision: string | null;
  data: Record<string, unknown> | null;
  /**
   * Why the probe is not online, in `Server.status` terms (the shared
   * probe classifier). `null` when `online` is true.
   */
  failureStatus: ProbeFailureStatus | null;
}

export interface RelayHealthEndpoint {
  /** Relay path the probe requests. */
  path: "/api/health" | "/health";
  /** Request headers; the opened bearer when a relay token is stored. */
  headers: Record<string, string>;
  /** Whether the answer may be read for the relay's revision and version. */
  reportsBuild: boolean;
}

/**
 * Decide which relay health endpoint the panel asks, and with what headers.
 *
 * With a stored relay token the probe is `GET /api/health`: the authenticated
 * endpoint, and the only one from which the panel reads the relay's build
 * revision and version. Without a token the probe is the public `GET /health`,
 * which is a liveness answer only: such a probe reports the relay online and
 * no revision, even when an older relay still lists one in that body (the
 * panel never reads it there).
 *
 * A stored value that does not open throws here (lib/relay-token.ts), BEFORE
 * any request is issued: the caller reports the probe failure and the stored
 * bytes never go out as a bearer.
 */
export function relayHealthEndpoint(server: {
  relayUrl?: string | null;
  relayToken?: string | null;
}): RelayHealthEndpoint {
  if (server.relayToken) {
    return {
      path: "/api/health",
      headers: { Authorization: `Bearer ${openRelayToken(server.relayToken)}` },
      reportsBuild: true,
    };
  }
  return { path: "/health", headers: {}, reportsBuild: false };
}

/**
 * The documented `relay` field of the `POST /:id/test` answer:
 * `{ status, version, revision }`, never the raw body (the public `/health`
 * also carries `uptime` and whatever a future relay adds). `revision` and
 * `version` are null unless the answer came from the authenticated endpoint.
 */
export function relayHealthAnswer(
  data: Record<string, unknown> | null,
  reportsBuild: boolean,
): { status: unknown; version: string | null; revision: string | null } {
  return {
    status: data?.status ?? null,
    version: reportsBuild && typeof data?.version === "string" ? data.version : null,
    revision: reportsBuild ? normalizeRevision(data?.revision) : null,
  };
}

/**
 * Probe a server's relay health endpoint (`relayHealthEndpoint`: `/api/health`
 * with a stored relay token, the public `/health` without one) and extract its
 * normalized build revision, which only the authenticated answer supplies.
 * Never throws.
 */
export async function fetchRelayHealth(
  server: { id: string; userId: string | null; relayUrl: string | null; relayRole: string | null; relayToken?: string | null },
  timeoutMs = 5000,
  /** Connect-time guard; defaults to the row's own rule (callers with an actor pass `connectGuardRequired(server, actor)`). */
  guarded: boolean = connectGuardRequired(server),
): Promise<RelayHealthProbe> {
  if (!server.relayUrl) {
    return { online: false, status: null, version: null, revision: null, data: null, failureStatus: "no-relay" };
  }

  try {
    // With a stored relay token the probe is the authenticated
    // GET /api/health, the only source of the relay's revision and version;
    // without one it is the public GET /health, a liveness answer only. A
    // token that does not open throws into the catch below: the probe
    // reports its failure status and the fetch never happens, so the stored
    // value is never sent.
    const endpoint = relayHealthEndpoint(server);

    const response = await relayFetch(server, endpoint.path, {
      headers: endpoint.headers,
      signal: AbortSignal.timeout(timeoutMs),
    }, { guarded });

    if (!response.ok) {
      return {
        online: false,
        status: response.status,
        version: null,
        revision: null,
        data: null,
        failureStatus: probeStatusFromHttp(response.status),
      };
    }

    const data = (await readRelayJson(response).catch(() => null)) as Record<
      string,
      unknown
    > | null;
    // The build fields come from the authenticated answer only: a public
    // `/health` that still lists a revision or a version (an older relay) is
    // read as liveness only, so the probe carries neither.
    const revision = endpoint.reportsBuild ? normalizeRevision(data?.revision) : null;
    const version =
      endpoint.reportsBuild && typeof data?.version === "string" ? data.version : null;
    return {
      online: true,
      status: response.status,
      version,
      revision,
      data,
      failureStatus: null,
    };
  } catch (err) {
    return {
      online: false,
      status: null,
      version: null,
      revision: null,
      data: null,
      failureStatus: classifyProbeError(err) ?? "unknown",
    };
  }
}

export interface ServerRelayStatus {
  relayRevision: string | null;
  latestRevision: string | null;
  relayOutdated: boolean | null;
  state: "current" | "outdated" | "unknown";
}

/**
 * Compute `{ relayRevision, latestRevision, relayOutdated, state }` for a
 * server by reading its relay health endpoint (the authenticated
 * `/api/health` when a relay token is stored, see `relayHealthEndpoint`) and
 * the cached GHCR `:latest` revision.
 */
export async function getServerRelayStatus(server: {
  id: string;
  userId: string | null;
  relayUrl: string | null;
  relayRole: string | null;
  relayToken?: string | null;
}, guarded: boolean = connectGuardRequired(server)): Promise<ServerRelayStatus> {
  if (!server.relayUrl) {
    return {
      relayRevision: null,
      latestRevision: null,
      relayOutdated: null,
      state: "unknown",
    };
  }

  const [health, latestRevision] = await Promise.all([
    fetchRelayHealth(server, undefined, guarded),
    getLatestRelayRevision(),
  ]);

  const relayRevision = health.online ? health.revision : null;
  const relayOutdated = computeRelayOutdated(relayRevision, latestRevision);
  const state =
    relayOutdated === true
      ? "outdated"
      : relayOutdated === false
        ? "current"
        : "unknown";

  return {
    relayRevision,
    latestRevision,
    relayOutdated,
    state,
  };
}
