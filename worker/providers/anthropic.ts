import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { ModelOutputSchema } from "../schema";
import { type ModelAdapter, type ModelReply, type ModelRequest, ProviderError } from "./types";

export class AnthropicAdapter implements ModelAdapter {
  readonly provider = "anthropic" as const;
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    readonly model: string,
  ) {
    // No SDK retries: runDecode retries once and reserves a paid slot per attempt, so
    // PAID_DAILY_LIMIT is a hard bound on billed calls.
    this.client = new Anthropic({ apiKey, maxRetries: 0, timeout: 25_000 });
  }

  async generate({ system, user }: ModelRequest): Promise<ModelReply> {
    let response;
    try {
      response = await this.client.messages.parse({
        model: this.model,
        max_tokens: 2048,
        // The system prompt is identical on every call, so cache it (Haiku 5.5 minimum is 512 tokens).
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
        // Short, well-specified task: low effort lets the model skip most thinking.
        output_config: { effort: "low", format: zodOutputFormat(ModelOutputSchema) },
      });
    } catch (err) {
      throw classify(err);
    }

    if (response.stop_reason === "refusal") throw new ProviderError("refusal", "bad_reply");
    if (response.stop_reason === "max_tokens") throw new ProviderError("hit max_tokens", "bad_reply");

    const text = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    return {
      // Re-validated (with language checks) by parseModelOutput either way.
      output: response.parsed_output ?? text,
      usage: {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        cache_read_input_tokens: response.usage.cache_read_input_tokens ?? undefined,
      },
    };
  }
}

function classify(err: unknown): ProviderError {
  if (err instanceof Anthropic.RateLimitError) return new ProviderError(err.message, "rate_limited");
  if (err instanceof Anthropic.APIError) return new ProviderError(`${err.status}: ${err.message}`, "unavailable");
  return new ProviderError(err instanceof Error ? err.message : String(err), "unavailable");
}
