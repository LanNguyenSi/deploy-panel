---
type: invariant
title: Auth and ownership model — three credential shapes, one actor context
description: requireAuth resolves API key / PANEL_TOKEN / session cookie into a single { userId, isAdmin } actor context that lib/ownership.ts uses to gate every server-scoped route; admin-shared servers (userId = null) are invisible to non-admin actors by design, and requirePanelAuth restricts the api-keys management routes to admin actors (panel token or a live panel_session admin session), refusing API keys and non-admin GitHub sessions.
tags: [auth, authz, ownership, security]
timestamp: 2027-01-01T11:10:38Z
sources:
  - backend/src/middleware/auth.ts
  - backend/src/lib/ownership.ts
  - backend/src/config/index.ts
  - backend/src/routes/api-keys.ts
  - backend/src/routes/auth.ts
  - backend/src/lib/session-cookie-names.ts
  - backend/prisma/schema.prisma
  - docs/configuration.md
---

## One middleware, one actor context

One middleware, `requireAuth` (`backend/src/middleware/auth.ts:142-295`), resolves every one of the THREE credential shapes deploy-panel accepts into the ownership actor context `isAdmin` and `userId` (it also sets `authType` and `apiKeyName`; the `requirePanelAuth` gate below reads `authType`, and so do the env routes, to decide which values an answer shows, `backend/src/lib/env-presentation.ts`, and the server routes, to refuse an API key a change of a server's relay target, below), and every ownership-aware route decides which servers it may access from `isAdmin` and `userId` only (`getActorContext`, `backend/src/lib/ownership.ts:31-37#"return { userId, isAdmin };"`) — never the raw credential. The three shapes:

1. **`dp_`-prefixed API key** (Bearer). Hashed and looked up in `ApiKey` (auth.ts:201-233). If the row has a `userId` FK, the actor is non-admin and scoped to that user (`isAdmin: false`, `userId` set). If `userId` is null — a legacy admin-created key — the actor is admin (`isAdmin: true`, no `userId`).
2. **`PANEL_TOKEN` bearer** (auth.ts:236-242) or the `panel_session` cookie (auth.ts:245-256), which carries a random admin session token that must be live in the in-memory store `backend/src/lib/panel-session.ts` (`validatePanelSession`), never the `PANEL_TOKEN` itself: the raw token as a cookie and a session token as a Bearer are both failed presentations. Both set `isAdmin: true` with no `userId`; the Bearer comparison and cookie parsing come from `backend/src/lib/panel-token.ts` (`safeCompare`, `parsePanelSessionCookie`).
3. **`user_session` cookie** from native GitHub OAuth (auth.ts:258-292, `readUserSessionCookie` + `validateSession`). Always non-admin, `userId` from the `Session` row. `POST /api/auth/logout` deletes that row (`deleteSession`), so a copied cookie stops validating; the same call revokes the presented `panel_session` admin session in the in-memory store. That store is per process, so a restart (every deploy and every `PANEL_TOKEN` rotation) signs every admin out.

**The login allowlist applies to both user-bound credentials.** A `dp_` key with a `userId` and a `user_session` cookie are accepted only while the login stored for that user passes `ALLOWED_GITHUB_LOGINS` (`isAllowedUser`, `backend/src/middleware/auth.ts:70-72#"return isAllowedGitHubLogin(user?.githubLogin"`); an empty list admits everyone, otherwise a missing user row or an empty login is refused like a revoked key or a dead session. Nothing is deleted, and the list is read at start. The scheduler applies the same function to the owner of a server with a due scheduled deploy (`backend/src/lib/scheduler.ts:126-128#"owner_not_allowed"`). `PANEL_TOKEN`, the admin session and keys without a `userId` are not subject to it.

The cookie names above are the ones outside production. With `NODE_ENV=production` the two cookies are `__Host-panel_session` and `__Host-user_session`, derived in `backend/src/lib/session-cookie-names.ts`; a cookie under the plain name is then not read, cleared or counted anywhere, so it does not authenticate.

With no `PANEL_TOKEN` configured, `requireAuth` rejects every request with 500 in production, but in development falls through as admin (auth.ts:144-152) — a dev-only convenience, not a security boundary.

A credential that fails does not just draw a 401: each failed presentation (an unknown or revoked `dp_` key or one whose user the login allowlist does not admit, a non-`dp_` Bearer that is not the `PANEL_TOKEN`, a `panel_session` cookie that is not a live admin session (the raw `PANEL_TOKEN` included), a `user_session` cookie without a valid session of an admitted user) records one failure against the same per-client budget as `POST /api/auth/login` and `GET /api/auth/check` (`backend/src/lib/login-rate-limit.ts`, `backend/src/middleware/auth.ts:171-193` for the check, 232/242/253/287/289 for the records). A blocked client gets 429 `rate_limited` before any credential is looked up, valid ones included.

## Where it's enforced

`lib/ownership.ts` is the single place that turns `{ userId, isAdmin }` into a Prisma filter or a direct ownership check, and every server-scoped route (servers, apps, deploys, env vars, schedules) goes through it rather than re-deriving access inline:

- `serverOwnershipWhere` (ownership.ts:44-55#"return { ...baseWhere, userId: actor.userId };") — admin gets the base `where` unfiltered; non-admin gets `{ userId: actor.userId }` appended; a non-admin actor with no `userId` (misconfiguration) gets a where that matches nothing (`id: "__no_access__"`), never a silent fall-through to "see all".
- `findOwnedServer` / `findOwnedServerByHost` (ownership.ts:62-68#"if (server.userId && server.userId === actor.userId) return server;", ownership.ts:76-80#"if (server.userId && server.userId === actor.userId) return server;") — admin sees any row; non-admin sees a row only if `server.userId === actor.userId`. Both return `null` (not a 403) on a foreign or missing server, so callers render a uniform 404 that doesn't leak existence to a probing non-admin.
- `findOwnedServerByIdOrName` (ownership.ts:110-130#"server: byName[0] };") — the resolver of a server id or name from request input (the `/api/v1` routes and `POST /api/scheduled`). `serverOwnershipWhere` is part of both of its queries, an id match wins over a name match, and it returns `found`, `not_found` (foreign and missing alike, a 404) or `ambiguous` (a name that more than one visible server has, a 409 for every actor). A value the database cannot take (a NUL character or an unpaired surrogate) is `not_found` without a query.

**Non-obvious rule: admin-shared servers are invisible to non-admin actors.** `Server.userId = null` means "admin-shared, part of the existing panel-managed fleet" (schema.prisma:63-69, ownership.ts:1-16 doc comment). `findOwnedServer` and `findOwnedServerByHost` test `server.userId && server.userId === actor.userId`, and `serverOwnershipWhere` filters on the actor's `userId` (or on nothing that exists, without one), so a null-owned server NEVER matches a non-admin actor, regardless of their `userId`. This is deliberate: a non-admin actor (a GitHub OAuth session, or a `dp_` key bound to a user) gets resources of its own; signing in is not a grant of access to servers an admin already manages via `PANEL_TOKEN`. A non-admin actor's fleet is exactly the servers created under their own `userId` (see `install-relay`'s `userId: actor.isAdmin ? null : actor.userId`, routes/servers.ts:950).

**`requirePanelAuth` makes key management admin-only.** Mounted after `requireAuth` on the api-keys paths only (`/api/api-keys/*` and `/api/api-keys`, `backend/src/app.ts:111-113#"apiKeysRouter);"`), it 403s a request in two cases (`backend/src/middleware/auth.ts:309-316`): `authType` is `"api_key"` (a `dp_...` key can deploy, read servers, etc., but cannot list, create, or revoke API keys, not even a legacy admin key), or `isAdmin` is not `true`. The second check matters because a native GitHub OAuth `user_session` also has `authType: "session"`, but it is non-admin; the first check alone let such a user `POST` a key, and an `ApiKey` row without `userId` is a legacy admin key (shape 1 above), so any signed-in user could mint an admin credential. Past the gate the actor is the panel token (`authType: "panel"`) or a live `panel_session` admin session (`authType: "session"`), both `isAdmin: true`, or the unset-`PANEL_TOKEN` dev fallback. `routes/api-keys.ts` itself does no ownership filtering (`GET /` lists ALL keys, each with its user's GitHub login as `owner`, `DELETE /:id` deletes by bare id) and records the audit actor with `getActor`/`getActorUserId`; it relies entirely on `requirePanelAuth` restricting the route to admin actors.

**The relay target needs a panel login or `PANEL_TOKEN`.** Ownership says which servers an actor reaches; where a server's relay is (`host`, `relayUrl`, the relay installer) is also limited by credential type. `isApiKeyRequest` (`backend/src/routes/servers.ts:80#"function isApiKeyRequest"`) is the one check: with any `dp_` key, admin keys included, `PATCH /api/servers/:id` refuses a change of either field or of `relayRole` and never writes them (`routes/servers.ts:256-261#"if (apiKey && (movesRelay || changesRole))"`), and the first install (`routes/servers.ts:751#"isApiKeyRequest(c)"`) and the re-install (`routes/servers.ts:1032#"isApiKeyRequest(c)"`) answer 403 `panel_auth_required`. An unset `authType` (the dev fallback) passes.

## What breaks it

- Reading a route's own credential type instead of `getActorContext`'s `{ userId, isAdmin }` — any new ownership check must go through `lib/ownership.ts`, not re-derive `isAdmin`/`userId` from `authType` or the raw token.
- Dropping the `server.userId &&` guard in `findOwnedServer` / `findOwnedServerByHost`, or `serverOwnershipWhere` from a query of `findOwnedServerByIdOrName` — these keep admin-shared (`userId = null`) and foreign servers out of a non-admin actor's fleet.
- Mounting a new `/api/api-keys` route without `requirePanelAuth`, or relaxing it to check only `authType`: `routes/api-keys.ts` has no ownership filtering of its own and depends entirely on that gate to stay admin-only; `authType: "session"` alone does not mean admin.
- A new route that writes `host` or `relayUrl` of a stored server, or runs the relay installer, without refusing `isApiKeyRequest`.
- Treating `PANEL_TOKEN`-unset dev fallback (`isAdmin: true`, `backend/src/middleware/auth.ts:149-151`) as anything but a local-dev convenience; it never fires when `NODE_ENV === "production"` (`backend/src/middleware/auth.ts:145-148`) and must not be relied on as a security boundary elsewhere.
