import SYSTEM_PROMPT from "./prompts/decode.md";
import { isStorageLimitError } from "./http";
import { log } from "./log";
import { type ModelAdapter, ProviderError } from "./providers";
import type { ModelUsage } from "./providers/types";
import { type ModelOutput, parseModelOutput } from "./schema";
import type { Direction } from "./text";

/**
 * Bump when prompts/decode.md, the output schema, or normalizeInput changes; old cache entries
 * are then ignored. 4: normalizeInput stopped merging "1000"/"100", ":)"/":(", "he'll"/"hell".
 * 5: no emoji, no guessed origins, keep hedges, one subject in ko-en, stricter exact_match.
 * 6: five checks up front, meme = the casual meaning in slang, v5's quoted bad examples removed.
 */
export const PROMPT_VERSION = "6";

const LANGUAGE_LINE: Record<Direction, string> = {
  "en-ko": "source: English → target: Korean. Write the renderings and every explanation in Korean (explanations end in ~다).",
  "ko-en": "source: Korean → target: English. Write the renderings and every explanation in English.",
};

export function buildUserMessage(text: string, direction: Direction, previousIssues: string[] = []): string {
  const lines = [`direction: ${direction}`, LANGUAGE_LINE[direction], `text: ${JSON.stringify(text)}`];
  if (previousIssues.length) {
    lines.push(
      "",
      "Your previous answer was rejected:",
      ...previousIssues.map((i) => `- ${i}`),
      "Fix these and return the complete JSON object again.",
    );
  }
  return lines.join("\n");
}

export interface DecodeRun {
  output: ModelOutput;
  attempts: number;
  usage: ModelUsage[];
}

export class DecodeFailedError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderError["kind"] | "invalid_output" | "daily_cap",
    /** Some attempt got a reply for this input that was unusable (invalid, refused, empty), so the model was billed for it. */
    readonly replied = false,
    /** Usage of the attempts that got a reply. */
    readonly usage: ModelUsage[] = [],
    /** Seconds the provider asked us to wait (Claude's 429 retry-after), when it said. */
    readonly retryAfter?: number,
    /** Declined on the retry that carried the site's context, after a first refusal (Claude): final. */
    readonly refused = false,
  ) {
    super(message);
    this.name = "DecodeFailedError";
  }
}

const MAX_ATTEMPTS = 2;

export interface DecodeOptions {
  /**
   * Asked before a retry, which is one more model call. False skips it (global daily cap reached).
   * If it throws, D1's daily limit goes up to the caller; any other error is logged (reserve_error)
   * and the run ends as unavailable.
   */
  beforeRetry?: () => Promise<boolean>;
}

/**
 * One model call, plus one retry if the call fails or the reply fails validation. No retry when
 * it would fail the same way: quota or credit used up, request rejected (config), or the provider
 * says not to (Claude's 429). The retry carries the reply's issues, or the provider's feedback
 * (Claude's reply cut off at max_tokens, or declined: the retry adds the site's context).
 */
export async function runDecode(
  adapter: ModelAdapter,
  text: string,
  direction: Direction,
  logFields: Record<string, unknown> = {},
  options: DecodeOptions = {},
): Promise<DecodeRun> {
  const usage: ModelUsage[] = [];
  let issues: string[] = [];
  let lastError: DecodeFailedError | undefined;
  // The last error decides the kind, but a billed, unusable reply from an earlier attempt still counts.
  let replied = false;
  // A refusal is final only when it came on the retry that carried the refusal note (the site's context).
  let askedWithContext = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1 && options.beforeRetry) {
      let reserved: boolean;
      try {
        reserved = await options.beforeRetry();
      } catch (err) {
        // D1's daily limit: index.ts answers it as storage_limit.
        if (isStorageLimitError(err)) throw err;
        // Any other D1 error isn't the model's fault. Say so, and end like a retry that hit an
        // outage: the earlier attempt's billed reply still counts.
        const message = String(err).slice(0, 300);
        log("reserve_error", { ...logFields, provider: adapter.provider, model: adapter.model, attempt, message });
        lastError = new DecodeFailedError(`could not reserve a retry slot: ${message}`, "unavailable", replied, usage);
        break;
      }
      if (!reserved) {
        log("model_call", { ...logFields, provider: adapter.provider, model: adapter.model, attempt, skipped: "daily_cap" });
        lastError = new DecodeFailedError("global daily cap reached before the retry", "daily_cap", replied, usage);
        break;
      }
    }
    const started = Date.now();
    try {
      const reply = await adapter.generate({ system: SYSTEM_PROMPT, user: buildUserMessage(text, direction, issues) });
      usage.push(reply.usage);
      const parsed = parseModelOutput(reply.output, text, direction);
      log("model_call", {
        ...logFields,
        provider: adapter.provider,
        model: adapter.model,
        attempt,
        ms: Date.now() - started,
        ok: parsed.ok,
        issues: parsed.ok ? undefined : parsed.issues,
        ...reply.usage,
      });
      if (parsed.ok) return { output: parsed.output, attempts: attempt, usage };
      issues = parsed.issues;
      replied = true;
      askedWithContext = false;
      lastError = new DecodeFailedError(parsed.issues.join("; "), "invalid_output", replied, usage);
    } catch (err) {
      const kind = err instanceof ProviderError ? err.kind : "unavailable";
      const details = err instanceof ProviderError ? err.details : {};
      const message = err instanceof Error ? err.message : String(err);
      // A refused or cut-off reply was billed: its tokens count like any other reply's.
      if (details.usage) usage.push(details.usage);
      log("model_call", {
        ...logFields,
        provider: adapter.provider,
        model: adapter.model,
        attempt,
        ms: Date.now() - started,
        ok: false,
        error: kind,
        message: message.slice(0, 300),
        retry_after: details.retryAfter,
        ...details.usage,
      });
      if (kind === "bad_reply") replied = true;
      const refusedAfterContext = details.refusal === true && askedWithContext;
      // Without feedback the retry is the same request as before (after a thrown bad_reply).
      if (details.feedback) issues = [details.feedback];
      askedWithContext = details.refusal === true;
      lastError = new DecodeFailedError(message, kind, replied, usage, details.retryAfter, refusedAfterContext);
      if (kind === "quota" || kind === "credit" || kind === "config" || details.noRetry) break;
    }
  }
  throw lastError ?? new DecodeFailedError("no attempts made", "unavailable");
}
