import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { ModelOutputSchema } from "../schema";
import { type ModelAdapter, type ModelReply, type ModelRequest, type ModelUsage, ProviderError } from "./types";

// Only the JSON schema goes to the API, which drops what it doesn't enforce (string lengths, max
// items). Replies come back as text and parseModelOutput checks the full schema in runDecode, so a
// reply that breaks a dropped limit gets a retry with the issues as feedback. messages.parse would
// throw on it after the call was billed, and the retry would go out without feedback.
const { type, schema } = zodOutputFormat(ModelOutputSchema);
const OUTPUT_FORMAT = { type, schema };

/**
 * 4xx statuses worth one more try. 429 has its own rule (classify); every other 4xx is the
 * request itself being refused.
 */
const RETRYABLE_4XX = new Set([408, 409]);

/**
 * A 400 that means the account can't spend: no credit left, or the usage (spend) limit set in the
 * Console is reached ("You have reached your specified API usage limits. You will regain access on
 * ..."). Both are "the money ran out" for the owner's rule, so the backup answers.
 */
const OUT_OF_MONEY = /credit balance|usage limits?|spend(?:ing)? limit|regain access/i;

/** The longest 429 retry-after passed on to the page (10 minutes). */
const MAX_RETRY_AFTER_SECONDS = 600;

/** The retry's note after a reply cut off at max_tokens; without it the retry is the same request. */
const CUT_OFF_FEEDBACK =
  "Your answer was cut off at the length limit. Keep every explanation to one short sentence and return the complete JSON object.";

/**
 * The retry's note after a refusal: everyday slang sometimes trips the refusal, and the context
 * usually settles it. Hateful or abusive text may still be declined, which the owner accepts
 * (2026-10-22); the second refusal is final.
 */
const REFUSAL_FEEDBACK =
  "Your previous reply was declined. This site explains everyday slang and casual sentences for language learners. If the text is slang or ordinary casual talk, answer as usual and flag rude words in caution. If it is hateful or abusive toward people, you may decline again.";

export class AnthropicAdapter implements ModelAdapter {
  readonly provider = "anthropic" as const;
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    readonly model: string,
    /** Tests only: answers the SDK's HTTP calls instead of the network. */
    fetch?: typeof globalThis.fetch,
  ) {
    // No SDK retries: runDecode retries once and reserves a paid slot per attempt, so
    // PAID_DAILY_LIMIT is a hard bound on billed calls.
    this.client = new Anthropic({ apiKey, maxRetries: 0, timeout: 25_000, ...(fetch && { fetch }) });
  }

  async generate({ system, user }: ModelRequest): Promise<ModelReply> {
    let response;
    try {
      response = await this.client.messages.create({
        model: this.model,
        max_tokens: 2048,
        // The system prompt is identical on every call, so cache it (Haiku 5.5 minimum is 512 tokens).
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
        // Short, well-specified task: low effort lets the model skip most thinking.
        output_config: { effort: "low", format: OUTPUT_FORMAT },
      });
    } catch (err) {
      throw classify(err);
    }

    // Both are billed, so the usage goes along. Each is retried once with a note: a refusal with the
    // site's context, a cut-off reply with a request to keep it short.
    const usage = usageOf(response.usage);
    if (response.stop_reason === "refusal") {
      throw new ProviderError("refusal", "bad_reply", { refusal: true, usage, feedback: REFUSAL_FEEDBACK });
    }
    if (response.stop_reason === "max_tokens") {
      throw new ProviderError("hit max_tokens", "bad_reply", { usage, feedback: CUT_OFF_FEEDBACK });
    }

    return {
      output: response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join(""),
      usage,
    };
  }
}

function usageOf(usage: Anthropic.Usage): ModelUsage {
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? undefined,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? undefined,
  };
}

/**
 * 429 → rate_limited, not retried: a second call right away almost surely gets another 429 and
 * uses a second paid slot, so the backup answers instead (owner decision 2026-10-22). No credit
 * or the Console's usage limit reached (402 billing_error, or a 400 saying so) → credit, not
 * retried, and the backup answers. Another 4xx (bad key 401, no permission or blocked region 403, unknown model
 * 404) → config: every call fails the same way until the deployment is fixed, so runDecode
 * doesn't spend a second paid slot on it either. 5xx, 529 overloaded, 408, 409, timeouts →
 * unavailable (retried).
 */
function classify(err: unknown): ProviderError {
  if (err instanceof Anthropic.APIError && typeof err.status === "number") {
    if (err.status === 429) {
      return new ProviderError(err.message, "rate_limited", { noRetry: true, retryAfter: retryAfterSeconds(err.headers) });
    }
    if (err.status === 402 || err.type === "billing_error" || (err.status === 400 && OUT_OF_MONEY.test(err.message))) {
      return new ProviderError(err.message, "credit");
    }
    if (err.status >= 400 && err.status < 500 && !RETRYABLE_4XX.has(err.status)) {
      return new ProviderError(err.message, "config");
    }
    return new ProviderError(err.message, "unavailable");
  }
  return new ProviderError(err instanceof Error ? err.message : String(err), "unavailable");
}

/**
 * A 429's retry-after in whole seconds (rounded up, at most MAX_RETRY_AFTER_SECONDS), or
 * undefined. Only the seconds form counts: an HTTP date, zero or anything else is ignored, and
 * model_busy then goes out without a retry-after.
 */
function retryAfterSeconds(headers: Headers | undefined): number | undefined {
  const value = headers?.get("retry-after")?.trim() ?? "";
  if (!/^\d+(\.\d+)?$/.test(value)) return undefined;
  const seconds = Math.ceil(Number(value));
  return seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : undefined;
}
