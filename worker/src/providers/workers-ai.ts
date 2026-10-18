import { MODEL_OUTPUT_JSON_SCHEMA } from "../schema";
import { type ModelAdapter, type ModelReply, type ModelRequest, ProviderError } from "./types";

type JsonMode = "off" | "json_object" | "json_schema";

/**
 * Per-model request options. Reasoning models otherwise spend the whole token budget
 * thinking (finish_reason=length, empty content); this task doesn't need it.
 */
const MODEL_OPTIONS: Record<string, Record<string, unknown>> = {
  "@cf/google/gemma-4-26b-a4b-it": { chat_template_kwargs: { enable_thinking: false } },
  "@cf/qwen/qwen3-30b-a3b-fp8": { chat_template_kwargs: { enable_thinking: false } },
};

export class WorkersAiAdapter implements ModelAdapter {
  readonly provider = "workers-ai" as const;

  constructor(
    private readonly ai: Ai,
    readonly model: string,
    private readonly jsonMode: JsonMode = "off",
  ) {}

  async generate({ system, user }: ModelRequest): Promise<ModelReply> {
    const inputs: Record<string, unknown> = {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: 1400,
      temperature: 0.4,
      ...MODEL_OPTIONS[this.model],
    };
    if (this.jsonMode === "json_object") inputs.response_format = { type: "json_object" };
    if (this.jsonMode === "json_schema") {
      inputs.response_format = { type: "json_schema", json_schema: MODEL_OUTPUT_JSON_SCHEMA };
    }

    let res: unknown;
    try {
      // Model ids come from config, so they can't be checked against the generated AiModels map.
      res = await (this.ai.run as (model: string, inputs: unknown) => Promise<unknown>)(this.model, inputs);
    } catch (err) {
      throw classify(err);
    }
    return { output: replyContent(res), usage: replyUsage(res) };
  }
}

/** Workers AI models answer either `{ response }` (legacy) or OpenAI-style `{ choices: [...] }`. */
function replyContent(res: unknown): unknown {
  const r = res as {
    response?: unknown;
    choices?: { finish_reason?: string; message?: { content?: unknown; reasoning_content?: string; reasoning?: string } }[];
    usage?: unknown;
  };
  const choice = r?.choices?.[0];
  const content = choice?.message?.content ?? r?.response;
  if (content == null || content === "") {
    const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? "";
    throw new ProviderError(
      `empty reply (finish_reason=${choice?.finish_reason}, reasoning_chars=${reasoning.length}, usage=${JSON.stringify(r?.usage)})`,
      "bad_reply",
    );
  }
  return content;
}

function replyUsage(res: unknown): ModelReply["usage"] {
  const u = (res as { usage?: { prompt_tokens?: number; completion_tokens?: number; neurons?: number } })?.usage;
  return { input_tokens: u?.prompt_tokens, output_tokens: u?.completion_tokens, neurons: u?.neurons };
}

function classify(err: unknown): ProviderError {
  const message = err instanceof Error ? err.message : String(err);
  // 4006: "you have used up your daily free allocation of 10,000 neurons"
  if (/4006|neurons|daily free allocation/i.test(message)) return new ProviderError(message, "quota");
  if (/3040|429|capacity|rate limit|too many/i.test(message)) return new ProviderError(message, "rate_limited");
  return new ProviderError(message, "unavailable");
}
