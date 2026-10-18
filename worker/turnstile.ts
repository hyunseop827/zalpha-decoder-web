const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface TurnstileResult {
  ok: boolean;
  /** "ok", "missing", "no_secret", "network", "http_<status>", or siteverify error codes (e.g. "timeout-or-duplicate"). */
  reason: string;
}

/** Server-side Turnstile check. Fails closed: no secret, no token, or any error means not ok. */
export async function verifyTurnstile(token: unknown, secret: string | undefined, ip: string | null): Promise<TurnstileResult> {
  if (!secret) return { ok: false, reason: "no_secret" };
  if (typeof token !== "string" || !token || token.length > 2048) return { ok: false, reason: "missing" };
  const body = new FormData();
  body.append("secret", secret);
  body.append("response", token);
  if (ip) body.append("remoteip", ip);
  try {
    const res = await fetch(SITEVERIFY_URL, { method: "POST", body });
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    const data = (await res.json()) as { success?: boolean; "error-codes"?: string[] };
    if (data.success === true) return { ok: true, reason: "ok" };
    return { ok: false, reason: data["error-codes"]?.join(",") || "rejected" };
  } catch {
    return { ok: false, reason: "network" };
  }
}
