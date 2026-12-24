import { reserveCall } from "./counts";
import { kstDay, secondsUntilKstMidnight, secondsUntilUtcMidnight, utcDay } from "./day";
import { DecodeFailedError, type DecodeRun, runDecode } from "./decode";
import { isStorageLimitError } from "./http";
import { dailyCaps } from "./limits";
import { log } from "./log";
import type { ModelUsage } from "./providers/types";
import { type ModelAdapter, type ProviderName, anthropicKey, backupProvider, type createAdapter, primaryProvider } from "./providers";
import type { Direction } from "./text";

export type FailureKind = DecodeFailedError["kind"];

/**
 * Which daily cap counts a provider's calls, and the name logs use for it: Workers AI calls are
 * the free allocation (ai_daily, GLOBAL_DAILY_LIMIT, UTC day), Anthropic calls are billed
 * (paid_daily, PAID_DAILY_LIMIT, KST day). The same whichever of the two is the primary.
 */
export type Lane = "free" | "paid";
export const LANE: Record<ProviderName, Lane> = { "workers-ai": "free", anthropic: "paid" };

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

/** The model ran out (its cap, quota or credit) or hit the provider's rate limit. */
const isLimit = (kind?: FailureKind) => kind === "daily_cap" || kind === "quota" || kind === "credit" || kind === "rate_limited";

/** One model's turn: whether it got a slot under its cap, and how it answered or failed. */
export interface Attempt {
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

/** This request's two models and the daily caps their calls come under. */
export interface Models {
  primary: ProviderName;
  primaryLane: Lane;
  /** Undefined when there is no backup (MODEL_FALLBACK); its lane is then the one nobody uses. */
  backup?: ProviderName;
  backupLane: Lane;
  lanes: Record<Lane, { cap: number; reserve: () => Promise<boolean>; resetsIn: number }>;
}

/** Reads MODEL_PROVIDER, MODEL_FALLBACK and the caps. A typo in MODEL_PROVIDER throws (500). */
export function chooseModels(env: Env, now: Date): Models {
  const { globalLimit, paidLimit } = dailyCaps(env);
  const primary = primaryProvider(env);
  const primaryLane = LANE[primary];
  return {
    primary,
    primaryLane,
    backup: backupProvider(env, primary),
    backupLane: primaryLane === "free" ? "paid" : "free",
    // Every call, retries included, needs a slot under its provider's cap first.
    lanes: {
      // Workers AI's free allocation resets at 00:00 UTC.
      free: {
        cap: globalLimit,
        reserve: () => reserveCall(env.DB, "ai_daily", utcDay(now), globalLimit),
        resetsIn: secondsUntilUtcMidnight(now),
      },
      paid: {
        cap: paidLimit,
        reserve: () => reserveCall(env.DB, "paid_daily", kstDay(now), paidLimit),
        resetsIn: secondsUntilKstMidnight(now),
      },
    },
  };
}

export interface AskedModels {
  /** The primary's turn. */
  first: Attempt;
  /** The backup's, when it got a slot and was called ... */
  second?: Attempt;
  /** ... and why. */
  fallback?: FallbackReason;
  /** The backup was wanted but not called, and why. */
  skipped?: BackupSkipped;
}

/**
 * The primary (MODEL_PROVIDER) first. If it can't answer, the backup (MODEL_FALLBACK) gets one call
 * (+1 retry) under its own cap: with MODEL_FALLBACK_ON "limits" only when the primary's cap, quota
 * or credit ran out or it hit a 429, with any other value, or none, for every failure. The
 * decisions: Workers AI first with a paid overflow (2026-10-19), then Anthropic first with the free
 * model as the backup (2026-10-22), used only for limits (later on 2026-10-22), then Workers AI
 * alone, with no backup and no paid calls (2026-12-22, values in wrangler.jsonc).
 *
 * `giveSlotBack` returns the person's daily slot (handleDecode's refund). When D1 throws while a
 * model's first slot is being reserved, it is called unless the primary got a billed reply to this
 * input, and the error goes up to the caller.
 */
export async function askModels(
  env: Env,
  { primary, primaryLane, backup, backupLane, lanes }: Models,
  create: typeof createAdapter,
  input: { text: string; direction: Direction; key: string },
  giveSlotBack: () => Promise<void>,
): Promise<AskedModels> {
  const attempt = async (provider: ProviderName, logFields: Record<string, unknown>, repliedBefore = false): Promise<Attempt> => {
    const { reserve } = lanes[LANE[provider]];
    let reserved: boolean;
    try {
      reserved = await reserve();
    } catch (err) {
      // The model isn't called. The error goes up as it is, and index.ts answers 500 internal (how a
      // missing table shows, docs/OPERATIONS.md) or storage_limit (D1's daily limit). A failure to
      // give the slot back isn't logged: the reservation's error is the one that goes up.
      if (!repliedBefore) await giveSlotBack().catch(() => {});
      throw err;
    }
    if (!reserved) return { called: false, failed: "daily_cap" };
    const adapter = create(env, provider);
    try {
      const run = await runDecode(adapter, input.text, input.direction, logFields, { beforeRetry: reserve });
      return { called: true, adapter, run };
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
  if (primary === "anthropic" && !anthropicKey(env)) {
    // Nothing to call, and not a limit: with MODEL_FALLBACK_ON "limits" the backup isn't asked either.
    // The owner sees this line with a msg.
    log("model_skipped", { key: input.key, provider: primary, reason: "no_key" });
    first = { called: false, failed: "config" };
  } else {
    first = await attempt(primary, { key: input.key });
  }
  if (first.run) return { first };

  const onLimitsOnly = (env.MODEL_FALLBACK_ON ?? "").trim() === "limits";
  if (!backup) return { first, skipped: "off" };
  if (onLimitsOnly && !isLimit(first.failed)) return { first, skipped: "not_limit" };
  if (backup === "anthropic" && !anthropicKey(env)) return { first, skipped: "no_key" };
  if (lanes[backupLane].cap === 0) return { first, skipped: "limit_0" };
  const why = first.failed === "daily_cap" ? "cap" : first.failed === "quota" || first.failed === "credit" ? first.failed : "failed";
  const fallback: FallbackReason = `${primaryLane}_${why}`;
  const second = await attempt(backup, { key: input.key, fallback }, first.replied);
  return second.called ? { first, second, fallback } : { first, skipped: "daily_cap" };
}

/** The cap or quota is used up: this model can't answer anyone until it resets. */
const isClosed = (kind?: FailureKind) => kind === "daily_cap" || kind === "quota";
/** The model replied to this input and the reply was unusable (invalid, refused, truncated). */
const isInputFault = (kind?: FailureKind) => kind === "invalid_output" || kind === "bad_reply";

/** What it comes down to when no model answered. */
export interface Failure {
  kind: FailureKind;
  /** The reply that decides the answer was declined, on the retry with the site's context too. */
  refused: boolean;
  /** Its cap was full (before the call, or at the retry) or its quota is used up. */
  backupClosed: boolean;
}

/**
 * The backup's failure decides only when it failed on this input (invalid or refused reply). An
 * outage, a rejected key or a 429 says nothing about the input, so the answer is what the primary
 * alone gives, except that two closed models are "daily_cap" even if a quota closed the primary.
 */
export function judgeFailure({ first, second, skipped }: AskedModels): Failure {
  const backupClosed = skipped === "daily_cap" || isClosed(second?.failed);
  const decisive = second && isInputFault(second.failed) ? second : first;
  const kind = isClosed(first.failed) && backupClosed ? "daily_cap" : (decisive.failed ?? "unavailable");
  return { kind, refused: kind === "bad_reply" && decisive.refused === true, backupClosed };
}
