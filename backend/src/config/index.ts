import { z } from "zod";
import { urlV3 } from "../lib/zod-url.js";
import { trimTrailingSlashes } from "../lib/origin.js";

/** Comma-separated server ids as a trimmed list without empty entries; unset or empty = none. */
const serverIdList = z
  .string()
  .default("")
  .transform((v) =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

const configSchema = z.object({
  PORT: z.coerce.number().default(3001),
  // Reserved: nothing reads it today (GitHub sessions are random tokens
  // stored hashed in the DB, the admin cookie carries a random session token held in memory). Startup
  // no longer requires it; an empty value counts as unset (compose forwards
  // an unset host variable as ""), and a non-empty value still needs 16+
  // characters so a future signing use cannot start from a weak secret.
  SESSION_SECRET: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().min(16).optional(),
  ),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  FRONTEND_URL: z.string().default("http://localhost:3000"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  // Admin credential (UI login token + Bearer). Unset is allowed: every
  // authenticated route then answers 500 in production. The production minimum
  // length is checked below the parse, so a short value still starts elsewhere.
  PANEL_TOKEN: z.string().min(1).optional(),
  // Comma-separated GitHub logins that may use the panel as a user: it gates
  // the OAuth callback (routes/auth.ts), their sessions and user-bound API
  // keys (middleware/auth.ts) and scheduled deploys on their servers
  // (lib/scheduler.ts). Read once, at startup. Empty/unset = any verified
  // GitHub user (back-compat) in development and test only; production
  // refuses to start with an empty allowlist (see the guard below the
  // parse). PANEL_TOKEN and the admin session are not subject to the list.
  ALLOWED_GITHUB_LOGINS: z.string().default(""),
  // Native GitHub OAuth App for the GitHub sign-in (routes/auth.ts): the
  // callback exchanges its code with these credentials for the user's
  // token. Both empty = OAuth unavailable; /api/auth/github/*
  // routes return 503 in that case so the frontend can hide the button.
  GITHUB_CLIENT_ID: z.string().default(""),
  GITHUB_CLIENT_SECRET: z.string().default(""),
  // Absolute URL at which the OAuth callback will receive GitHub's
  // redirect. Required when OAuth is configured.
  BACKEND_URL: urlV3().default("http://localhost:3001"),
  // Key material for encrypting per-app secrets at rest (see
  // lib/secret-crypto.ts). Optional in development (falls back to an
  // insecure fixed key with a console warning) so `make dev` keeps working
  // out of the box; required in production — storing/decrypting an
  // AppSecret without it throws rather than silently using a weak default.
  // Deliberately independent from SESSION_SECRET so routine session-secret
  // rotation doesn't brick every stored app secret.
  APP_SECRETS_KEY: z.string().min(16).optional(),
  // The ntfy server, topic and optional access token of the alerts
  // (lib/ntfy.ts). Empty counts as unset (compose forwards an unset host
  // variable as ""); without URL or topic nothing is sent. Checked below the
  // parse, so that no message holds a value.
  NTFY_URL: z.string().default(""),
  NTFY_TOPIC: z.string().default(""),
  NTFY_TOKEN: z.string().default(""),
  // Comma-separated server ids whose stored relayUrl/host a non-admin owner may
  // make the panel connect to even when it resolves to a private address (a
  // relay on the panel's own Docker network, reached as http://agent-relay:8222).
  // Parsed to a trimmed list without empty entries; unset or empty = none.
  // Applies only where a stored row is used, never when a target is written.
  TRUSTED_RELAY_SERVER_IDS: serverIdList,
  // Comma-separated server ids that alert although they have an owner
  // (lib/alerts.ts). Unset or empty = only servers without an owner alert.
  ALERT_SERVER_IDS: serverIdList,
});

const result = configSchema.safeParse(process.env);
if (!result.success) {
  console.error("Invalid config:", result.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = result.data;

/**
 * Parsed allowlist. Single parse, shared by the production guard below and
 * every caller. Empty array means "no allowlist enforced": callers treat
 * that as "accept any verified login". In production an empty array is
 * refused at startup instead (guard below), so this back-compat meaning only
 * applies to development and test.
 */
export const allowedGitHubLogins: string[] = [
  ...new Set(
    config.ALLOWED_GITHUB_LOGINS.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  ),
];

// Fail closed in production: an empty allowlist (unset, empty, or only
// spaces and commas) would let any verified GitHub account sign in through
// the OAuth callback, so a production backend refuses to start without at
// least one login. A PANEL_TOKEN-only panel is not exempt: the guard does
// not look at whether OAuth is configured, so such a panel must still name
// one login the operator controls.
if (config.NODE_ENV === "production" && allowedGitHubLogins.length === 0) {
  console.error(
    "Invalid config: ALLOWED_GITHUB_LOGINS must list at least one GitHub login when NODE_ENV=production " +
      "(unset, empty, or only spaces and commas all count as empty); set it to the logins to admit, " +
      "or one login you control on a PANEL_TOKEN-only panel",
  );
  process.exit(1);
}

// Fail closed in production on an admin token short enough to be guessed. An
// unset token is left alone. The message never holds the value.
const PANEL_TOKEN_MIN_LENGTH = 32;
if (
  config.NODE_ENV === "production" &&
  config.PANEL_TOKEN !== undefined &&
  config.PANEL_TOKEN.length < PANEL_TOKEN_MIN_LENGTH
) {
  console.error(
    `Invalid config: PANEL_TOKEN must be at least ${PANEL_TOKEN_MIN_LENGTH} characters when NODE_ENV=production; ` +
      "generate one with `openssl rand -hex 32`",
  );
  process.exit(1);
}

// A set NTFY_URL or NTFY_TOKEN must be usable. The messages name the variable
// and never hold its value.
const ntfyUrl = URL.canParse(config.NTFY_URL) ? new URL(config.NTFY_URL) : null;
if (
  config.NTFY_URL !== "" &&
  (!ntfyUrl || !["http:", "https:"].includes(ntfyUrl.protocol) || ntfyUrl.username || ntfyUrl.password)
) {
  console.error(
    "Invalid config: NTFY_URL must be an http or https URL without a user name or password; " +
      "an access token goes into NTFY_TOKEN",
  );
  process.exit(1);
}
// ntfy's own topic pattern: anything else is refused by the server on every message.
if (config.NTFY_TOPIC !== "" && !/^[-_A-Za-z0-9]{1,64}$/.test(config.NTFY_TOPIC)) {
  console.error("Invalid config: NTFY_TOPIC must be 1 to 64 letters, digits, hyphens or underscores");
  process.exit(1);
}
// fetch quotes a header value it refuses in its error message, so such a token stops here.
if (config.NTFY_TOKEN !== "" && !/^[\x21-\x7e]+$/.test(config.NTFY_TOKEN)) {
  console.error("Invalid config: NTFY_TOKEN must hold only visible ASCII characters, without spaces");
  process.exit(1);
}
if (config.NODE_ENV === "production" && config.NTFY_TOKEN !== "" && ntfyUrl?.protocol === "http:") {
  console.error(
    "Invalid config: NTFY_URL must be an https URL when NTFY_TOKEN is set and NODE_ENV=production; " +
      "over plain http the token would cross the network unencrypted",
  );
  process.exit(1);
}

// Fail closed in production with OAuth configured: the OAuth callback sends
// `${BACKEND_URL}/api/auth/github/callback` to GitHub as the redirect_uri
// (routes/auth.ts), so a localhost BACKEND_URL on a production panel makes
// every login end on GitHub's redirect_uri_mismatch page while health checks
// stay green. Only checked when BOTH OAuth vars are non-empty (empty =
// OAuth disabled, the routes answer 503 and no redirect is ever produced);
// development and test keep the localhost default, and production without
// OAuth is unaffected.
if (
  config.NODE_ENV === "production" &&
  config.GITHUB_CLIENT_ID.length > 0 &&
  config.GITHUB_CLIENT_SECRET.length > 0
) {
  const backendHost = new URL(config.BACKEND_URL).hostname;
  if (backendHost === "localhost" || backendHost === "127.0.0.1" || backendHost === "[::1]") {
    console.error(
      "Invalid config: BACKEND_URL must be the public backend origin when NODE_ENV=production " +
        `with GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET set; it is "${config.BACKEND_URL}", ` +
        `so GitHub would be sent redirect_uri "${trimTrailingSlashes(config.BACKEND_URL)}/api/auth/github/callback" ` +
        "and every login would fail with redirect_uri_mismatch; set BACKEND_URL to the public origin " +
        "registered on the GitHub OAuth App",
    );
    process.exit(1);
  }
}

export const hasGitHubOAuthConfigured =
  config.GITHUB_CLIENT_ID.length > 0 && config.GITHUB_CLIENT_SECRET.length > 0;
