import { consumeDailyLimit, countExpressions, refundDailyLimit, reserveModelCall, reservePaidCall } from "./counts";
import { kstDay, secondsUntilKstMidnight, secondsUntilUtcMidnight, utcDay } from "./day";
import { DecodeFailedError, type DecodeRun, runDecode } from "./decode";
import { allowedHostnames, error, isStorageLimitError, json, originAllowed, readBodyLimited } from "./http";
import { dailyIpHash, inputKeys, ipIdentity } from "./keys";
import { log } from "./log";
import { type ModelAdapter, anthropicKey, createAdapter, createFallbackAdapter } from "./providers";
import type { DecodeResult } from "./schema";
import { type Direction, DIRECTIONS, detectDirection, looksLikeContactInfo, normalizeInput } from "./text";
import { verifyTurnstile } from "./turnstile";

export const MAX_INPUT_CHARS = 200;
const MAX_BODY_BYTES = 8 * 1024;
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;
const DEFAULT_DAILY_LIMIT = 30;
const DEFAULT_GLOBAL_DAILY_LIMIT = 400;
// Paid calls cost money, so a missing or invalid PAID_DAILY_LIMIT means none (wrangler.jsonc sets 100).
const DEFAULT_PAID_DAILY_LIMIT = 0;

/** DAILY_LIMIT (per person), GLOBAL_DAILY_LIMIT (free model) and PAID_DAILY_LIMIT, parsed. */
export function dailyCaps(env: Env) {
  return {
    limit: parseLimit(env.DAILY_LIMIT, DEFAULT_DAILY_LIMIT),
    globalLimit: parseLimit(env.GLOBAL_DAILY_LIMIT, DEFAULT_GLOBAL_DAILY_LIMIT),
    paidLimit: parseLimit(env.PAID_DAILY_LIMIT, DEFAULT_PAID_DAILY_LIMIT),
  };
}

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
  /** Primary model (MODEL_PROVIDER). */
  createAdapter: (env: Env) => ModelAdapter;
  /** Paid overflow model. Only called once the overflow is on and a paid slot is reserved. */
  createFallbackAdapter: (env: Env) => ModelAdapter;
  verifyTurnstile: typeof verifyTurnstile;
  now: () => Date;
}

const defaultDeps: DecodeDeps = { createAdapter, createFallbackAdapter, verifyTurnstile, now: () => new Date() };

type FailureKind = DecodeFailedError["kind"];

/**
 * Why the paid overflow model was called: the free cap was full (or stopped the retry), the free
 * quota was used up, or both free attempts failed.
 */
type FallbackReason = "free_cap" | "free_quota" | "free_failed";

/** Why the paid overflow is off on this deployment (decode log `paid`, except "primary"). */
type OverflowOff = "primary" | "off" | "no_key" | "limit_0";

function failureKind(err: unknown): FailureKind {
  return err instanceof DecodeFailedError ? err.kind : "unavailable";
}

/**
 * Why the paid overflow can't run on this deployment, or undefined when it can (a paid slot
 * still has to be reserved). "primary": MODEL_PROVIDER=anthropic already is the paid model.
 */
function overflowOff(env: Env, primary: ModelAdapter, paidLimit: number): OverflowOff | undefined {
  if (primary.provider === "anthropic") return "primary";
  if ((env.MODEL_FALLBACK ?? "").trim() !== "anthropic") return "off";
  if (!anthropicKey(env)) return "no_key";
  if (paidLimit === 0) return "limit_0";
  return undefined;
}

/**
 * POST /api/decode  { text, direction?: "auto" | "en-ko" | "ko-en", turnstileToken }
 *
 * 1. normalize → keys      2. KV cache → hit returns immediately
 * 3. misses only: kill switch (DAILY_LIMIT or GLOBAL_DAILY_LIMIT "0") → Turnstile →
 *    per-person limit (KST day)
 * 4. free model under the global model-call cap (UTC day), +1 retry. If it can't answer
 *    (cap, quota, two failures): the paid overflow under PAID_DAILY_LIMIT (KST day), +1 retry
 * 5. KV put (30 days, records the model that answered) + expression counts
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

  const raw = await readBodyLimited(request, MAX_BODY_BYTES);
  if (raw === null) return error("payload_too_large", "Request body too large", 413);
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
  // The page renders the widget with action "decode" (src/scripts/app.ts).
  const turnstileExpected = { hostnames: allowedHostnames(env.ALLOWED_ORIGINS), action: "decode" };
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
      already_seen: c.skipped ? 0 : c.expressions - c.blocked - c.counted,
      ...(c.blocked && { blocked: c.blocked }),
      ...(c.skipped && { skipped: c.skipped }),
      turnstile,
    });
  };

  // 2. Cache
  const cached = await env.CACHE.get<CachedEntry>(cacheKey, "json");
  if (cached) {
    ctx.waitUntil(
      (async () => {
        const human = await deps.verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip, turnstileExpected);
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

  // 3. Kill switch, Turnstile, per-person limit
  const { limit, globalLimit, paidLimit } = dailyCaps(env);
  if (limit === 0 || globalLimit === 0) {
    log("decode", { key: countKey, direction, cache: "miss", rejected: "paused" });
    return error("new_decodes_paused", "New decodes are paused; cached results are still served", 503);
  }
  const human = await deps.verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip, turnstileExpected);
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

  // 4. Model. Every call, retries included, needs a slot under its cap first.
  //    Free model: GLOBAL_DAILY_LIMIT per UTC day (Workers AI's free allocation resets at 00:00 UTC).
  //    If it can't answer (cap full, quota used up, or both attempts failed), the paid overflow
  //    gets one call (+1 retry) under PAID_DAILY_LIMIT per KST day (owner decision 2026-10-19).
  const aiDay = utcDay(now);
  const primary = deps.createAdapter(env);
  let adapter = primary;
  let run: DecodeRun | undefined;
  let freeFailed: FailureKind = "daily_cap";
  let freeCalled = false;
  if (await reserveModelCall(env.DB, aiDay, globalLimit)) {
    freeCalled = true;
    try {
      const beforeRetry = () => reserveModelCall(env.DB, aiDay, globalLimit);
      run = await runDecode(primary, text, direction, { key: countKey }, { beforeRetry });
    } catch (err) {
      // D1's daily limit, hit while reserving the retry: index.ts answers it as storage_limit.
      if (isStorageLimitError(err)) throw err;
      freeFailed = failureKind(err);
    }
  }

  // Cap or quota: the free model can't answer anyone until it resets, as opposed to failing on this input.
  const freeClosed = freeFailed === "daily_cap" || freeFailed === "quota";
  const overflow = overflowOff(env, primary, paidLimit);
  let fallback: FallbackReason | undefined; // the paid model was called, and why
  let paidFailed: FailureKind | undefined; // ... and how it failed
  let paid: Exclude<OverflowOff, "primary"> | "daily_cap" | undefined; // wanted but not called, and why
  if (!run && overflow === undefined) {
    if (await reservePaidCall(env.DB, day, paidLimit)) {
      fallback = freeFailed === "daily_cap" ? "free_cap" : freeFailed === "quota" ? "free_quota" : "free_failed";
      const paidAdapter = deps.createFallbackAdapter(env);
      try {
        const beforeRetry = () => reservePaidCall(env.DB, day, paidLimit);
        run = await runDecode(paidAdapter, text, direction, { key: countKey, fallback }, { beforeRetry });
        adapter = paidAdapter;
      } catch (err) {
        if (isStorageLimitError(err)) throw err;
        paidFailed = failureKind(err);
      }
    } else {
      paid = "daily_cap";
    }
  } else if (!run && overflow !== "primary") {
    paid = overflow;
  }

  if (!run) {
    // The paid failure decides the answer only when the paid model failed on this input (invalid
    // or refused reply). An outage, a rejected key or a 429 says nothing about the input, so the
    // answer is what the free side alone gives, as before the overflow existed.
    const paidCapFull = paid === "daily_cap" || paidFailed === "daily_cap"; // before the call, or at the retry
    let failed = freeFailed;
    if (paidFailed === "invalid_output" || paidFailed === "bad_reply") failed = paidFailed;
    else if (freeClosed && paidCapFull) failed = "daily_cap";
    // The caps and outages aren't this person's fault. Give the slot back when the free model was
    // never called (cap full) and the paid model wasn't called or never got through, as before
    // the overflow existed.
    const paidOutage =
      paidFailed === "unavailable" || paidFailed === "rate_limited" || paidFailed === "quota" || paidFailed === "config";
    if (!freeCalled && (!fallback || paidOutage)) await refundDailyLimit(env.DB, day, ipHash);
    log("decode", {
      key: countKey,
      direction,
      cache: "miss",
      ...(freeCalled || fallback ? { failed, ms: Date.now() - started } : { rejected: "daily_cap" }),
      ...(fallback && { fallback }),
      ...(paidFailed && { fallback_failed: paidFailed }),
      ...(paid && { paid }),
    });
    // daily_cap_reached only when no model can answer anyone before a reset. A cap that only
    // stopped the paid retry after the free model failed on this input is a failed decode.
    if (failed === "daily_cap" && freeClosed) {
      const resetsIn = paidCapFull
        ? Math.min(secondsUntilUtcMidnight(now), secondsUntilKstMidnight(now)) // whichever cap resets first
        : secondsUntilUtcMidnight(now);
      const caps = paidCapFull ? `${globalLimit} free and ${paidLimit} paid` : `${globalLimit}`;
      return error("daily_cap_reached", `Today's cap of ${caps} model calls is reached`, 503, {
        "retry-after": String(resetsIn),
      });
    }
    if (failed === "quota") return error("quota_exhausted", "Today's free model quota is used up", 503);
    if (failed === "rate_limited") return error("model_busy", "Model is busy, try again shortly", 503);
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
    ...(fallback && { fallback }),
    ms: Date.now() - started,
  });
  return json(
    {
      ...result,
      cached: false,
      ...(debug && {
        meta: { provider: adapter.provider, model: adapter.model, attempts: run.attempts, usage: run.usage, fallback },
      }),
    },
    200,
    { "x-cache": "MISS" },
  );
}
