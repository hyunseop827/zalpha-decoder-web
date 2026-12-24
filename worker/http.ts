const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "cache-control": "no-store", ...headers },
  });
}

export type ErrorCode =
  | "not_found"
  | "method_not_allowed"
  | "forbidden_origin"
  | "payload_too_large"
  | "invalid_json"
  | "invalid_input"
  | "turnstile_failed"
  | "daily_limit"
  | "daily_cap_reached"
  | "new_decodes_paused"
  | "quota_exhausted"
  | "model_busy"
  | "model_unavailable"
  | "refused"
  | "decode_failed"
  | "storage_limit"
  | "internal";

/** Error body: `{ error: { code, message } }`. The frontend maps `code` to user-facing Korean text. */
export function error(code: ErrorCode, message: string, status: number, headers: Record<string, string> = {}): Response {
  return json({ error: { code, message } }, status, headers);
}

/**
 * The body as UTF-8 text, or null when it is over `maxBytes`. A Content-Length over the limit is
 * refused before anything is read; a body without one (or with a wrong one) is read only up to
 * the limit, so a huge upload never sits in memory.
 */
export async function readBodyLimited(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * True for the Workers Free plan's daily storage limits, which reset at 00:00 UTC (09:00 KST):
 * D1 "Your account has exceeded D1's free tier daily row read limit." (or row write; enforced
 * since 2026-09-01) and KV "KV get() limit exceeded for the day." (or put/delete/list).
 */
export function isStorageLimitError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /exceeded D1's free tier daily|limit exceeded for the day/i.test(message);
}

/** The entries of ALLOWED_ORIGINS, a comma-separated list. */
const originList = (allowed: string | undefined) => (allowed ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Hostnames of the ALLOWED_ORIGINS list ("https://a.example, https://b.example" → ["a.example", "b.example"]). */
export function allowedHostnames(allowed: string | undefined): string[] {
  return originList(allowed).flatMap((origin) => {
    try {
      return [new URL(origin).hostname];
    } catch {
      return [];
    }
  });
}

/** Browsers always send Origin on POST; when ALLOWED_ORIGINS is set, reject other sites. */
export function originAllowed(request: Request, allowed: string | undefined): boolean {
  const list = originList(allowed);
  const origin = request.headers.get("origin");
  return list.length === 0 || origin === null || list.includes(origin);
}

/**
 * The Origin header's hostname, for logs ("https://evil.example:8443" → "evil.example"). A
 * browser's opaque "null" stays "null"; anything else that isn't a URL is "invalid", so a forged
 * header never reaches the logs as sent.
 */
export function originHost(request: Request): string {
  const origin = request.headers.get("origin") ?? "";
  if (origin === "null") return "null";
  try {
    return new URL(origin).hostname.slice(0, 253) || "invalid";
  } catch {
    return "invalid";
  }
}
