import { relayRequest, RelayError, envUnreadableRelayMessage } from "./relay.js";
import { RELAY_ENV_MAX_BYTES } from "./relay-body.js";
import { listAppSecretKeys, listUndecryptableAppSecretKeys } from "./app-secrets.js";
import { relayAppPath, InvalidAppNameError } from "./relay-path.js";

/**
 * Shared "is this required key actually resolved" decision, used by both
 * the read-only preflight gate below and the deploy-time provisioning gate
 * (lib/provision-secrets.ts). A key resolves if its map entry is present
 * and non-blank; a merely-whitespace value counts as unset, matching the
 * real incident (an interpolated `${VAR}` that resolves to an empty
 * string, not a missing key).
 */
export function computeMissingRequiredKeys(
  requiredKeys: string[],
  resolved: Map<string, string>,
): string[] {
  return requiredKeys.filter((key) => !resolved.get(key)?.trim());
}

type PreflightCheck = { name: string; passed: boolean; message: string };

export interface RequiredEnvCheck {
  requiredKeys: string[];
  missing: string[];
  /**
   * A `{ name, passed, message }` check in the same shape as the relay's own
   * preflight checks, ready to append to that array. Null when the app has
   * no requiredEnvKeys declared, unless the relay refuses to read its .env
   * (see `unreadableEnvCheck`): no synthetic "passed" check nobody asked for.
   */
  check: PreflightCheck | null;
  /**
   * A failing `app-secrets` check naming the stored secrets that do not
   * decrypt, with or without required keys: a deploy has to decrypt every one
   * of them. Null when the app stores none or all of them decrypt.
   */
  secretsCheck: PreflightCheck | null;
}

/**
 * Read-only resolution for the preflight endpoints (GET/POST — never writes
 * anything). A panel-stored secret's mere PRESENCE counts as resolved:
 * setAppSecret rejects empty values at write time, so presence already
 * guarantees non-blank without this code ever touching the plaintext. A key
 * not stored as a panel secret is resolved from the relay's current .env
 * contents instead — the same file the deploy-time provisioning step would
 * leave untouched for that key. Whether the stored secrets still decrypt is a
 * verdict of its own (`secretsCheck`); this code sees only key names.
 */
export async function evaluateRequiredEnv(opts: {
  serverId: string;
  appId: string;
  appName: string;
  requiredKeys: string[];
}): Promise<RequiredEnvCheck> {
  const { serverId, appId, appName, requiredKeys } = opts;
  const secretsCheck = await undecryptableSecretsCheck(appId);
  if (requiredKeys.length === 0) {
    return { requiredKeys, missing: [], check: await unreadableEnvCheck(serverId, appName), secretsCheck };
  }

  const secretKeys = await listAppSecretKeys(appId);
  const resolved = new Map<string, string>();
  // Sentinel non-empty marker — presence is all that matters here; the real
  // value is never seen by this resolution.
  for (const key of secretKeys) resolved.set(key, "<panel-managed-secret>");

  try {
    const current = await readRelayEnv(serverId, appName);
    for (const entry of current.entries ?? []) {
      if (!resolved.has(entry.key)) resolved.set(entry.key, entry.value);
    }
  } catch (err) {
    // A refused app name (relay-path.ts) never reached the relay. Fail the
    // check rather than throw: this gate is advisory on top of the relay's own
    // preflight, and an unvalidated name is exactly the state it exists to
    // catch. `missing` stays empty (nothing was confirmed to resolve empty).
    if (err instanceof InvalidAppNameError) {
      const check = { name: "required-env", passed: false, message: err.message };
      return { requiredKeys, missing: [], check, secretsCheck };
    }
    if (!(err instanceof RelayError)) throw err;
    // A relay 409 says the app's .env file is unreadable on the relay (e.g.
    // a symlink), so nothing could be read: claim neither "resolved" nor
    // "missing" for any key. Fail the check with the relay's message;
    // `missing` stays empty because it lists keys CONFIRMED to resolve
    // empty, and nothing here was confirmed.
    const unreadable = envUnreadableRelayMessage(err);
    if (unreadable) {
      const check = { name: "required-env", passed: false, message: unreadable };
      return { requiredKeys, missing: [], check, secretsCheck };
    }
    // Relay unreachable / app not yet deployed / no .env yet — degrade to
    // "resolved from panel secrets only" rather than throwing. The relay's
    // own preflight check already surfaces connectivity failures; this gate
    // only adds the required-key signal on top.
  }

  const missing = computeMissingRequiredKeys(requiredKeys, resolved);
  const check = {
    name: "required-env",
    passed: missing.length === 0,
    message:
      missing.length === 0
        ? `All ${requiredKeys.length} required env key(s) resolve`
        : `Missing required env key(s): ${missing.join(", ")}`,
  };
  return { requiredKeys, missing, check, secretsCheck };
}

/** The `app-secrets` check, or null when there is nothing to report. */
async function undecryptableSecretsCheck(appId: string): Promise<PreflightCheck | null> {
  const keys = await listUndecryptableAppSecretKeys(appId);
  if (keys.length === 0) return null;
  return {
    name: "app-secrets",
    passed: false,
    message:
      `Cannot decrypt stored secret(s): ${keys.join(", ")}. Restore the APP_SECRETS_KEY they were stored under, ` +
      `or set each value again (production needs APP_SECRETS_KEY to be set).`,
  };
}

/**
 * Without a request actor, like the deploy's own read of the file, so the
 * connect-time guard treats preflight and deploy alike.
 */
function readRelayEnv(serverId: string, appName: string) {
  return relayRequest<{ entries?: Array<{ key: string; value: string }> }>({
    serverId,
    path: relayAppPath(appName, "/env"),
    method: "GET",
    maxResponseBytes: RELAY_ENV_MAX_BYTES,
  });
}

/**
 * The one thing preflight has to say about an app without required keys: a
 * deploy reads the app's .env in any case (lib/provision-secrets.ts) and is
 * blocked when the relay refuses the file with a 409. Any other failure of the
 * read is no verdict on the file, so it adds nothing and never fails the
 * preflight answer.
 */
async function unreadableEnvCheck(serverId: string, appName: string): Promise<RequiredEnvCheck["check"]> {
  try {
    await readRelayEnv(serverId, appName);
    return null;
  } catch (err) {
    const unreadable = err instanceof RelayError ? envUnreadableRelayMessage(err) : null;
    return unreadable ? { name: "required-env", passed: false, message: unreadable } : null;
  }
}
