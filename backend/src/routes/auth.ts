import { Hono } from "hono";
import { z } from "zod";
import { validatedJson } from "../lib/validator.js";
import {
  config,
  hasGitHubOAuthConfigured,
} from "../config/index.js";
import { prisma } from "../lib/prisma.js";
import {
  clearPanelSessionCookie,
  clearUserSessionCookie,
  presentedPanelSession,
  presentedUserSession,
  refuseMissingPanelToken,
  secureSessionCookies,
} from "../middleware/auth.js";
import { safeCompare } from "../lib/panel-token.js";
import {
  buildPanelSessionCookie,
  createPanelSession,
  revokePanelSession,
  validatePanelSession,
} from "../lib/panel-session.js";
import {
  buildAuthorizationUrl,
  exchangeCodeForToken,
  fetchGitHubUser,
  generateOAuthState,
  GitHubAuthError,
  type OAuthConfig,
} from "../lib/github.js";
import { isAllowedGitHubLogin } from "../lib/github-login.js";
import { trimTrailingSlashes } from "../lib/origin.js";
import {
  buildUserSessionCookie,
  createSession,
  deleteSession,
  readUserSessionCookie,
} from "../lib/session.js";
import { cookieValues, oauthStateCookieName } from "../lib/session-cookie-names.js";
import {
  checkLoginBlocked,
  loginClientKey,
  recordLoginFailure,
} from "../lib/login-rate-limit.js";
import { audit } from "../lib/audit.js";

export const authRouter = new Hono();

const loginSchema = z.object({
  token: z.string().min(1).max(1024),
});

// POST /api/auth/login: trade the PANEL_TOKEN for an admin session cookie (a
// random token held in the server's in-memory store, never the PANEL_TOKEN
// itself). Failed attempts are counted per client key; a key over the limit
// gets 429 before any token comparison.
authRouter.post("/login", validatedJson(loginSchema), async (c) => {
  const { token } = c.req.valid("json");

  const clientKey = loginClientKey(c);
  const limit = checkLoginBlocked(clientKey);
  if (limit.blocked) {
    c.header("Retry-After", String(limit.retryAfterSec));
    return c.json(
      { error: "rate_limited", message: "too many failed login attempts; retry later" },
      429,
    );
  }

  if (!config.PANEL_TOKEN || !safeCompare(token, config.PANEL_TOKEN)) {
    recordLoginFailure(clientKey);
    return c.json({ error: "unauthorized", message: "Invalid token" }, 401);
  }

  // A login from a browser that still holds a live session replaces it.
  const previous = presentedPanelSession(c.req.header("Cookie"));
  if (previous !== null) revokePanelSession(previous);

  c.header(
    "Set-Cookie",
    buildPanelSessionCookie(createPanelSession(), secureSessionCookies()),
  );

  return c.json({ success: true });
});

// POST /api/auth/logout: revoke the presented admin session and user session
// and clear both session cookies (panel + user). Reachable without auth: it
// only revokes what the caller presents. A missing, malformed or already
// revoked cookie, or a DB error, is logged at most and never turns logout
// into a failure.
authRouter.post("/logout", async (c) => {
  try {
    const panelSession = presentedPanelSession(c.req.header("Cookie"));
    if (panelSession !== null) revokePanelSession(panelSession);
    const rawSession = readUserSessionCookie(c.req.header("Cookie"), secureSessionCookies());
    if (rawSession) await deleteSession(rawSession);
  } catch (err) {
    console.error("Logout session revoke failed:", (err as Error).message);
  }
  c.header("Set-Cookie", clearPanelSessionCookie(), { append: true });
  c.header("Set-Cookie", clearUserSessionCookie(), { append: true });
  return c.json({ success: true });
});

// GET /api/auth/github/config — public probe so the frontend can conditionally
// render the "Sign in with GitHub" button without attempting the redirect
// and getting a 503.
authRouter.get("/github/config", (c) => {
  return c.json({ configured: hasGitHubOAuthConfigured });
});

// ── Native GitHub OAuth login ────────────────────────────────────────────────
//
// The only way from a GitHub identity to a session: the callback exchanges the
// code with this app's own client secret. No route takes a GitHub token from
// the caller.
// GET /api/auth/github/start   → state cookie + 302 to github.com authorize
// GET /api/auth/github/callback → exchange code, verify user, create session,
//                                 set user_session cookie, redirect to /
// If ALLOWED_GITHUB_LOGINS is set, unknown logins are refused at callback.

// A `__Host-` name is stored, and cleared, only with Secure and Path=/, so the
// set and the clear take their attributes from this one place.
function oauthStateCookie(value: string, maxAge: number): string {
  const secure = secureSessionCookies();
  return `${oauthStateCookieName(secure)}=${value}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Path=/${secure ? "; Secure" : ""}`;
}

function oauthRedirectUri(): string {
  return `${trimTrailingSlashes(config.BACKEND_URL)}/api/auth/github/callback`;
}

function buildOAuthConfig(): OAuthConfig | null {
  if (!hasGitHubOAuthConfigured) return null;
  return {
    clientId: config.GITHUB_CLIENT_ID,
    clientSecret: config.GITHUB_CLIENT_SECRET,
    redirectUri: oauthRedirectUri(),
  };
}

authRouter.get("/github/start", (c) => {
  const cfg = buildOAuthConfig();
  if (!cfg) {
    return c.json(
      { error: "not_configured", message: "GitHub OAuth is not configured on this instance" },
      503,
    );
  }

  const state = generateOAuthState();
  c.header("Set-Cookie", oauthStateCookie(state, 600));

  return c.redirect(buildAuthorizationUrl(cfg, state));
});

authRouter.get("/github/callback", async (c) => {
  const cfg = buildOAuthConfig();
  const clearState = oauthStateCookie("", 0);

  if (!cfg) {
    c.header("Set-Cookie", clearState);
    return c.redirect(`${trimTrailingSlashes(config.FRONTEND_URL)}/login?error=not_configured`);
  }

  const code = c.req.query("code");
  const state = c.req.query("state");
  const [storedState] = cookieValues(c.req.header("Cookie"), oauthStateCookieName(secureSessionCookies()));

  // Always clear the transient state cookie regardless of outcome.
  c.header("Set-Cookie", clearState, { append: true });

  if (!code) {
    return c.redirect(`${trimTrailingSlashes(config.FRONTEND_URL)}/login?error=missing_code`);
  }
  if (!state || !storedState || state !== storedState) {
    return c.redirect(`${trimTrailingSlashes(config.FRONTEND_URL)}/login?error=state_mismatch`);
  }

  let tokenResponse;
  let githubUser;
  try {
    tokenResponse = await exchangeCodeForToken(cfg, code);
    githubUser = await fetchGitHubUser(tokenResponse.access_token);
  } catch (err) {
    const reason = err instanceof GitHubAuthError ? "oauth_failed" : "upstream_unavailable";
    console.error("OAuth callback failed:", (err as Error).message);
    return c.redirect(`${trimTrailingSlashes(config.FRONTEND_URL)}/login?error=${reason}`);
  }

  // Apply the allowlist guard. Without this, any GitHub user could reach
  // deploy-panel's OAuth flow and provision an account; per-user isolation
  // contains them to an empty view but the allowlist still applies as
  // product policy. GitHub logins are case-insensitive, so the guard
  // compares the login and the entries normalised (isAllowedGitHubLogin,
  // lib/github-login.ts): an entry "alice" admits the GitHub login
  // "Alice".
  if (!isAllowedGitHubLogin(githubUser.login)) {
    return c.redirect(`${trimTrailingSlashes(config.FRONTEND_URL)}/login?error=forbidden_github_login`);
  }

  const githubId = String(githubUser.id);
  const githubEmail = githubUser.email?.toLowerCase() ?? null;

  const user = await prisma.user.upsert({
    where: { githubId },
    create: {
      githubId,
      githubLogin: githubUser.login,
      email: githubEmail,
      avatarUrl: githubUser.avatar_url,
    },
    update: {
      githubLogin: githubUser.login,
      email: githubEmail ?? undefined,
      avatarUrl: githubUser.avatar_url,
    },
  });

  const { token } = await createSession(user.id);
  c.header("Set-Cookie", buildUserSessionCookie(token, secureSessionCookies()), { append: true });

  void audit(
    "user.login",
    `github/${githubUser.login}`,
    "source: native-oauth",
    `user:${githubUser.login}`,
    user.id,
  );

  // A FRONTEND_URL configured with a trailing slash lands on the origin
  // without one; an empty FRONTEND_URL keeps today's empty-Location redirect.
  return c.redirect(trimTrailingSlashes(config.FRONTEND_URL));
});

// GET /api/auth/check: check if authenticated. Shares the failure budget of
// /login: a blocked client key gets 429 before any comparison, and every
// failed presentation (Bearer, then panel_session cookie) records one
// failure, also when the other one succeeds. A panel_session cookie counts as
// presented correctly only when it is a live admin session (the raw
// PANEL_TOKEN is not); a failed one is cleared, so a stale cookie (a session
// dropped by a restart, logout or expiry) stops costing attempts. A user_session cookie is not evaluated here (neither accepted nor
// counted), so it is cleared only on the 429, like every carried cookie.
authRouter.get("/check", async (c) => {
  const token = config.PANEL_TOKEN;
  // No token configured: answered as requireAuth does.
  if (!token) return refuseMissingPanelToken(c) ?? c.json({ authenticated: true });

  const clientKey = loginClientKey(c);
  const panelCookie = presentedPanelSession(c.req.header("Cookie"));
  const limit = checkLoginBlocked(clientKey);
  if (limit.blocked) {
    if (panelCookie !== null) c.header("Set-Cookie", clearPanelSessionCookie(), { append: true });
    if (presentedUserSession(c.req.header("Cookie")).carried) {
      c.header("Set-Cookie", clearUserSessionCookie(), { append: true });
    }
    c.header("Retry-After", String(limit.retryAfterSec));
    return c.json(
      { error: "rate_limited", message: "too many failed authentication attempts; retry later" },
      429,
    );
  }

  const auth = c.req.header("Authorization");
  if (auth?.startsWith("Bearer ")) {
    if (safeCompare(auth.slice(7), token)) return c.json({ authenticated: true });
    recordLoginFailure(clientKey);
  }

  if (panelCookie !== null) {
    if (validatePanelSession(panelCookie)) return c.json({ authenticated: true });
    recordLoginFailure(clientKey);
    c.header("Set-Cookie", clearPanelSessionCookie(), { append: true });
  }

  return c.json({ authenticated: false }, 401);
});
