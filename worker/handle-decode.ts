import { consumeDailyLimit, countExpressions, refundDailyLimit, reserveModelCall, reservePaidCall } from "./counts";
import { kstDay, secondsUntilKstMidnight, secondsUntilUtcMidnight, utcDay } from "./day";
import { DecodeFailedError, type DecodeRun, runDecode } from "./decode";
import { allowedHostnames, error, isStorageLimitError, json, originAllowed, originHost, readBodyLimited } from "./http";
import { dailyIpHash, inputKeys, ipIdentity } from "./keys";
import { log } from "./log";
import type { ModelUsage } from "./providers/types";
import {
  type ModelAdapter,
  type ProviderName,
  anthropicKey,
  backupProvider,
  createAdapter,
  createFallbackAdapter,
  primaryProvider,
} from "./providers";
import type { DecodeResult } from "./schema";
import { type Direction, DIRECTIONS, detectDirection, looksLikeContactInfo, normalizeInput } from "./text";
import { verifyTurnstile } from "./turnstile";

export const MAX_INPUT_CHARS = 200;
const MAX_BODY_BYTES = 8 * 1024;
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;
const DEFAULT_DAILY_LIMIT = 30;
const DEFAULT_GLOBAL_DAILY_LIMIT = 400;
// Paid calls cost money, so a missing or invalid PAID_DAILY_LIMIT means none (wrangler.jsonc sets 0
// as well since 2026-12-22; it was 3000). With Anthropic as the primary that pauses new decodes.
const DEFAULT_PAID_DAILY_LIMIT = 0;

/** DAILY_LIMIT (per person), GLOBAL_DAILY_LIMIT (Workers AI calls) and PAID_DAILY_LIMIT (Anthropic calls), parsed. */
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
  /** Backup model (MODEL_FALLBACK). Only called once the backup is on and a slot is reserved for it. */
  createFallbackAdapter: (env: Env) => ModelAdapter;
  verifyTurnstile: typeof verifyTurnstile;
  now: () => Date;
}

const defaultDeps: DecodeDeps = { createAdapter, createFallbackAdapter, verifyTurnstile, now: () => new Date() };

type FailureKind = DecodeFailedError["kind"];

/**
 * Which daily cap counts a provider's calls, and the name logs use for it: Workers AI calls are
 * the free allocation (ai_daily, GLOBAL_DAILY_LIMIT, UTC day), Anthropic calls are billed
 * (paid_daily, PAID_DAILY_LIMIT, KST day). The same whichever of the two is the primary.
 */
type Lane = "free" | "paid";
const LANE: Record<ProviderName, Lane> = { "workers-ai": "free", anthropic: "paid" };

/**
 * Why the backup model was called: the primary's cap was full (or stopped its retry), its quota
 * or credit was used up, or it couldn't answer (two failed attempts, a rejected key, a Claude 429,
 * no key). Prefixed with the primary's lane: "free_cap" when Workers AI is the primary,
 * "paid_credit" or "paid_failed" when Anthropic is.
 */
type FallbackReason = `${Lane}_${"cap" | "quota" | "credit" | "failed"}`;

/**
 * Why the backup wasn't called although the primary couldn't answer (decode log, under the
 * backup's lane). "not_limit": MODEL_FALLBACK_ON is "limits" and the primary failed for another
 * reason (an outage, a rejected key, an unusable reply, a refusal).
 */
type BackupSkipped = "off" | "not_limit" | "no_key" | "limit_0" | "daily_cap";

/**
 * MODEL_FALLBACK_ON: "limits" asks the backup only when the primary ran out (its cap, quota or
 * credit) or hit the provider's rate limit (decided 2026-10-22: Claude first, Gemma only when the
 * credit or a limit runs out). Anything else, including empty, means "any": the backup answers whenever
 * the primary couldn't.
 */
const isLimit = (kind?: FailureKind) => kind === "daily_cap" || kind === "quota" || kind === "credit" || kind === "rate_limited";

/** One model's turn: whether it got a slot under its cap, and how it answered or failed. */
interface Attempt {
  called: boolean;
  run?: DecodeRun;
  adapter?: ModelAdapter;
  failed?: FailureKind;
  /** A failed turn still got a billed reply for this input that was unusable (on any attempt). */
  replied?: boolean;
  /** Usage of a failed turn's billed replies (debug meta only). */
  usage?: ModelUsage[];
  /** Seconds the provider asked us to wait (Claude's 429 retry-after), when it said. */
  retryAfter?: number;
  /** The model declined this input, also on the retry with context (Claude's refusal). */
  refused?: boolean;
}

/** The cap or quota is used up: this model can't answer anyone until it resets. */
const isClosed = (kind?: FailureKind) => kind === "daily_cap" || kind === "quota";
/** The model replied to this input and the reply was unusable (invalid, refused, truncated). */
const isInputFault = (kind?: FailureKind) => kind === "invalid_output" || kind === "bad_reply";

/**
 * POST /api/decode  { text, direction?: "auto" | "en-ko" | "ko-en", turnstileToken }
 *
 * 1. normalize → keys      2. KV cache → hit returns immediately
 * 3. misses only: kill switch (DAILY_LIMIT, or the primary model's cap, "0") → Turnstile →
 *    per-person limit (KST day)
 * 4. primary model (MODEL_PROVIDER) under its cap, +1 retry (a refusal's retry carries the site's
 *    context). If it can't answer: the backup (MODEL_FALLBACK) under its own cap, +1 retry. With
 *    MODEL_FALLBACK_ON "limits" (production) only when the primary's cap, quota or credit ran out
 *    or it hit a 429; with "any" for every failure (two failures, a rejected key, no key, ...)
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
  // A typo in MODEL_PROVIDER throws here (500), before anyone's daily slot is used.
  const primaryName = primaryProvider(env);
  const backupName = backupProvider(env, primaryName);
  const aiDay = utcDay(now);
  // Every call, retries included, needs a slot under its provider's cap first.
  const lanes: Record<Lane, { cap: number; reserve: () => Promise<boolean>; resetsIn: number }> = {
    // Workers AI's free allocation resets at 00:00 UTC.
    free: {
      cap: globalLimit,
      reserve: () => reserveModelCall(env.DB, aiDay, globalLimit),
      resetsIn: secondsUntilUtcMidnight(now),
    },
    paid: { cap: paidLimit, reserve: () => reservePaidCall(env.DB, day, paidLimit), resetsIn: secondsUntilKstMidnight(now) },
  };
  const primaryLane = LANE[primaryName];
  const backupLane: Lane = primaryLane === "free" ? "paid" : "free";
  if (limit === 0 || lanes[primaryLane].cap === 0) {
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

  // 4. Models. The primary (MODEL_PROVIDER) first. If it can't answer, the backup (MODEL_FALLBACK)
  //    gets one call (+1 retry) under its own cap: with MODEL_FALLBACK_ON "limits" only when the
  //    primary's cap, quota or credit ran out or it hit a 429, otherwise for any failure. The
  //    decisions: Workers AI first with a paid overflow (2026-10-19), then Anthropic first with the
  //    free model as the backup (2026-10-22), used only for limits (later on 2026-10-22), then
  //    Workers AI alone, with no backup and no paid calls (2026-12-22, values in wrangler.jsonc).
  const fallbackOnLimitsOnly = (env.MODEL_FALLBACK_ON ?? "").trim() === "limits";
  const attempt = async (lane: Lane, create: () => ModelAdapter, logFields: Record<string, unknown>): Promise<Attempt> => {
    if (!(await lanes[lane].reserve())) return { called: false, failed: "daily_cap" };
    const adapter = create();
    try {
      return { called: true, adapter, run: await runDecode(adapter, text, direction, logFields, { beforeRetry: lanes[lane].reserve }) };
    } catch (err) {
      // D1's daily limit, hit while reserving the retry: index.ts answers it as storage_limit.
      if (isStorageLimitError(err)) throw err;
      if (!(err instanceof DecodeFailedError)) {
        // runDecode turns model and D1 errors into DecodeFailedError, so this is a bug. Log it
        // instead of letting it pass for a model outage.
        log("decode_error", { ...logFields, provider: adapter.provider, model: adapter.model, message: String(err).slice(0, 300) });
        return { called: true, adapter, failed: "unavailable" };
      }
      return {
        called: true,
        adapter,
        failed: err.kind,
        replied: err.replied,
        usage: err.usage,
        retryAfter: err.retryAfter,
        refused: err.refused,
      };
    }
  };

  let first: Attempt;
  if (primaryName === "anthropic" && !anthropicKey(env)) {
    // Nothing to call: the backup answers if there is one. The owner sees this line with a msg.
    log("model_skipped", { key: countKey, provider: primaryName, reason: "no_key" });
    first = { called: false, failed: "config" };
  } else {
    first = await attempt(primaryLane, () => deps.createAdapter(env), { key: countKey });
  }

  let run = first.run;
  let adapter = first.adapter;
  let second: Attempt | undefined; // the backup got a slot and was called
  let fallback: FallbackReason | undefined; // ... and why
  let skipped: BackupSkipped | undefined; // the backup was wanted but not called, and why
  if (!run) {
    if (!backupName) skipped = "off";
    else if (fallbackOnLimitsOnly && !isLimit(first.failed)) skipped = "not_limit";
    else if (backupName === "anthropic" && !anthropicKey(env)) skipped = "no_key";
    else if (lanes[backupLane].cap === 0) skipped = "limit_0";
    else {
      const why = first.failed === "daily_cap" ? "cap" : first.failed === "quota" || first.failed === "credit" ? first.failed : "failed";
      const reason: FallbackReason = `${primaryLane}_${why}`;
      const backup = await attempt(backupLane, () => deps.createFallbackAdapter(env), { key: countKey, fallback: reason });
      if (backup.called) {
        second = backup;
        fallback = reason;
        run = backup.run;
        adapter = backup.adapter;
      } else {
        skipped = "daily_cap";
      }
    }
  }

  if (!run || !adapter) {
    // The backup's failure decides the answer only when it failed on this input (invalid or
    // refused reply). An outage, a rejected key or a 429 says nothing about the input, so the
    // answer is what the primary alone gives.
    const primaryClosed = isClosed(first.failed);
    // Its cap was full (before the call, or at the retry) or its quota is used up.
    const backupClosed = skipped === "daily_cap" || isClosed(second?.failed);
    const backupFailed = second?.failed;
    let failed: FailureKind = first.failed ?? "unavailable";
    if (backupFailed && isInputFault(backupFailed)) failed = backupFailed;
    else if (primaryClosed && backupClosed) failed = "daily_cap";
    // Caps, quotas, outages and a missing or rejected key aren't this person's fault: the slot is
    // given back unless a model replied to this input and the reply was unusable, on any attempt
    // (that reply was billed).
    if (!first.replied && !second?.replied) await refundDailyLimit(env.DB, day, ipHash);
    // A refusal decides the answer when the reply that decides it was declined, on the retry too.
    const decidedByBackup = backupFailed !== undefined && isInputFault(backupFailed);
    const refused = failed === "bad_reply" && (decidedByBackup ? second?.refused === true : first.refused === true);
    log("decode", {
      key: countKey,
      direction,
      cache: "miss",
      ...(first.called || second ? { failed, ms: Date.now() - started } : { rejected: failed }),
      ...(fallback && { fallback }),
      ...(backupFailed && { fallback_failed: backupFailed }),
      ...(skipped && { [backupLane]: skipped }),
      ...(refused && { refused: true }),
    });
    // daily_cap_reached only when no model can answer anyone before a reset. A cap that only
    // stopped the backup's retry after the primary failed on this input is a failed decode.
    if (failed === "daily_cap" && primaryClosed) {
      const resetsIn = backupClosed
        ? Math.min(lanes.free.resetsIn, lanes.paid.resetsIn) // whichever reopens first
        : lanes[primaryLane].resetsIn;
      const caps = backupClosed
        ? `${lanes[primaryLane].cap} ${primaryLane} and ${lanes[backupLane].cap} ${backupLane}`
        : `${lanes[primaryLane].cap}`;
      return error("daily_cap_reached", `Today's cap of ${caps} model calls is reached`, 503, {
        "retry-after": String(resetsIn),
      });
    }
    if (failed === "quota") return error("quota_exhausted", "Today's free model quota is used up", 503);
    // Always the primary's 429 (a backup's 429 never decides the answer, see above), so its
    // retry-after, when the provider gave one (Claude does; Workers AI doesn't).
    if (failed === "rate_limited") {
      const wait: Record<string, string> = first.retryAfter ? { "retry-after": String(first.retryAfter) } : {};
      return error("model_busy", "Model is busy, try again shortly", 503, wait);
    }
    // The provider is down, timed out, refused the request itself (key, model name, region), or the
    // account is out of credit and no backup answered.
    if (failed === "unavailable" || failed === "config" || failed === "credit") {
      return error("model_unavailable", "The model can't be reached right now, try again later", 503);
    }
    // Declined twice, the second time with the site's context: final (accepted
    // 2026-10-22: hateful or abusive text may stay untranslated).
    if (refused) return error("refused", "The model declined to translate this text", 422);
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
  const primaryUsage = fallback && first.usage?.length ? { provider: primaryName, usage: first.usage } : undefined;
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
