import { AnthropicAdapter } from "./anthropic";
import type { ModelAdapter } from "./types";
import { WorkersAiAdapter } from "./workers-ai";

export type { ModelAdapter } from "./types";
export { ProviderError } from "./types";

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
      const key = (env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY;
      if (!key) throw new Error("MODEL_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set");
      return new AnthropicAdapter(key, env.ANTHROPIC_MODEL || "claude-haiku-5-5");
    }
    default:
      throw new Error(`Unknown MODEL_PROVIDER: ${env.MODEL_PROVIDER}`);
  }
}
