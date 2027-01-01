# Architecture

How deploy-panel turns a fleet of VPS boxes into a single web UI plus a CI-friendly REST API.

## Layers

The diagram shows the network edges of a running panel: the clients that call the backend, the stores and hosts the backend talks to, and the background jobs that run inside the backend process.

```mermaid
flowchart TD
  subgraph clients["Clients"]
    B["Browser"]
    CI["GitHub Action or CI job"]
    M["MCP server (mcp/)"]
  end
  subgraph proc["backend process"]
    H["Hono backend :3001<br/>/api and /api/v1"]
    S["Scheduler, stuck-deploy sweep<br/>and metric sampler"]
  end
  subgraph db["Database"]
    D[("PostgreSQL 16")]
  end
  F["Next.js 15 frontend :3000"]
  subgraph ext["Fleet and external services"]
    R["agent-relay on each VPS"]
    V["VPS host"]
    G["GitHub"]
    L["App liveUrl"]
  end
  B -->|"fetch /api, with cookies"| H
  B -->|page load| F
  CI -->|"/api/v1, Bearer token"| H
  M -->|"/api/v1, Bearer dp_ key"| H
  H -->|Prisma| D
  S -->|Prisma| D
  H -->|"HTTP, Bearer relayToken"| R
  S -->|"HTTP: scheduled deploys,<br/>stuck-deploy checks,<br/>system metrics"| R
  H -->|"SSH: probe, install,<br/>re-install, image update"| V
  H -->|"HTTPS: OAuth, user lookup"| G
  H -->|post-deploy route probe| L
```

The frontend serves pages and client-side code; the browser calls the backend's REST API directly, so the backend must be reachable from the browser (same origin under `/api` in `docker-compose.prod.yml`). The backend owns all persistence (Prisma + PostgreSQL) and is the only component that talks to relays (HTTP) and to VPS hosts (SSH, for relay onboarding and maintenance). There is no direct browser-to-relay path: every relay call is proxied through the backend so the panel can record audit entries, attach the right `relayToken`, and update deploy status in one place.

## Stack

| Layer    | Stack                                   |
|----------|-----------------------------------------|
| Frontend | Next.js 15, React 19                    |
| Backend  | Hono, Prisma, Zod, Node.js 20+          |
| Database | PostgreSQL 16                            |
| Relay    | HTTP client proxying to agent-relay APIs |
| Provisioning | SSH client (relay probe, install, re-install, image update) |

## Relay integration

Each `Server` row stores a `relayUrl` (e.g. `http://vps-ip:3002`) and an optional `relayToken` for Bearer authentication. When the panel triggers a deploy, rollback, log fetch, or preflight check, the backend:

1. Looks up the server's relay credentials from the database.
2. Forwards the request to the agent-relay HTTP API (e.g. `POST /api/apps/:name/deploy`, `POST /api/apps/:name/rollback`, `GET /api/apps/:name/logs`, `GET /api/apps/:name/preflight`).
3. Records the result in the `deploys` table and updates the app status.

The backend also calls the relay for env reads and writes, app listing and detail (sync and the upstream check), and the relay health probe: the authenticated `/api/health` (which reports the relay's version and build revision, and is the only endpoint the panel reads those two fields from), or the public `/health` for a server with no stored relay token, where only the HTTP status counts.

Relay calls use per-operation timeouts: 5 seconds for connectivity and system-info checks, 5 minutes for standard relay operations (rollback, logs, preflight), and per-wait silence windows plus a total ceiling for streaming deploys. Every wait (response headers, each gap between chunks) tolerates up to 10 minutes of silence (`STREAM_FIRST_BYTE_TIMEOUT_MS`) until the stream has proven it sends heartbeats; once the relay's first `: ping` SSE comment line (agent-relay with the SSE heartbeat, every 15 seconds) has been seen, 90 seconds without any bytes (`STREAM_IDLE_TIMEOUT_MS`) drops the stream and falls back to connection-loss recovery, and any bytes re-arm that window. Step events do not start the short window, so an older relay without the heartbeat keeps 10 minutes per silent gap, never worse than before; before the first byte the worst case is up to 10 minutes for the headers and again up to 10 minutes for the first chunk. The timer runs only while a read is pending, not while the panel handles an event, and all three constants live in `backend/src/lib/stream-deploy.ts`. The two windows bound silence only, so a stream that keeps sending heartbeats or step events without ever finishing is bounded by a total ceiling of 4 hours measured from the start of the dispatch (`STREAM_TOTAL_CEILING_MS`): its abort has its own reason and ends through the same connection-loss recovery as a silence timeout. A relay 4xx or a relay-reported failure marks the deploy failed. A deploy the relay blocks at preflight (SSE `blocked` event or `result.blocked` in a JSON response) also ends `failed`, but nothing was deployed, so the app keeps the status it had before the dispatch (it is not marked `unhealthy` and `lastDeployAt` is not touched) and the deploy log is a steps array with one failed step per failed preflight check (`name`, `message`, `output`, `critical`). When the connection is lost or the relay answers 5xx, connection-loss recovery marks the deploy success only when the post-deploy health gate confirms the app and the relay history shows this deploy reached its target, interrupted when the app is healthy but that proof is missing, and failed otherwise; see `docs/okf/deploy-outcome-trust-chain.md` for the full mechanism. The outcome is visible in deploy history either way.

### Relays that only report metrics

A relay in the metrics role answers `/health`, `/api/health` and `/api/system` and nothing else, and its server is stored with `relayRole` `metrics`. The guard is on that stored value, not on what the relay answers now. `relayFetch` (`backend/src/lib/relay-fetch.ts`), the shared relay HTTP call, refuses every other path for such a server, so a new relay call is covered without a check of its own. The routes that open SSH, stream a deploy or update a relay refuse at their start, before a row is written or a lock is taken. `streamDeploy` (`backend/src/lib/stream-deploy.ts`) builds its own relay request, so it checks the role its caller passes and records a blocked deploy instead. `backend/src/lib/relay-role.ts` holds the rules by which a reported role is stored, see [the API](api.md#servers-whose-relay-only-reports-metrics).

## Metric sampling

`backend/src/lib/metrics-sampler.ts` keeps the CPU, memory and disk history of the fleet. The boot sequence starts it after the scheduler. At start and then every 60 seconds it lists the servers that have a `relayUrl` and asks each one for `GET /api/system`, with its relay token, at most 8 at a time and with a 5 second timeout. A server whose previous sample is still queued or running is left out of that round, so a slow relay never has two requests open; it delays other servers only when 8 slow ones hold every slot.

A server with an owner gets the same private-target check as a scheduled deploy, and the connection itself is guarded by the same rule as every relay call (see [Private targets](api.md#private-targets-for-non-admin-callers)). A refused target, a token that cannot be opened, a network error, a non-2xx answer or a body that is not a JSON object is stored as a sample with `reachable` false and no values. The relay's values are checked one by one: a percentage outside 0 to 100, a negative or implausibly large memory size, more memory used than there is, or a disk percentage that is not of the form `42%` is stored as `null`, and the other values of the sample are kept. Memory sizes are stored in whole MB; with a total of 0 (what the relay answers for memory it could not read) both memory values are `null`. The sampler does not change a server's `status` or `lastSeenAt`.

After a good sample of a server with a stored token whose `relayRole` is not known, the sampler asks its authenticated `/api/health` for the role, at most once an hour per server (counted in memory, so a restart of the panel asks again).

Samples are kept for 30 days; older ones are deleted at start and every hour. Deleting a server deletes its samples. `GET /api/servers/:id/metrics` (`backend/src/lib/metrics-history.ts`) lets the database average them into buckets, see [Metric history](api.md#metric-history).

## Alerts

`backend/src/lib/alerts.ts` is the one evaluator of the RAM, disk and reachability alerts. The sampler hands it every sample it has stored and does not wait for it, so a slow or failing ntfy server delays no sampling; the evaluations of one server run one after another. Open problems are `ServerAlertState` rows, moved from `starting` (start message not accepted yet) over `open` to `ending` (end message not accepted yet). An evaluation that waited for ntfy reads again whether the server still alerts before it opens a new problem, and stops when a state it moves on is gone. `backend/src/lib/ntfy.ts` publishes a message as JSON to `NTFY_URL`, with a 5 second timeout and without following redirects. The rules are in [configuration.md](configuration.md#alerts).

## Base image updates and hard rebuild

A deploy builds its images once, from the pulled commit. agent-relay builds the pulled commit itself after the git pull and normally reuses the Docker build cache, which is right for normal deploys; the panel's own `.relay.yml` has no `pre_update` hook, because `pre_update` runs against the pre-pull tree and a build there would build the old commit.

The base images are pinned by digest (`name:tag@sha256:...`) in `backend/Dockerfile`, `frontend/Dockerfile` and the `db` service of both compose files. A base image update therefore arrives as a commit that changes the digest, and it reaches the host with a normal deploy. A changed `postgres` reference also recreates the database container on the next deploy: the database is briefly unavailable while that happens, and its data stays in the named volume `pgdata`. `docker compose build --pull` brings no newer base image any more, because the digest names one exact image.

The pin fixes the base layers only. Packages installed during the build (`apk add` in the backend image) still come from their registries at build time, and a cached layer keeps the version it was built with. To pick up such a package update, or when a stale layer is suspected, the operator forces a full rebuild on the server, in the app directory, after a deploy:

```bash
docker compose -f docker-compose.prod.yml build --no-cache
docker compose -f docker-compose.prod.yml up -d
```

This is a manual step, not part of the relay flow; the CI job `relay-config` (`scripts/relay-config.test.sh`) guards `.relay.yml` against re-growing a build in `pre_update`.

## Data model

- **Server**: a VPS instance with host, optional SSH key path, relay URL/token, and connection status (`online`: the relay answered a probe; `auth`: the relay answered 401/403, so the stored relay token is wrong; `unknown`: the column default before any probe, or the relay answered a non-2xx status, answered 2xx with a body that cannot be parsed, or the probe timed out; `offline`: the relay was unreachable (network failure: connection refused, DNS failure); a local exception such as a database error is no relay status and leaves the column unchanged; `no-relay`: no relay configured). `alertsEnabled` (default `true`) records whether the panel raises alerts for the server, and `alertUnreachable` (default `true`) whether the unreachable one is among them. `relayRole` (`full`, `metrics` or `null` while not known) and `platform` record what the relay reported, see [Relays that only report metrics](#relays-that-only-report-metrics).
- **ServerMetricSample**: one stored answer, or failure, of a server's `/api/system`: time, `reachable`, CPU percent, memory used and total, disk percent (the values nullable), and `duringInstall` for a failed sample taken while an install or relay update ran. See [Metric sampling](#metric-sampling).
- **ServerAlertState**: one open alert problem of a server (`memory`, `disk` or `unreachable`) and how far its messages got. See [Alerts](#alerts).
- **App**: a deployed application per server with health status (`unknown`, `healthy`, `unhealthy`, `deploying`, `offline`); unique per `(serverId, name)`. The app status `offline` is an app-level value, distinct from the Server status `offline` above: the sync route (`POST /api/servers/:serverId/sync`) stores it when the relay lists an app as configured but the relay's `GET /api/apps/:name` detail call fails because the relay is unreachable; a relay that answered badly gives `unknown`, and a local error aborts the sync (`backend/src/routes/sync.ts`). Apps enter the panel through relay sync (only apps the relay reports as configured; the server page syncs on every load) or on the first panel action that names the app: a UI deploy, bulk deploy or rollback, an env, secret or required-env edit, or a scheduled deploy. `/api/v1` never creates apps and answers 404 for an app the panel does not know yet.
- **Deploy**: deployment history with commit SHAs (before / after), status (`running`, `success`, `failed`, `rolled_back`, `interrupted`), duration, logs, trigger source, and `kind` (`deploy`, the column default for every row not written as `rollback` or `refused`; `rollback`, written by both rollback routes; `refused`, a scheduled deploy the scheduler refused before dispatch). The field is returned by the UI routes `GET /api/deploys` and `GET /api/deploys/:id`, not by the `/api/v1` deploy responses; see [Deploy kind](api.md#deploy-kind). Every writer creates a row as `running`; `pending` is only the column default and is never written. A `failed` row gets a derived `outcome` in the API (`rolled_back_healthy` when the relay's `rollback: health check` step succeeded, else `outage`), see [Deploy outcome](api.md#deploy-outcome).
- **Audit**: append-only audit trail of user-initiated actions (deploy, rollback, server changes, etc.), unless the operator opts in to pruning (see [configuration](configuration.md#backup-and-restore)).
- **ScheduledDeploy**: a one-time deploy queued for a future `scheduledFor` time (`pending`, then `triggered` or `cancelled`); the backend checks for due entries every 60 seconds.
- **User**: a GitHub identity, created by the GitHub OAuth login. A user acts as a non-admin actor, and only while their stored login is on `ALLOWED_GITHUB_LOGINS`: otherwise their sessions and API keys answer 401 and due scheduled deploys on their servers are refused. Nothing is deleted, and the list is read at start (see [configuration.md#authentication](configuration.md#authentication)).
- **Session**: hashed GitHub login sessions.
- **ApiKey**: hashed `dp_` keys. A key bound to a user acts as that user (no route issues such keys any more); a key without a user binding acts as admin.
- **AppSecret**: per-app secrets encrypted with `APP_SECRETS_KEY`.
- **EnvVarChange**: history of env keys edited through the panel (no values).

`Server.userId` is null for admin-shared servers and set for servers a non-admin user created; see [okf/auth-and-ownership-model.md](okf/auth-and-ownership-model.md).

The relay path builder (`relayAppPath`, `backend/src/lib/relay-path.ts`) refuses an app `name` outside the relay's own rule `RELAY_APP_NAME_PATTERN` (`[a-zA-Z0-9_-]+`, mirroring agent-relay's `APP_NAME`), so an App row stored with a name outside that charset can never be deployed, rolled back, synced or recovered, and the relay itself refuses such a name too, so the app was never operable at the relay either. Rows like that are almost always leftovers sync (`POST /api/servers/:serverId/sync`) upserted from relay-reported names before name validation existed (the scheduler upserts App rows only from validated `ScheduledDeploy` entries). A scheduled deploy for a dotted name is still accepted by `POST /api/scheduled` (it validates with `isValidAppName`, which allows dots), so it still creates such a row, which then fails at deploy time with the refusal. At boot the backend logs one warning per such row (`[startup] App row <id> has a name that is not a safe relay path segment...`, with the name JSON-escaped so a traversal-shaped name cannot forge a log line); this is read-only and changes nothing. To clean one up, the operator renames or deletes the row directly in the database by the `id` from that log line, for example with `psql`: `UPDATE "apps" SET "name" = '<new name>' WHERE "id" = '<id>';` to keep the row and its deploy history, or `DELETE FROM "apps" WHERE "id" = '<id>';` to drop it, but `DELETE` cascades: the app's `deploys`, `app_secrets` and `env_var_changes` rows are deleted with it (`onDelete: Cascade` on the `app` relation of `Deploy`, `AppSecret` and `EnvVarChange` in `backend/prisma/schema.prisma`). A rename target must match the relay's rule (`[a-zA-Z0-9_-]+`), because the name is also the app's directory name on the VPS: a renamed row only matches the relay app again once the directory (and the relay's view of it) carries the same name, so pick the name you want the app to keep living under. Renaming to anything merely "passing a guard" is not enough, and sync will not repair an untouched bad row: sync now skips relay names the helper refuses instead of re-upserting them.

The state diagram shows how a deploy row moves from `running` to its final status and what decides each one.

```mermaid
stateDiagram-v2
  [*] --> running
  running --> failed: missing required env, relay 4xx, preflight block (app status kept), relay failure, or the health gate fails (in the stream or in the stuck sweep)
  running --> success: relay success and health gate pass, or recovery or the stuck sweep proves the target and the health gate passes
  running --> rolled_back: rollback route, relay success
  running --> interrupted: recovery or stuck sweep cannot prove the target, or the sweep's health gate gives no verdict
  success --> [*]
  failed --> [*]
  rolled_back --> [*]
  interrupted --> [*]
```

## Frontend pages

| Route              | Page             | Description                                                                 |
|--------------------|------------------|-----------------------------------------------------------------------------|
| `/`                | Dashboard        | Overview with server count, app count, online status, and recent deploys     |
| `/servers`         | Server List      | Add / remove servers, test relay connections, view status badges             |
| `/servers/[id]`    | App Management   | View apps on a server; deploy, rollback, view logs, run preflight checks     |
| `/deploys`         | Deploy History   | Filterable table of all deployments with status, commit, duration, timestamp |
| `/audit`           | Audit Log        | Filterable audit trail of user actions                                       |
| `/scheduled`       | Scheduled Deploys| Fleet-wide list of upcoming one-time scheduled deploys; reschedule one (opens the schedule dialog to pick a new time; the old entry stays until cancelled from the dialog's pending list) or cancel a pending one |
| `/login`           | Login            | Authentication page                                                          |
| `/settings`        | Settings         | Create, list and revoke `dp_` API keys; shows example API and MCP invocations |
| `/styleguide`      | Styleguide       | Design-token and component reference; an unlinked dev route (not in the navigation), dark-only palette; not gated: it is a static page served in production builds too, and needs no login |

## Why proxy instead of direct browser-to-relay?

Three reasons. First, `relayToken` should never reach the browser: keeping it server-side means a compromised browser session cannot exfiltrate fleet credentials (the installer prints the token during a relay install, so the panel hides it in the progress lines it streams). Second, deploy status and audit logging belong on the backend (next to the database), so a single code path records every deploy regardless of trigger (UI, CI, schedule). Third, CORS and TLS termination are simpler when the relay is only ever called from one well-known origin.
