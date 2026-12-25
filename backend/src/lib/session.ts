/**
 * User-session service for the native GitHub OAuth login flow.
 *
 * Sessions are rows in the `sessions` table keyed by sha256(rawToken).
 * The raw token lives only in the browser's `user_session` cookie
 * (`__Host-user_session` in production, lib/session-cookie-names.ts); the
 * DB never stores it plaintext. 30-day TTL.
 *
 * Distinct from the `panel_session` admin cookie (lib/panel-session.ts),
 * which carries a random admin session token held in memory and is not bound
 * to a User row.
 */
import { randomBytes, createHash } from "node:crypto";
import { prisma } from "./prisma.js";
import { cookieValues, sessionCookieNames } from "./session-cookie-names.js";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createSession(userId: string): Promise<{
  token: string;
  expiresAt: Date;
}> {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await prisma.session.create({
    data: { tokenHash, userId, expiresAt },
  });

  return { token, expiresAt };
}

/**
 * Look up a session by its raw cookie value. Returns the associated
 * userId when the session is present and unexpired; null otherwise.
 * The cookie is SHA-256 hashed before the DB lookup so the raw token
 * never appears in a direct string compare (index lookup is not
 * constant-time, but the hash-equality discipline removes the
 * known-plaintext side channel).
 */
export async function validateSession(rawToken: string): Promise<string | null> {
  if (!rawToken) return null;
  const tokenHash = hashSessionToken(rawToken);
  const session = await prisma.session.findUnique({ where: { tokenHash } });
  if (!session) return null;
  if (session.expiresAt < new Date()) return null;
  return session.userId;
}

export async function deleteSession(rawToken: string): Promise<void> {
  if (!rawToken) return;
  const tokenHash = hashSessionToken(rawToken);
  await prisma.session.deleteMany({ where: { tokenHash } });
}

/**
 * Build a Set-Cookie header value for the user session. Lax SameSite is
 * required so the cookie survives the cross-site navigation back from
 * github.com after OAuth.
 */
export function buildUserSessionCookie(token: string, secure: boolean): string {
  const parts = [
    `${sessionCookieNames(secure).user}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    "Path=/",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearUserSessionCookie(secure: boolean): string {
  return `${sessionCookieNames(secure).user}=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/${secure ? "; Secure" : ""}`;
}

export function readUserSessionCookie(cookieHeader: string | undefined | null, secure: boolean): string | null {
  // An empty value is no session cookie: the next one of that name counts.
  const value = cookieValues(cookieHeader, sessionCookieNames(secure).user).find((v) => v !== "");
  return value === undefined ? null : decodeURIComponent(value);
}
