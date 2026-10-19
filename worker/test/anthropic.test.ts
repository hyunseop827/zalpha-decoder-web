import { describe, expect, it } from "vitest";
import { DecodeFailedError, runDecode } from "../decode";
import { ProviderError } from "../providers";
import { AnthropicAdapter } from "../providers/anthropic";
import { koOutput } from "./fixtures";

/** Stands in for api.anthropic.com: replays canned HTTP replies and keeps each request body. */
function fakeApi(replies: Response[]) {
  const bodies: Record<string, any>[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const reply = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
    return reply.clone();
  }) as typeof globalThis.fetch;
  return { adapter: new AnthropicAdapter("test-key-not-real", "claude-test", fetch), bodies };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const apiError = (status: number, type: string, message: string) =>
  json(status, { type: "error", error: { type, message } });

const message = (output: unknown, stop_reason = "end_turn") =>
  json(200, {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }],
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 1000 },
  });

async function failure(adapter: AnthropicAdapter): Promise<ProviderError> {
  const err = await adapter.generate({ system: "s", user: "u" }).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  return err as ProviderError;
}

describe("AnthropicAdapter", () => {
  it("sends the JSON schema only and returns the reply text for runDecode to check", async () => {
    const { adapter, bodies } = fakeApi([message(koOutput())]);
    const reply = await adapter.generate({ system: "system prompt", user: "user message" });
    expect(reply.output).toBe(JSON.stringify(koOutput()));
    expect(reply.usage).toEqual({ input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 1000 });

    const body = bodies[0]!;
    expect(body.output_config.effort).toBe("low");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.output_config.format.schema.properties).toHaveProperty("renderings");
    expect(Object.keys(body.output_config.format)).toEqual(["type", "schema"]);
    expect(body.system).toEqual([{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }]);
  });

  it.each([
    [401, "authentication_error", "invalid x-api-key"],
    [400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API."],
    [402, "billing_error", "Payment required"],
    [403, "permission_error", "Your API key does not have permission to use the specified resource."],
    [404, "not_found_error", "model: claude-test"],
  ])("calls a %i a config error", async (status, type, text) => {
    const err = await failure(fakeApi([apiError(status, type, text)]).adapter);
    expect(err.kind).toBe("config");
    // The SDK puts the status and the API's error body in the message; runDecode logs it.
    expect(err.message).toMatch(new RegExp(`^${status} `));
    expect(err.message).toContain(text);
  });

  it.each([
    [429, "rate_limit_error", "rate_limited"],
    [408, "timeout_error", "unavailable"],
    [500, "api_error", "unavailable"],
    [529, "overloaded_error", "unavailable"],
  ])("calls a %i %s worth a retry (%s)", async (status, type, kind) => {
    const err = await failure(fakeApi([apiError(status, type, "try later")]).adapter);
    expect(err.kind).toBe(kind);
  });

  it("calls a network failure unavailable", async () => {
    const fetch = (async () => {
      throw new TypeError("network down");
    }) as typeof globalThis.fetch;
    const err = await failure(new AnthropicAdapter("test-key-not-real", "claude-test", fetch));
    expect(err.kind).toBe("unavailable");
  });

  it("calls a refusal or a cut-off reply a bad reply", async () => {
    expect((await failure(fakeApi([message("", "refusal")]).adapter)).kind).toBe("bad_reply");
    expect((await failure(fakeApi([message("{", "max_tokens")]).adapter)).kind).toBe("bad_reply");
  });
});

describe("runDecode with the Anthropic adapter", () => {
  it("makes one call, not two, when the key is rejected", async () => {
    const { adapter, bodies } = fakeApi([apiError(401, "authentication_error", "invalid x-api-key")]);
    let retries = 0;
    const beforeRetry = async () => {
      retries++;
      return true;
    };
    const err = await runDecode(adapter, "it's giving", "en-ko", {}, { beforeRetry }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DecodeFailedError);
    expect((err as DecodeFailedError).kind).toBe("config");
    expect(bodies).toHaveLength(1);
    expect(retries).toBe(0); // no second paid slot reserved
  });

  it("retries a reply over a length limit the API doesn't enforce, with the issue as feedback", async () => {
    const tooLong = koOutput();
    tooLong.renderings.formal.why = "가".repeat(201); // schema max is 200
    const { adapter, bodies } = fakeApi([message(tooLong), message(koOutput())]);
    const run = await runDecode(adapter, "it's giving", "en-ko");
    expect(run.attempts).toBe(2);
    expect(run.output).toEqual(koOutput());
    const retry = bodies[1]!.messages[0].content;
    expect(retry).toContain("Your previous answer was rejected:");
    expect(retry).toContain("renderings.formal.why");
  });
});
