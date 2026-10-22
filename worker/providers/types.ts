export type ProviderName = "workers-ai" | "anthropic";

export interface ModelRequest {
  system: string;
  user: string;
}

export interface ModelUsage {
  input_tokens?: number;
  output_tokens?: number;
  /** Workers AI only: neurons billed for this call (free allocation is 10,000/day). */
  neurons?: number;
  /** Anthropic only: system-prompt tokens served from the prompt cache (billed at 0.1x input). */
  cache_read_input_tokens?: number;
  /** Anthropic only: system-prompt tokens written to the prompt cache (billed at 1.25x input). */
  cache_creation_input_tokens?: number;
}

export interface ModelReply {
  /** Raw text, or an already-parsed object when the provider returns structured output. */
  output: unknown;
  usage: ModelUsage;
}

export interface ModelAdapter {
  readonly provider: ProviderName;
  readonly model: string;
  generate(request: ModelRequest): Promise<ModelReply>;
}

/** What runDecode needs beyond the kind to decide on the retry. */
export interface ProviderErrorDetails {
  /** The same call would fail the same way right now (Claude's 429 or refusal), so runDecode doesn't make it. */
  noRetry?: boolean;
  /** Seconds the provider asked us to wait (its retry-after), when it said. */
  retryAfter?: number;
  /** Sent with the retry as the previous answer's issue (Claude's reply was cut off or declined). */
  feedback?: string;
  /** The model declined to answer (Claude's refusal stop reason). */
  refusal?: boolean;
  /** The call was billed although its reply is unusable (refused, cut off). */
  usage?: ModelUsage;
}

/**
 * `quota` = provider says the daily/free allocation is used up; retrying won't help.
 * `credit` = the paid account is out of credit (Anthropic billing); not retried until it is topped up.
 * `config` = the provider rejected the request itself (bad key, no permission, unknown model,
 * blocked region); every call fails the same way until the deployment is fixed, so it isn't
 * retried either.
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: "quota" | "credit" | "config" | "rate_limited" | "unavailable" | "bad_reply",
    readonly details: ProviderErrorDetails = {},
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
