---
type: invariant
title: Auth and ownership model — three credential shapes, one actor context
description: requireAuth resolves API key / PANEL_TOKEN / session cookie into a single { userId, isAdmin } actor context that lib/ownership.ts uses to gate every server-scoped route; admin-shared servers (userId = null) are invisible to non-admin broker actors by design, and requirePanelAuth restricts the api-keys management routes to admin actors (panel token or a live panel_session admin session), refusing API keys and non-admin GitHub sessions.
tags: [auth, authz, ownership, security]
timestamp: 2026-12-11T15:28:13Z
sources:
  - backend/src/middleware/auth.ts
  - backend/src/lib/ownership.ts
  - backend/src/config/index.ts
  - backend/src/routes/api-keys.ts
  - backend/src/routes/auth.ts
  - backend/prisma/schema.prisma
  - docs/configuration.md
---

## One middleware, one actor context

One middleware, `requireAuth` (`backend/src/middleware/auth.ts:103-245`), resolves every one of the THREE credential shapes deploy-panel accepts into the ownership actor context `isAdmin` and `userId` (it also sets `authType` and `apiKeyName`; the `requirePanelAuth` gate below reads `authType`), and every ownership-aware route reads only `isAdmin` and `userId` (`getActorContext`, `backend/src/lib/ownership.ts:29-36`) — never the raw credential. The three shapes:

1. **`dp_`-prefixed API key** (Bearer). Hashed and looked up in `ApiKey` (auth.ts:162-190). If the row has a `userId` FK, the actor is non-admin and scoped to that user (`isAdmin: false`, `userId` set). If `userId` is null — a legacy admin-created key — the actor is admin (`isAdmin: true`, no `userId`).
2. **`PANEL_TOKEN` bearer** (auth.ts:193-199) or the `panel_session` cookie (auth.ts:202-213), which carries a random admin session token that must be live in the in-memory store `backend/src/lib/panel-session.ts` (`validatePanelSession`), never the `PANEL_TOKEN` itself: the raw token as a cookie and a session token as a Bearer are both failed presentations. Both set `isAdmin: true` with no `userId`; the Bearer comparison and cookie parsing come from `backend/src/lib/panel-token.ts` (`safeCompare`, `parsePanelSessionCookie`).
3. **`user_session` cookie** from native GitHub OAuth (auth.ts:215-242, `readUserSessionCookie` + `validateSession`). Always non-admin, `userId` from the `Session` row. `POST /api/auth/logout` deletes that row (`deleteSession`), so a copied cookie stops validating; the same call revokes the presented `panel_session` admin session in the in-memory store. That store is per process, so a restart (every deploy and every `PANEL_TOKEN` rotation) signs every admin out.

With no `PANEL_TOKEN` configured, `requireAuth` rejects every request with 500 in production, but in development falls through as admin (auth.ts:105-113) — a dev-only convenience, not a security boundary.

A credential that fails does not just draw a 401: each failed presentation (an unknown or revoked `dp_` key, a non-`dp_` Bearer that is not the `PANEL_TOKEN`, a `panel_session` cookie that is not a live admin session (the raw `PANEL_TOKEN` included), a `user_session` cookie without a valid session) records one failure against the same per-client budget as `POST /api/auth/login` and `GET /api/auth/check` (`backend/src/lib/login-rate-limit.ts`, `backend/src/middleware/auth.ts:132-154` for the check, 189/199/210/237/239 for the records). A blocked client gets 429 `rate_limited` before any credential is looked up, valid ones included.

## Where it's enforced

`lib/ownership.ts` is the single place that turns `{ userId, isAdmin }` into a Prisma filter or a direct ownership check, and every server-scoped route (servers, apps, deploys, env vars, schedules) goes through it rather than re-deriving access inline:

- `serverOwnershipWhere` (ownership.ts:42-53) — admin gets the base `where` unfiltered; non-admin gets `{ userId: actor.userId }` appended; a non-admin actor with no `userId` (misconfiguration) gets a where that matches nothing (`id: "__no_access__"`), never a silent fall-through to "see all".
- `findOwnedServer` / `findOwnedServerByHost` / `findOwnedServerByIdOrName` (ownership.ts:60-98) — admin sees any row; non-admin sees a row only if `server.userId === actor.userId`. All three return `null` (not a 403) on a foreign or missing server, so callers render a uniform 404 that doesn't leak existence to a probing non-admin.

**Non-obvious rule: admin-shared servers are invisible to non-admin broker actors.** `Server.userId = null` means "admin-shared, part of the existing panel-managed fleet" (schema.prisma:53-59, ownership.ts:1-16 doc comment). The ownership checks above test `server.userId && server.userId === actor.userId` — the `server.userId &&` guard means a null-owned server NEVER matches a non-admin actor, regardless of their `userId`. This is deliberate: the broker path (`POST /api/auth/register-from-project-pilot`, routes/auth.ts:280-423) provisions per-user resources for a new identity; it is not a grant of access to servers an admin already manages via `PANEL_TOKEN`. A non-admin actor's fleet is exactly the servers created under their own `userId` (see `install-relay`'s `userId: actor.isAdmin ? null : actor.userId`, routes/servers.ts:802).

**`requirePanelAuth` makes key management admin-only.** Mounted after `requireAuth` on the api-keys paths only (`/api/api-keys/*` and `/api/api-keys`, `backend/src/app.ts:103-105#"apiKeysRouter);"`), it 403s a request in two cases (`backend/src/middleware/auth.ts:259-266`): `authType` is `"api_key"` (a `dp_...` key can deploy, read servers, etc., but cannot list, create, or revoke API keys, not even a legacy admin key), or `isAdmin` is not `true`. The second check matters because a native GitHub OAuth `user_session` also has `authType: "session"`, but it is non-admin; the first check alone let such a user `POST` a key, and an `ApiKey` row without `userId` is a legacy admin key (shape 1 above), so any signed-in user could mint an admin credential. Past the gate the actor is the panel token (`authType: "panel"`) or a live `panel_session` admin session (`authType: "session"`), both `isAdmin: true`, or the unset-`PANEL_TOKEN` dev fallback. `routes/api-keys.ts` itself does no ownership filtering (`GET /` lists ALL keys, `DELETE /:id` deletes by bare id) and records the audit actor with `getActor`/`getActorUserId`; it relies entirely on `requirePanelAuth` restricting the route to admin actors.

## What breaks it

- Reading a route's own credential type instead of `getActorContext`'s `{ userId, isAdmin }` — any new ownership check must go through `lib/ownership.ts`, not re-derive `isAdmin`/`userId` from `authType` or the raw token.
- Dropping the `server.userId &&` guard in any of the three `findOwnedServer*` helpers — that is the only thing keeping admin-shared (`userId = null`) servers out of a non-admin actor's fleet.
- Mounting a new `/api/api-keys` route without `requirePanelAuth`, or relaxing it to check only `authType`: `routes/api-keys.ts` has no ownership filtering of its own and depends entirely on that gate to stay admin-only; `authType: "session"` alone does not mean admin.
- Treating `PANEL_TOKEN`-unset dev fallback (`isAdmin: true`, `backend/src/middleware/auth.ts:110-112`) as anything but a local-dev convenience; it never fires when `NODE_ENV === "production"` (`backend/src/middleware/auth.ts:106-109`) and must not be relied on as a security boundary elsewhere.
