const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** How long siteverify gets to answer (reply and body) before the check fails as "siteverify_timeout". */
export const SITEVERIFY_TIMEOUT_MS = 5_000;

export interface TurnstileResult {
  ok: boolean;
  /**
   * "ok", "missing", "no_secret", "network", "siteverify_timeout", "http_<status>",
   * "hostname_mismatch", "action_mismatch", or siteverify error codes (e.g. "timeout-or-duplicate",
   * which is about the token, not about siteverify being slow).
   */
  reason: string;
}

/** What a token must have been solved for. An empty `hostnames` skips the hostname check. */
export interface TurnstileExpected {
  hostnames: string[];
  action: string;
}

// Cloudflare's dummy secrets (always pass / always fail / already spent) for local development.
// Their siteverify replies carry a placeholder hostname and no action, so those aren't checked.
const TEST_SECRET = /^[123]x0{20,}AA$/;

/**
 * Server-side Turnstile check. Fails closed: no secret, no token, or any error means not ok, and
 * so does a siteverify that hasn't answered within `timeoutMs`, so a stalled Cloudflare endpoint
 * can't hold the request open. A token must also come from one of our hostnames (a token solved on
 * another page that loads our public site key is refused) and from the widget's "decode" action.
 */
export async function verifyTurnstile(
  token: unknown,
  secret: string | undefined,
  ip: string | null,
  expected: TurnstileExpected = { hostnames: [], action: "" },
  timeoutMs = SITEVERIFY_TIMEOUT_MS,
): Promise<TurnstileResult> {
  if (!secret) return { ok: false, reason: "no_secret" };
  if (typeof token !== "string" || !token || token.length > 2048) return { ok: false, reason: "missing" };
  const body = new FormData();
  body.append("secret", secret);
  body.append("response", token);
  if (ip) body.append("remoteip", ip);
  // Also covers reading the body: an aborted signal stops res.json() too.
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(SITEVERIFY_URL, { method: "POST", body, signal });
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    const data = (await res.json()) as { success?: boolean; "error-codes"?: string[]; hostname?: string; action?: string };
    if (data.success !== true) return { ok: false, reason: data["error-codes"]?.join(",") || "rejected" };
    if (!TEST_SECRET.test(secret)) {
      if (expected.hostnames.length && !expected.hostnames.includes(data.hostname ?? "")) {
        return { ok: false, reason: "hostname_mismatch" };
      }
      if (expected.action && data.action !== expected.action) return { ok: false, reason: "action_mismatch" };
    }
    return { ok: true, reason: "ok" };
  } catch {
    return { ok: false, reason: signal.aborted ? "siteverify_timeout" : "network" };
  }
}
