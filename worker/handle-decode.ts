import { consumeDailyLimit, countExpressions, refundDailyLimit, reserveModelCall } from "./counts";
import { kstDay, secondsUntilKstMidnight, secondsUntilUtcMidnight, utcDay } from "./day";
import { DecodeFailedError, runDecode } from "./decode";
import { error, json, originAllowed } from "./http";
import { dailyIpHash, inputKeys, ipIdentity } from "./keys";
import { log } from "./log";
import { type ModelAdapter, createAdapter } from "./providers";
import type { DecodeResult } from "./schema";
import { type Direction, DIRECTIONS, detectDirection, looksLikeContactInfo, normalizeInput } from "./text";
import { verifyTurnstile } from "./turnstile";

export const MAX_INPUT_CHARS = 200;
const MAX_BODY_BYTES = 8 * 1024;
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;
const DEFAULT_DAILY_LIMIT = 30;
const DEFAULT_GLOBAL_DAILY_LIMIT = 400;

/** Whole numbers only; "0" is a real value (pause). Empty or invalid falls back to the default. */
export function parseLimit(value: string | undefined, fallback: number): number {
  const trimmed = (value ?? "").trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : fallback;
}

interface CachedEntry {
  v: 1;
  result: DecodeResult;
  provider: string;
  model: string;
  created_at: string;
}

export interface DecodeDeps {
  createAdapter: (env: Env) => ModelAdapter;
  verifyTurnstile: typeof verifyTurnstile;
  now: () => Date;
}

const defaultDeps: DecodeDeps = { createAdapter, verifyTurnstile, now: () => new Date() };

/**
 * POST /api/decode  { text, direction?: "auto" | "en-ko" | "ko-en", turnstileToken }
 *
 * 1. normalize → keys      2. KV cache → hit returns immediately
 * 3. misses only: kill switch (DAILY_LIMIT or GLOBAL_DAILY_LIMIT "0") → Turnstile →
 *    per-person limit (KST day) → global model-call cap (UTC day)
 * 4. model call (+1 retry)  5. KV put (30 days) + expression counts
 *
 * Counts go to the expressions in result.terms, at most once per person per KST day. On a hit
 * they are recorded after the response, and only when the Turnstile token verifies, so
 * scripted requests can't push entries into the public popular list.
 */
export async function handleDecode(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: DecodeDeps = defaultDeps,
): Promise<Response> {
  if (!originAllowed(request, env.ALLOWED_ORIGINS)) return error("forbidden_origin", "Origin not allowed", 403);

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return error("payload_too_large", "Request body too large", 413);
  let body: { text?: unknown; direction?: unknown; turnstileToken?: unknown };
  try {
    body = JSON.parse(raw);
  } catch {
    return error("invalid_json", "Body must be JSON", 400);
  }
  if (typeof body !== "object" || body === null) return error("invalid_json", "Body must be a JSON object", 400);

  const text = typeof body.text === "string" ? body.text.trim().replace(/\s+/g, " ") : "";
  if (!text) return error("invalid_input", "text is required", 400);
  if ([...text].length > MAX_INPUT_CHARS) {
    return error("invalid_input", `text must be at most ${MAX_INPUT_CHARS} characters`, 400);
  }
  const normalized = normalizeInput(text);
  if (!normalized) return error("invalid_input", "text has nothing to decode", 400);

  const requested = body.direction ?? "auto";
  if (requested !== "auto" && !DIRECTIONS.includes(requested as Direction)) {
    return error("invalid_input", 'direction must be "auto", "en-ko" or "ko-en"', 400);
  }
  const direction: Direction = requested === "auto" ? detectDirection(text) : (requested as Direction);

  const now = deps.now();
  const day = kstDay(now); // per-person limit, counts, dedupe
  const ip = request.headers.get("cf-connecting-ip");
  const person = ipIdentity(ip ?? "unknown");
  const { countKey, cacheKey } = await inputKeys(direction, normalized);
  const debug = env.DEBUG_META === "1";
  const started = Date.now();

  const recordCount = async (result: DecodeResult, cache: "hit" | "miss", turnstile: string) => {
    if (!env.IP_HASH_SECRET) throw new Error("IP_HASH_SECRET is not set");
    const c = await countExpressions(env.DB, {
      result,
      text,
      secret: env.IP_HASH_SECRET,
      ip: person,
      day,
      now: Math.floor(now.getTime() / 1000),
    });
    log("count", {
      key: countKey,
      cache,
      expressions: c.expressions,
      counted: c.counted,
      already_seen: c.skipped ? 0 : c.expressions - c.counted,
      ...(c.skipped && { skipped: c.skipped }),
      turnstile,
    });
  };

  // 2. Cache
  const cached = await env.CACHE.get<CachedEntry>(cacheKey, "json");
  if (cached) {
    ctx.waitUntil(
      (async () => {
        const human = await deps.verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip);
        if (human.ok) await recordCount(cached.result, "hit", human.reason);
        else log("count", { key: countKey, cache: "hit", counted: 0, turnstile: human.reason });
      })().catch((err) => log("count_error", { key: countKey, message: String(err) })),
    );
    log("decode", { key: countKey, direction, cache: "hit", ms: Date.now() - started });
    return json(
      { ...cached.result, cached: true, ...(debug && { meta: { provider: cached.provider, model: cached.model } }) },
      200,
      { "x-cache": "HIT" },
    );
  }

  // 3. Kill switch, Turnstile, per-person limit, global cap
  const limit = parseLimit(env.DAILY_LIMIT, DEFAULT_DAILY_LIMIT);
  const globalLimit = parseLimit(env.GLOBAL_DAILY_LIMIT, DEFAULT_GLOBAL_DAILY_LIMIT);
  if (limit === 0 || globalLimit === 0) {
    log("decode", { key: countKey, direction, cache: "miss", rejected: "paused" });
    return error("new_decodes_paused", "New decodes are paused; cached results are still served", 503);
  }
  const human = await deps.verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip);
  if (!human.ok) {
    log("decode", { key: countKey, direction, cache: "miss", rejected: "turnstile", turnstile: human.reason });
    return error("turnstile_failed", "Turnstile verification failed", 403);
  }
  if (!env.IP_HASH_SECRET) throw new Error("IP_HASH_SECRET is not set");
  const ipHash = await dailyIpHash(env.IP_HASH_SECRET, day, person);
  const used = await consumeDailyLimit(env.DB, day, ipHash);
  if (used > limit) {
    log("decode", { key: countKey, direction, cache: "miss", rejected: "daily_limit" });
    return error("daily_limit", `Daily limit of ${limit} new decodes reached`, 429, {
      "retry-after": String(secondsUntilKstMidnight(now)),
    });
  }
  const aiDay = utcDay(now); // Workers AI's free allocation resets at 00:00 UTC
  if (!(await reserveModelCall(env.DB, aiDay, globalLimit))) {
    await refundDailyLimit(env.DB, day, ipHash); // the cap isn't this person's fault
    log("decode", { key: countKey, direction, cache: "miss", rejected: "daily_cap" });
    return error("daily_cap_reached", `Today's cap of ${globalLimit} model calls is reached`, 503, {
      "retry-after": String(secondsUntilUtcMidnight(now)),
    });
  }

  // 4. Model. A retry is one more model call, so it needs its own slot under the cap.
  const adapter = deps.createAdapter(env);
  let run;
  try {
    const beforeRetry = () => reserveModelCall(env.DB, aiDay, globalLimit);
    run = await runDecode(adapter, text, direction, { key: countKey }, { beforeRetry });
  } catch (err) {
    const kind = err instanceof DecodeFailedError ? err.kind : "unavailable";
    log("decode", { key: countKey, direction, cache: "miss", failed: kind, ms: Date.now() - started });
    if (kind === "quota") return error("quota_exhausted", "Today's free model quota is used up", 503);
    if (kind === "rate_limited") return error("model_busy", "Model is busy, try again shortly", 503);
    if (kind === "daily_cap") {
      return error("daily_cap_reached", `Today's cap of ${globalLimit} model calls is reached`, 503, {
        "retry-after": String(secondsUntilUtcMidnight(now)),
      });
    }
    return error("decode_failed", "Could not decode this text", 502);
  }

  // 5. Cache + counts
  const result: DecodeResult = { direction, ...run.output };
  const entry: CachedEntry = {
    v: 1,
    result,
    provider: adapter.provider,
    model: adapter.model,
    created_at: now.toISOString(),
  };
  // Contact-like input (phone numbers, emails, handles) is shown but never stored (owner decision
  // 2026-10-19); countExpressions skips it too.
  if (!looksLikeContactInfo(text)) {
    ctx.waitUntil(
      // KV free plan: 1,000 writes/day. Past that the put fails; the user still gets the result.
      env.CACHE.put(cacheKey, JSON.stringify(entry), { expirationTtl: CACHE_TTL_SECONDS }).catch((err) =>
        log("store_error", { key: countKey, message: String(err) }),
      ),
    );
  }
  ctx.waitUntil(
    recordCount(result, "miss", human.reason).catch((err) => log("count_error", { key: countKey, message: String(err) })),
  );
  log("decode", {
    key: countKey,
    direction,
    cache: "miss",
    provider: adapter.provider,
    model: adapter.model,
    attempts: run.attempts,
    ms: Date.now() - started,
  });
  return json(
    {
      ...result,
      cached: false,
      ...(debug && { meta: { provider: adapter.provider, model: adapter.model, attempts: run.attempts, usage: run.usage } }),
    },
    200,
    { "x-cache": "MISS" },
  );
}
