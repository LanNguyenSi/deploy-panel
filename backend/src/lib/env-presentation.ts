/**
 * What the env routes (GET and PUT .../apps/:name/env in routes/apps.ts) show
 * of an app's .env. Both answers pass through presentEnvEntries.
 *
 * - A managed key (the app has a stored secret of that name) is never shown.
 * - A caller with an API key is shown no value at all.
 * - Every other caller sees the other values: an admin session, a user session
 *   on its own servers, PANEL_TOKEN, and development without PANEL_TOKEN,
 *   where no authType is set.
 *
 * Limits: the rule goes by the key name. A secret's value copied into another
 * key is an ordinary value there, and so is the line a deleted secret leaves in
 * the .env. Container logs and deploy output are not covered.
 */

export interface PresentedEnvEntry {
  key: string;
  value: string | null;
  sensitive: boolean;
  managed?: true;
  masked?: true;
}

const SENSITIVE_KEY_PATTERN = /(PASSWORD|PASSWD|PWD|SECRET|TOKEN|KEY|DSN|AUTH|CREDENTIAL|PRIVATE)/i;

/**
 * True for a caller that may learn nothing about a stored value: neither the
 * value nor, on a write, whether the value it sent equals it.
 */
export function valuesHiddenFrom(authType: string | undefined): boolean {
  return authType === "api_key";
}

export function presentEnvEntries(
  entries: { key: string; value: string }[],
  authType: string | undefined,
  managedKeys: ReadonlySet<string>,
): PresentedEnvEntry[] {
  const masked = valuesHiddenFrom(authType);
  return entries.map(({ key, value }) => {
    const managed = managedKeys.has(key);
    return {
      key,
      value: managed || masked ? null : value,
      sensitive: SENSITIVE_KEY_PATTERN.test(key),
      ...(managed ? { managed: true as const } : {}),
      ...(masked ? { masked: true as const } : {}),
    };
  });
}
