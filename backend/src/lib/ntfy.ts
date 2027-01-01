/**
 * Publishes one message to the operator's ntfy topic (NTFY_URL, NTFY_TOPIC and
 * the optional NTFY_TOKEN, checked in config/index.ts).
 *
 * The message goes as JSON to NTFY_URL itself, so no text of it reaches a
 * header or the URL. The token goes only there: a redirect is not followed.
 * Nothing logged here holds the URL, the topic, the token or an error object
 * (fetch puts URL and header values into some of its error messages).
 */
import { config } from "../config/index.js";

const NTFY_TIMEOUT_MS = 5_000;

/** Without a URL or a topic nothing is sent. */
export function ntfyConfigured(): boolean {
  return Boolean(config.NTFY_URL && config.NTFY_TOPIC);
}

/** True when ntfy accepted the message (a 2xx answer). Never rejects. */
export async function publishNtfy(title: string, message: string): Promise<boolean> {
  try {
    const response = await fetch(config.NTFY_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.NTFY_TOKEN ? { authorization: `Bearer ${config.NTFY_TOKEN}` } : {}),
      },
      body: JSON.stringify({ topic: config.NTFY_TOPIC, title, message }),
      redirect: "manual",
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return true;
    console.error(`[alerts] ntfy did not accept a message: HTTP ${response.status}`);
  } catch (err) {
    const reason = (err as { name?: unknown } | null)?.name === "TimeoutError" ? "timed out" : "request failed";
    console.error(`[alerts] ntfy did not accept a message: ${reason}`);
  }
  return false;
}
