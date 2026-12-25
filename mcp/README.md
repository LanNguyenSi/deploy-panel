# @deploy-panel/mcp

MCP (Model Context Protocol) server for [deploy-panel](../README.md). It lets an
AI agent deploy, inspect, and roll back apps across your fleet. It speaks MCP
over stdio and calls the panel's `/api/v1` HTTP API for all seven tools.
Every tool parameter described as "Server name or ID" (`deploy_app`, `deploy_preflight`,
`deploy_rollback`, and `deploy_list_apps`'s and `deploy_list`'s optional
`server` filter) resolves either form on the backend the same way
(`findOwnedServerByIdOrName` in `backend/src/lib/ownership.ts`). `deploy_list`'s
`app` filter (name or ID) is resolved client-side instead: the backend's
`GET /api/v1/deploys` takes the two forms in two separate parameters (`app`
by name, `app_id` by id), so the tool decides which one it was given before
querying (see the note under `deploy_list` below).

## Run it

The package ships a `deploy-panel-mcp` binary that speaks MCP over stdio:

```bash
cd mcp
npm install
npm run build        # compiles src/ to dist/
DEPLOY_PANEL_URL=https://panel.example.com \
DEPLOY_PANEL_API_KEY=dp_... \
node dist/index.js
```

`mcp/` is not part of the root npm workspaces, so these commands run inside
`mcp/`. This repository does not publish the package to the npm registry: `deploy-panel-mcp`
is on `PATH` only after `npm link` (or a global install) from `mcp/`.
Otherwise configure the client with `"command": "node"` and
`"args": ["/absolute/path/to/deploy-panel/mcp/dist/index.js"]`.

Or wire it into an MCP client (for example, Claude Desktop):

```json
{
  "mcpServers": {
    "deploy-panel": {
      "command": "deploy-panel-mcp",
      "env": {
        "DEPLOY_PANEL_URL": "https://panel.example.com",
        "DEPLOY_PANEL_API_KEY": "dp_..."
      }
    }
  }
}
```

## Configuration

| Variable               | Required | Description                                                                 |
|------------------------|----------|-----------------------------------------------------------------------------|
| `DEPLOY_PANEL_URL`     | Yes      | Base URL of the deploy-panel backend. Trailing slashes are trimmed (an inner path is kept).          |
| `DEPLOY_PANEL_API_KEY` | Yes      | A `dp_` API key (create one under API keys in the panel). Sent as a Bearer token. |

The server exits on startup if either variable is missing. It authenticates as
the owner of the API key, so it only sees and acts on the servers that key is
allowed to manage.

## Tools

| Tool                  | Description                                                                          |
|-----------------------|--------------------------------------------------------------------------------------|
| `deploy_list_servers` | List all servers with their status and app count.                                    |
| `deploy_list_apps`    | List apps across servers (optional `server` filter by name or ID). 404s if `server` doesn't resolve to a server you own. |
| `deploy_app`          | Deploy an app (`server`, `app`, optional `force`, `ref`, `wait`, `verbose`); polls until completion unless `wait` is `false`. Returns a compact result by default (see below). |
| `deploy_status`       | Get the status of a deploy by `deploy_id`.                                           |
| `deploy_list`         | List past deploys, most recent first (optional `app`, `server`, `status`, `limit`, default `limit` 10, max `limit` 200). Use this to find a `deploy_id` for `deploy_status`. |
| `deploy_preflight`    | Run preflight checks for an app without deploying.                                   |
| `deploy_rollback`     | Roll an app back to its previous version, or to a given commit via `to_commit` (`server`, `app`, optional `to_commit`, `wait`); polls until completion unless `wait` is `false`. |

### `deploy_app`: the panel restarting during its own deploy

Deploying the panel's own app replaces the panel's containers, which cuts the
connection `deploy_app` is polling. The tool then returns an error that names
the deploy instead of an empty one: `Lost the connection to the panel while
waiting for deploy <id> ...`, with the instruction to call `deploy_status <id>`.
The panel settles the interrupted record a few minutes after it is back up
(`success` with commits and duration when the relay's history proves the
deploy, `interrupted` when it cannot be verified, never `success` without that
proof). When the connection drops before the panel returned an id, the message
says so and points at `deploy_list` for the app. Any tool error carries a
non-empty message: a proxy's `502`/`503`/`504`, and a `404` without the
panel's JSON error body, read `the panel answered HTTP 404 (Not Found)`.
The parenthesis holds the status text when the body is not JSON (over
HTTP/1.1; HTTP/2 has none) and the body's `message`, or its `error` when
there is no `message`, when it is JSON; without either it reads `no detail`.
A `404` with the panel's JSON error body (one with a non-blank `message`
or `error`) stays a plain error, with the panel's message when the body
has one and the `error` value followed by `(HTTP 404)` otherwise.
That precedence applies to JSON error bodies only: a non-blank
`message` wins, then a non-blank string `error` with the status, then
`HTTP <status>`; a blank or non-string `error` is not used as text. A
body that is not JSON yields the response's status text (for example
`Internal Server Error`) or `HTTP <status>` when that is blank. The
detail of a connection error carries no status suffix and reads
`no detail` when there is none. A request that never got an answer has
its own text: `could not reach the panel at <url> (...)`.

### `deploy_app`: compact result by default

A deploy's steps carry the full build output, which can run to tens of
thousands of characters and overflow an MCP client's tool-result limit.
`deploy_app` therefore returns `id`, `status`, `server`, `app`,
`commitBefore`, `commitAfter`, `duration` and, per step, `name`, `status` and
`durationMs`. A `historyWarning` (the relay ran the deploy or rollback but could
not save its own history entry) is included when the deploy has one, also by
`deploy_status` and by `deploy_rollback`, which return the deploy as the panel
answers it (with `wait: false`, `deploy_rollback` returns only a message, the
deploy id and the status, and the warning is read later through
`deploy_status`). A failing step (`failure`, `failed`, `error`, `timeout`) also
carries `outputTail`, its last 20 lines capped at 1500 characters. A step
with an unrecognised shape is returned as a `raw` excerpt of at most 1000
characters (including a trailing `...` when cut). A preflight-blocked deploy
is stored with one step per failed check, each marked `kind: "preflight-check"`
(rows from before the marker are converted to the same steps); those steps are
folded into a single entry, in place of the first of them,
`preflight: { passed: false, failingChecks: [{ name, message, critical? }] }`, at most 20
failing checks with each text capped at 300 characters. A raw preflight report
as a step (the payload of a relay-blocked rollback) is projected the same way. `critical` is carried
when the check reports a boolean, and critical failures are listed first (a
forced deploy is gated only on critical checks, so they are the blocking ones). Step `name` and
`status` are capped at 120 characters. More than 40 steps are cut off with a
`stepsOmitted` count. The `outputTail`, `raw` and failing-check text across all
steps share a budget of about 8000 characters, counted at their JSON-escaped length
(ANSI and control characters expand up to six-fold when serialized); only these
details are budgeted at escaped length, while step `name` and `status` are capped
at 120 characters raw and are not charged to the budget;
a detail that no longer fits the remaining budget is dropped, so its step
carries only name, status and duration, a later smaller detail can still fit,
and the response sets `detailsTruncated: true`.
Pass `verbose: true` for the full deploy object, or call `deploy_status` with
the deploy id afterwards. `wait: false` is unchanged. Only the MCP response
changes; `POST /api/v1/deploy` and `GET /api/v1/deploy/:id` still return the
full steps. `deploy_rollback` still returns the full result (its relay output
is small by comparison and a blocked rollback nests its payload in
`steps[0]`).

### Failed deploys: `outcome`

`deploy_status`, `deploy_list` and the compact `deploy` / `deploy_rollback`-poll
result carry the backend's `outcome` for a deploy that has one: `success`,
`rolled_back_healthy` (the deploy failed, agent-relay rolled back and its
`rollback: health check` step succeeded, so the app is up on the previous
version, not an outage) or `outage` (the rollback health check failed or was
skipped, or the step is absent, e.g. an older relay). The field is left out when
the backend sends none (running, interrupted, blocked at preflight, or an older
backend). The MCP server does not classify anything itself. See
[Deploy outcome](../docs/api.md#deploy-outcome).

### `deploy_list`: `app` filter is resolved client-side

Unlike `server` (name or ID, resolved on the backend for every tool that
takes it), `deploy_list`'s `app` filter is resolved by the MCP server itself:
it queries `GET /api/v1/apps` directly (the same endpoint `deploy_list_apps`
wraps, scoped to `server` when given), matches on `app`'s name or ID, and
queries `GET /api/v1/deploys` with the resolved app id as `app_id`. The
backend route also has a name filter now (`backend/src/routes/v1.ts`): its
`app` parameter matches by app name, with `server_id` that is the one app of
that name on that server (names are unique per server), and without
`server_id` the match spans every server the caller can see, so the same
name on several servers matches all of them into one merged list (`app` and
`app_id` together answer 400; see the `/api/v1/deploys` row in
`../docs/api.md`). The tool still resolves the name itself because its `app`
parameter takes a name or an ID while the backend's two parameters each take
only one form (an app id passed to the name filter is matched as a name and
finds nothing), and because an ambiguous name must raise the error below
rather than silently merge the deploys of several same-named apps. If `app` matches more
than one app by name (no `server` given to narrow it), `deploy_list` throws
an error naming the servers instead of picking one silently; pass `server`
to disambiguate. `GET /api/v1/apps` also drops apps tagged `ignored`, so an
app id for an ignored app never turns up in that lookup even though
`GET /api/v1/deploys` would accept it; when `app` matches no listed app but
looks like an app ID (a uuid), `deploy_list` forwards it as `app_id` anyway
instead of erroring. A non-ID `app` that matches nothing returns a "not
found" error, the same as an unresolvable `server`.

### `deploy_rollback`: rolling back to a given commit

By default `deploy_rollback` rolls back to the previous version. Pass
`to_commit` to roll back to a specific commit instead: a full or
abbreviated commit sha, 7 to 40 hex characters. Without `to_commit` the
request body to the panel is exactly `{ server, app }` (no `to_commit`
key); with it, `{ server, app, to_commit }`. The format is checked by the
panel before anything starts: a malformed value (too short, non-hex, an
empty string) makes the tool return the panel's `bad_request` error.
Whether the commit is actually reachable from the app's history is the
relay's verdict, not the panel's: a well-formed sha the repository cannot
roll back to does not fail the call, it ends as a deploy row with status
`failed` carrying the relay's `before_reset` message (HEAD unmoved), and
that row is what the poll returns.

### `deploy_rollback`: blocked-rollback shape

If the relay's own preflight blocks the rollback, `POST /api/v1/rollback`
still records a deploy row (status ends up `failed`, since the relay result
has no `success: true`), not an HTTP error. agent-relay nests a blocked
result's payload under a `result` key (a completed attempt spreads
success/commits at the top level instead), and the panel stores that raw
relay body as-is, so the returned deploy's `steps` is a single-element array
holding it unmodified:

```json
{
  "id": "d9",
  "status": "failed",
  "steps": [{ "result": { "success": false, "blocked": true, "preflight": { "passed": false, "checks": [...] }, "commitBefore": "abc123", "commitAfter": "abc123" } }]
}
```

This differs from a normal deploy/rollback's `steps`, which is a list of
step objects. Check `steps[0]?.result?.blocked` to distinguish a preflight
block from any other failure.

### `deploy_rollback`: the connection to the panel drops

When the connection to the panel drops during a rollback, a proxy's
`502`/`503`/`504`, a `404` from in front of the panel, or a network error,
the tool returns an error in the same style as `deploy_app`'s. The
rollback request answers `202` with a deploy id and the tool then polls,
so the message depends on when the connection dropped. Before the request
was answered, no deploy id is known: `Lost the connection to the panel
while rolling back <app> on <server> ... The rollback may or may not
have started.` It points at `deploy_list` for the app (`deploy_list (app
<app>, server <server>)`) and then at `deploy_status` for the id found
there. While polling, the rollback has started: the message names the
deploy id the request returned, says the rollback started as deploy
`<id>`, and points at `deploy_status <id>`; it does not send the caller
to `deploy_list`. Every other error, such as a `400` or a `404` with the
panel's JSON error body, is returned unchanged, in either phase.
