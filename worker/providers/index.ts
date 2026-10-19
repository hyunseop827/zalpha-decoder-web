import { AnthropicAdapter } from "./anthropic";
import type { ModelAdapter } from "./types";
import { WorkersAiAdapter } from "./workers-ai";

export type { ModelAdapter } from "./types";
export { ProviderError } from "./types";

const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";

/** A Worker secret, so it isn't in the generated Env type. Empty counts as not set. */
export function anthropicKey(env: Env): string | undefined {
  return (env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY || undefined;
}

/** MODEL_PROVIDER picks the adapter: "workers-ai" (default, free quota) or "anthropic" (paid). */
export function createAdapter(env: Env): ModelAdapter {
  switch (env.MODEL_PROVIDER || "workers-ai") {
    case "workers-ai":
      return new WorkersAiAdapter(
        env.AI,
        env.WORKERS_AI_MODEL,
        (env.WORKERS_AI_JSON_MODE || "off") as "off" | "json_object" | "json_schema",
      );
    case "anthropic": {
      const key = anthropicKey(env);
      if (!key) throw new Error("MODEL_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set");
      return new AnthropicAdapter(key, env.ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL);
    }
    default:
      throw new Error(`Unknown MODEL_PROVIDER: ${env.MODEL_PROVIDER}`);
  }
}

/**
 * The paid overflow model (MODEL_FALLBACK="anthropic"). handleDecode checks first that the
 * overflow is on, the key is set and PAID_DAILY_LIMIT has a slot left.
 */
export function createFallbackAdapter(env: Env): ModelAdapter {
  const key = anthropicKey(env);
  if (!key) throw new Error("MODEL_FALLBACK=anthropic but ANTHROPIC_API_KEY is not set");
  return new AnthropicAdapter(key, env.ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL);
}
