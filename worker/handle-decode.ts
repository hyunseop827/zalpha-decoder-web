import { type Failure, LANE, type Models, askModels, chooseModels, judgeFailure } from "./ask-models";
import { consumeDailyLimit, countExpressions, refundDailyLimit } from "./counts";
import { kstDay, secondsUntilKstMidnight } from "./day";
import { allowedHostnames, error, json, originAllowed, originHost, readBodyLimited } from "./http";
import { dailyIpHash, inputKeys, ipIdentity } from "./keys";
import { dailyCaps } from "./limits";
import { log } from "./log";
import { createAdapter } from "./providers";
import type { DecodeResult } from "./schema";
import {
  type Direction,
  DIRECTIONS,
  MAX_INPUT_CHARS,
  detectDirection,
  looksLikeContactInfo,
  normalizeInput,
} from "./text";
import { verifyTurnstile } from "./turnstile";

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
  createAdapter: typeof createAdapter;
  verifyTurnstile: typeof verifyTurnstile;
  now: () => Date;
}

const defaultDeps: DecodeDeps = { createAdapter, verifyTurnstile, now: () => new Date() };

interface DecodeInput {
  /** Trimmed, whitespace collapsed. */
  text: string;
  normalized: string;
  direction: Direction;
  turnstileToken: unknown;
}

/** The request body, checked, or the 4xx answer to send back. */
async function readInput(request: Request): Promise<DecodeInput | Response> {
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
  return { text, normalized, direction, turnstileToken: body.turnstileToken };
}

/** The answer when no model could decode the text. `retryAfter`: the primary's, from its 429. */
function failureResponse(failure: Failure, { lanes, primaryLane, backupLane }: Models, retryAfter?: number): Response {
  // No model can answer anyone before a reset. A cap that only stopped the backup's retry, after the
  // primary failed on this input, doesn't get here: the primary's failure decides (judgeFailure).
  if (failure.kind === "daily_cap") {
    const resetsIn = failure.backupClosed
      ? Math.min(lanes.free.resetsIn, lanes.paid.resetsIn) // whichever reopens first
      : lanes[primaryLane].resetsIn;
    const caps = failure.backupClosed
      ? `${lanes[primaryLane].cap} ${primaryLane} and ${lanes[backupLane].cap} ${backupLane}`
      : `${lanes[primaryLane].cap}`;
    return error("daily_cap_reached", `Today's cap of ${caps} model calls is reached`, 503, {
      "retry-after": String(resetsIn),
    });
  }
  if (failure.kind === "quota") return error("quota_exhausted", "Today's free model quota is used up", 503);
  // Always the primary's 429 (a backup's 429 never decides the answer, see judgeFailure), so its
  // retry-after, when the provider gave one (Claude does; Workers AI doesn't).
  if (failure.kind === "rate_limited") {
    const wait: Record<string, string> = retryAfter ? { "retry-after": String(retryAfter) } : {};
    return error("model_busy", "Model is busy, try again shortly", 503, wait);
  }
  // The provider is down, timed out, refused the request itself (key, model name, region), or the
  // account is out of credit and no backup answered.
  if (failure.kind === "unavailable" || failure.kind === "config" || failure.kind === "credit") {
    return error("model_unavailable", "The model can't be reached right now, try again later", 503);
  }
  // Declined twice, the second time with the site's context: final (accepted
  // 2026-10-22: hateful or abusive text may stay untranslated).
  if (failure.refused) return error("refused", "The model declined to translate this text", 422);
  return error("decode_failed", "Could not decode this text", 502);
}

/**
 * POST /api/decode  { text, direction?: "auto" | "en-ko" | "ko-en", turnstileToken }
 *
 * 1. normalize → keys      2. KV cache → hit returns immediately
 * 3. misses only: kill switch (DAILY_LIMIT, or the primary model's cap, "0") → Turnstile →
 *    per-person limit (KST day)
 * 4. primary model (MODEL_PROVIDER) under its cap, +1 retry (a refusal's retry carries the site's
 *    context). If it can't answer: the backup (MODEL_FALLBACK, none in production) under its own
 *    cap, +1 retry. With MODEL_FALLBACK_ON "limits" only when the primary's cap, quota or credit
 *    ran out or it hit a 429; with "any" for every failure (two failures, a rejected key, no key, ...)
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
  if (!originAllowed(request, env.ALLOWED_ORIGINS)) {
    // The owner sees this line with a msg: a new domain left out of ALLOWED_ORIGINS refuses every
    // decode from it, cache hits included. Only the hostname is logged, never the header as sent.
    log("decode", { rejected: "forbidden_origin", origin: originHost(request) });
    return error("forbidden_origin", "Origin not allowed", 403);
  }

  const input = await readInput(request);
  if (input instanceof Response) return input;
  const { text, normalized, direction, turnstileToken } = input;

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
        const human = await deps.verifyTurnstile(turnstileToken, env.TURNSTILE_SECRET_KEY, ip, turnstileExpected);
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
  const { limit } = dailyCaps(env);
  // A typo in MODEL_PROVIDER throws here (500), before anyone's daily slot is used.
  const models = chooseModels(env, now);
  if (limit === 0 || models.lanes[models.primaryLane].cap === 0) {
    log("decode", { key: countKey, direction, cache: "miss", rejected: "paused" });
    return error("new_decodes_paused", "New decodes are paused; cached results are still served", 503);
  }
  const human = await deps.verifyTurnstile(turnstileToken, env.TURNSTILE_SECRET_KEY, ip, turnstileExpected);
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

  // 4. Models. A D1 error while a model's first slot is reserved throws here (500, or storage_limit
  //    for D1's daily limit), after this person's slot is given back by the rule below.
  const asked = await askModels(env, models, deps.createAdapter, { text, direction, key: countKey }, () =>
    refundDailyLimit(env.DB, day, ipHash),
  );
  const { first, second, fallback, skipped } = asked;
  const { run, adapter } = second ?? first;
  if (!run || !adapter) {
    const failure = judgeFailure(asked);
    // Caps, quotas, outages and a missing or rejected key aren't this person's fault: the slot is
    // given back unless a model replied to this input and the reply was unusable, on any attempt
    // (that reply was billed).
    if (!first.replied && !second?.replied) await refundDailyLimit(env.DB, day, ipHash);
    log("decode", {
      key: countKey,
      direction,
      cache: "miss",
      ...(first.called || second ? { failed: failure.kind, ms: Date.now() - started } : { rejected: failure.kind }),
      ...(fallback && { fallback }),
      ...(second && { fallback_failed: second.failed }),
      ...(skipped && { [models.backupLane]: skipped }),
      ...(failure.refused && { refused: true }),
    });
    return failureResponse(failure, models, first.retryAfter);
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
  // Contact-like input (phone numbers, emails, handles) is shown but never stored (decided
  // 2026-10-19); countExpressions skips it too. An answer from the free backup (Anthropic first,
  // Claude couldn't answer) isn't stored either: the same sentence gets Claude again once it is
  // back, and it saves KV writes. The KV free plan allows 1,000 writes per UTC day (about 976
  // answers next to the hourly popular.json): past that a put fails (store_error), the answer is
  // still shown, and the same sentence is a new miss next time (a billed one when Anthropic answers).
  const freeBackup = fallback !== undefined && LANE[adapter.provider] === "free";
  if (!looksLikeContactInfo(text) && !freeBackup) {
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
    ...(freeBackup && { stored: false }),
    ms: Date.now() - started,
  });
  // Debug only: the primary's billed attempts before the backup answered, so cost estimates see them.
  const primaryUsage = fallback && first.usage?.length ? { provider: models.primary, usage: first.usage } : undefined;
  return json(
    {
      ...result,
      cached: false,
      ...(debug && {
        meta: {
          provider: adapter.provider,
          model: adapter.model,
          attempts: run.attempts,
          usage: run.usage,
          fallback,
          ...(primaryUsage && { primary: { ...primaryUsage, model: first.adapter?.model } }),
        },
      }),
    },
    200,
    { "x-cache": "MISS" },
  );
}
