import { consumeDailyLimit, incrementCounts } from "./counts";
import { DecodeFailedError, runDecode } from "./decode";
import { error, json, originAllowed } from "./http";
import { dailyIpHash, inputKeys } from "./keys";
import { log } from "./log";
import { type ModelAdapter, createAdapter } from "./providers";
import type { DecodeResult } from "./schema";
import { type Direction, DIRECTIONS, detectDirection, looksLikeContactInfo, normalizeInput, utcDay } from "./text";
import { verifyTurnstile } from "./turnstile";

export const MAX_INPUT_CHARS = 200;
const MAX_BODY_BYTES = 8 * 1024;
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;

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
 * 3. Turnstile + daily limit (misses only)
 * 4. model call (+1 retry)  5. KV put (30 days) + counts
 *
 * Counts on a hit are recorded after the response, and only when the Turnstile token
 * verifies, so scripted requests can't push entries into the public popular list.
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
  const day = utcDay(now);
  const ip = request.headers.get("cf-connecting-ip");
  const { countKey, cacheKey } = await inputKeys(direction, normalized);
  const debug = env.DEBUG_META === "1";
  const started = Date.now();

  const recordCount = (result: DecodeResult) =>
    incrementCounts(env.DB, {
      key: countKey,
      direction,
      display: text,
      listable: result.caution === "" && !looksLikeContactInfo(text),
      day,
      now: Math.floor(now.getTime() / 1000),
    });

  // 2. Cache
  const cached = await env.CACHE.get<CachedEntry>(cacheKey, "json");
  if (cached) {
    ctx.waitUntil(
      (async () => {
        const human = await deps.verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip);
        if (human.ok) await recordCount(cached.result);
        log("count", { key: countKey, cache: "hit", counted: human.ok, turnstile: human.reason });
      })().catch((err) => log("count_error", { key: countKey, message: String(err) })),
    );
    log("decode", { key: countKey, direction, cache: "hit", ms: Date.now() - started });
    return json(
      { ...cached.result, cached: true, ...(debug && { meta: { provider: cached.provider, model: cached.model } }) },
      200,
      { "x-cache": "HIT" },
    );
  }

  // 3. Turnstile + daily limit
  const human = await deps.verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip);
  if (!human.ok) {
    log("decode", { key: countKey, direction, cache: "miss", rejected: "turnstile", turnstile: human.reason });
    return error("turnstile_failed", "Turnstile verification failed", 403);
  }
  if (!env.IP_HASH_SECRET) throw new Error("IP_HASH_SECRET is not set");
  const ipHash = await dailyIpHash(env.IP_HASH_SECRET, day, ip ?? "unknown");
  const used = await consumeDailyLimit(env.DB, day, ipHash);
  const limit = Number(env.DAILY_LIMIT) || 30;
  if (used > limit) {
    log("decode", { key: countKey, direction, cache: "miss", rejected: "daily_limit" });
    return error("daily_limit", `Daily limit of ${limit} new decodes reached`, 429, {
      "retry-after": String(secondsUntilUtcMidnight(now)),
    });
  }

  // 4. Model
  const adapter = deps.createAdapter(env);
  let run;
  try {
    run = await runDecode(adapter, text, direction, { key: countKey });
  } catch (err) {
    const kind = err instanceof DecodeFailedError ? err.kind : "unavailable";
    log("decode", { key: countKey, direction, cache: "miss", failed: kind, ms: Date.now() - started });
    if (kind === "quota") return error("quota_exhausted", "Today's free model quota is used up", 503);
    if (kind === "rate_limited") return error("model_busy", "Model is busy, try again shortly", 503);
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
  ctx.waitUntil(
    Promise.all([
      // KV free plan: 1,000 writes/day. Past that the put fails; the user still gets the result.
      env.CACHE.put(cacheKey, JSON.stringify(entry), { expirationTtl: CACHE_TTL_SECONDS }),
      recordCount(result),
    ]).catch((err) => log("store_error", { key: countKey, message: String(err) })),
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

function secondsUntilUtcMidnight(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}
