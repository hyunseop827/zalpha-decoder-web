import { describe, expect, it, vi } from "vitest";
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

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const apiError = (status: number, type: string, message: string, headers: Record<string, string> = {}) =>
  json(status, { type: "error", error: { type, message } }, headers);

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
    [400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API."],
    [402, "billing_error", "Payment required"],
    // The Console's usage (spend) limit: the money ran out too, for the "limits" rule.
    [400, "invalid_request_error", "You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC."],
  ])("calls a %i about credit a credit error, not worth a retry", async (status, type, text) => {
    const err = await failure(fakeApi([apiError(status, type, text)]).adapter);
    expect(err.kind).toBe("credit");
    expect(err.message).toContain(text);
  });

  it.each([
    [401, "authentication_error", "invalid x-api-key"],
    [400, "invalid_request_error", "messages: roles must alternate"],
    [403, "permission_error", "Your API key does not have permission to use the specified resource."],
    [403, "forbidden", "Request not allowed"], // what a blocked region (Cloudflare's Hong Kong colo) got
    [404, "not_found_error", "model: claude-test"],
  ])("calls a %i a config error", async (status, type, text) => {
    const err = await failure(fakeApi([apiError(status, type, text)]).adapter);
    expect(err.kind).toBe("config");
    // The SDK puts the status and the API's error body in the message; runDecode logs it.
    expect(err.message).toMatch(new RegExp(`^${status} `));
    expect(err.message).toContain(text);
  });

  it.each([
    [408, "timeout_error", "unavailable"],
    [500, "api_error", "unavailable"],
    [529, "overloaded_error", "unavailable"],
  ])("calls a %i %s worth a retry (%s)", async (status, type, kind) => {
    const err = await failure(fakeApi([apiError(status, type, "try later", { "retry-after": "12" })]).adapter);
    expect(err.kind).toBe(kind);
    expect(err.details).toEqual({});
  });

  it.each([
    ["12", 12],
    ["1.5", 2], // rounded up
    [" 30 ", 30],
    ["3600", 600], // capped at 10 minutes
    ["0", undefined],
    ["-5", undefined],
    ["soon", undefined],
    ["Wed, 21 Oct 2026 07:28:00 GMT", undefined], // the date form is ignored
    [undefined, undefined],
  ])("calls a 429 rate_limited with no retry, retry-after %o → %o", async (header, retryAfter) => {
    const headers: Record<string, string> = header === undefined ? {} : { "retry-after": header };
    const err = await failure(fakeApi([apiError(429, "rate_limit_error", "slow down", headers)]).adapter);
    expect(err.kind).toBe("rate_limited");
    expect(err.details).toEqual({ noRetry: true, retryAfter });
  });

  it("calls a network failure unavailable", async () => {
    const fetch = (async () => {
      throw new TypeError("network down");
    }) as typeof globalThis.fetch;
    const err = await failure(new AnthropicAdapter("test-key-not-real", "claude-test", fetch));
    expect(err.kind).toBe("unavailable");
  });

  it("calls a refusal a bad reply worth one retry with the site's context, and keeps its billed usage", async () => {
    const err = await failure(fakeApi([message("", "refusal")]).adapter);
    expect(err.kind).toBe("bad_reply");
    expect(err.details).toEqual({
      refusal: true,
      feedback: expect.stringContaining("everyday slang"),
      usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 1000 },
    });
    expect(err.details.noRetry).toBeUndefined();
  });

  it("calls a cut-off reply a bad reply worth a retry with a note, and keeps its billed usage", async () => {
    const err = await failure(fakeApi([message("{", "max_tokens")]).adapter);
    expect(err.kind).toBe("bad_reply");
    expect(err.details.noRetry).toBeUndefined();
    expect(err.details.feedback).toContain("cut off");
    expect(err.details.usage).toEqual({ input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 1000 });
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

  it("makes one call, not two, on a 429, and keeps its retry-after", async () => {
    const { adapter, bodies } = fakeApi([
      apiError(429, "rate_limit_error", "Number of request tokens has exceeded your per-minute rate limit", { "retry-after": "12" }),
      message(koOutput()),
    ]);
    let retries = 0;
    const beforeRetry = async () => {
      retries++;
      return true;
    };
    const err = await runDecode(adapter, "it's giving", "en-ko", {}, { beforeRetry }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DecodeFailedError);
    expect((err as DecodeFailedError).kind).toBe("rate_limited");
    expect((err as DecodeFailedError).retryAfter).toBe(12);
    expect(bodies).toHaveLength(1);
    expect(retries).toBe(0); // no second paid slot reserved
  });

  it("asks again once after a refusal, with the site's context, and logs the refusal's billed tokens", async () => {
    const { adapter, bodies } = fakeApi([message("", "refusal"), message(koOutput())]);
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    let run: Awaited<ReturnType<typeof runDecode>>;
    let lines: Record<string, unknown>[];
    try {
      run = await runDecode(adapter, "it's giving", "en-ko");
      lines = spy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    } finally {
      spy.mockRestore();
    }
    expect(run.attempts).toBe(2);
    expect(run.usage).toHaveLength(2); // the refusal was billed too
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.messages[0].content).not.toContain("declined");
    expect(bodies[1]!.messages[0].content).toContain("Your previous reply was declined");
    expect(lines[0]).toEqual(
      expect.objectContaining({ event: "model_call", attempt: 1, error: "bad_reply", message: "refusal", input_tokens: 1200 }),
    );
  });

  it("gives up after a second refusal and marks the failure as refused", async () => {
    const { adapter, bodies } = fakeApi([message("", "refusal"), message("", "refusal")]);
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    let err: unknown;
    try {
      err = await runDecode(adapter, "it's giving", "en-ko").catch((e: unknown) => e);
    } finally {
      spy.mockRestore();
    }
    expect(err).toBeInstanceOf(DecodeFailedError);
    const failed = err as DecodeFailedError;
    expect(failed.kind).toBe("bad_reply");
    expect(failed.refused).toBe(true);
    expect(failed.replied).toBe(true);
    expect(bodies).toHaveLength(2);
  });

  it.each([
    ["an invalid reply", "not json at all"],
    ["a cut-off reply", "max_tokens"],
    ["an outage", "529"],
  ])("does not call a refusal final when it first comes after %s (no context retry yet)", async (_, first) => {
    const firstReply =
      first === "529" ? apiError(529, "overloaded_error", "busy") : first === "max_tokens" ? message("{", "max_tokens") : message(first);
    const { adapter, bodies } = fakeApi([firstReply, message("", "refusal")]);
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    let err: unknown;
    try {
      err = await runDecode(adapter, "it's giving", "en-ko").catch((e: unknown) => e);
    } finally {
      spy.mockRestore();
    }
    const failed = err as DecodeFailedError;
    expect(failed.kind).toBe("bad_reply");
    expect(failed.refused).toBe(false);
    expect(bodies).toHaveLength(2);
  });

  it("makes one call, not two, when the credit is used up", async () => {
    const { adapter, bodies } = fakeApi([apiError(402, "billing_error", "Payment required"), message(koOutput())]);
    const err = await runDecode(adapter, "it's giving", "en-ko").catch((e: unknown) => e);
    expect((err as DecodeFailedError).kind).toBe("credit");
    expect(bodies).toHaveLength(1);
  });

  it("retries a cut-off reply with a note to keep it short", async () => {
    const { adapter, bodies } = fakeApi([message("{", "max_tokens"), message(koOutput())]);
    const run = await runDecode(adapter, "it's giving", "en-ko");
    expect(run.attempts).toBe(2);
    expect(run.output).toEqual(koOutput());
    expect(run.usage).toHaveLength(2); // the cut-off reply was billed too
    expect(bodies[0]!.messages[0].content).not.toContain("rejected");
    const retry = bodies[1]!.messages[0].content;
    expect(retry).toContain("Your previous answer was rejected:");
    expect(retry).toContain("- Your answer was cut off at the length limit.");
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
