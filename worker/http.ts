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
  | "decode_failed"
  | "internal";

/** Error body: `{ error: { code, message } }`. The frontend maps `code` to user-facing Korean text. */
export function error(code: ErrorCode, message: string, status: number, headers: Record<string, string> = {}): Response {
  return json({ error: { code, message } }, status, headers);
}

/** Browsers always send Origin on POST; when ALLOWED_ORIGINS is set, reject other sites. */
export function originAllowed(request: Request, allowed: string | undefined): boolean {
  const list = (allowed ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = request.headers.get("origin");
  return list.length === 0 || origin === null || list.includes(origin);
}
