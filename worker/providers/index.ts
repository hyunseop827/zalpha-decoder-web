import { AnthropicAdapter } from "./anthropic";
import type { ModelAdapter, ProviderName } from "./types";
import { WorkersAiAdapter } from "./workers-ai";

export type { ModelAdapter, ProviderName } from "./types";
export { ProviderError } from "./types";

const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";
const PROVIDERS: readonly ProviderName[] = ["workers-ai", "anthropic"];

/** A Worker secret, so it isn't in the generated Env type. Empty counts as not set. */
export function anthropicKey(env: Env): string | undefined {
  return (env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY || undefined;
}

/**
 * MODEL_PROVIDER: "workers-ai" (free quota; the default when empty) or "anthropic" (paid).
 * Anything else is a deployment mistake and throws.
 */
export function primaryProvider(env: Env): ProviderName {
  const name = (env.MODEL_PROVIDER ?? "").trim() || "workers-ai";
  if (!PROVIDERS.includes(name as ProviderName)) throw new Error(`Unknown MODEL_PROVIDER: ${env.MODEL_PROVIDER}`);
  return name as ProviderName;
}

/**
 * MODEL_FALLBACK: the other provider, asked when the primary can't answer. Empty, unknown, or the
 * primary itself means no backup.
 */
export function backupProvider(env: Env, primary: ProviderName): ProviderName | undefined {
  const name = (env.MODEL_FALLBACK ?? "").trim();
  return name !== primary && PROVIDERS.includes(name as ProviderName) ? (name as ProviderName) : undefined;
}

/** The adapter for `provider`. Anthropic needs ANTHROPIC_API_KEY; askModels checks first. */
export function createAdapter(env: Env, provider: ProviderName): ModelAdapter {
  if (provider === "workers-ai") {
    return new WorkersAiAdapter(
      env.AI,
      env.WORKERS_AI_MODEL,
      (env.WORKERS_AI_JSON_MODE || "off") as "off" | "json_object" | "json_schema",
    );
  }
  const key = anthropicKey(env);
  if (!key) throw new Error("Anthropic model requested but ANTHROPIC_API_KEY is not set");
  return new AnthropicAdapter(key, env.ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL);
}
