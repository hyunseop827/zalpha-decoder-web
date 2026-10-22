import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedHostnames } from "../http";
import { verifyTurnstile } from "../turnstile";

const SECRET = "0x4AAAAAAAreal-looking-secret";
const EXPECTED = { hostnames: ["zalpha-decoder-web.hs827.workers.dev"], action: "decode" };

/** siteverify answers with `reply` (success plus whatever else is given). */
function siteverify(reply: Record<string, unknown>) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true, ...reply }));
}

afterEach(() => vi.restoreAllMocks());

describe("verifyTurnstile", () => {
  it("says why it failed without calling siteverify", async () => {
    expect(await verifyTurnstile("token", undefined, null)).toEqual({ ok: false, reason: "no_secret" });
    expect(await verifyTurnstile(undefined, "secret", null)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyTurnstile("", "secret", null)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyTurnstile("x".repeat(2049), "secret", null)).toEqual({ ok: false, reason: "missing" });
  });

  it("accepts a token solved on our hostname for the decode action", async () => {
    siteverify({ hostname: "zalpha-decoder-web.hs827.workers.dev", action: "decode" });
    expect(await verifyTurnstile("token", SECRET, "203.0.113.7", EXPECTED)).toEqual({ ok: true, reason: "ok" });
  });

  it("refuses a token solved on another hostname or for another action", async () => {
    siteverify({ hostname: "evil.example", action: "decode" });
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED)).toEqual({ ok: false, reason: "hostname_mismatch" });
    vi.restoreAllMocks();
    siteverify({ hostname: "zalpha-decoder-web.hs827.workers.dev", action: "login" });
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED)).toEqual({ ok: false, reason: "action_mismatch" });
    vi.restoreAllMocks();
    siteverify({ hostname: "zalpha-decoder-web.hs827.workers.dev" });
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED)).toEqual({ ok: false, reason: "action_mismatch" });
  });

  it("skips the hostname check when no origins are configured", async () => {
    siteverify({ hostname: "localhost", action: "decode" });
    expect(await verifyTurnstile("token", SECRET, null, { hostnames: [], action: "decode" })).toEqual({
      ok: true,
      reason: "ok",
    });
  });

  it("doesn't check hostname or action for Cloudflare's dummy secrets (local development)", async () => {
    siteverify({ hostname: "example.com" });
    expect(await verifyTurnstile("XXXX.DUMMY.TOKEN.XXXX", "1x0000000000000000000000000000000AA", null, EXPECTED)).toEqual({
      ok: true,
      reason: "ok",
    });
  });

  it("passes siteverify's own error codes through", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] }),
    );
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED)).toEqual({ ok: false, reason: "timeout-or-duplicate" });
  });

  it("gives up on a siteverify that doesn't answer in time, and refuses", async () => {
    let signal: AbortSignal | undefined;
    // A siteverify that never answers: only the abort ends the request, as with a real fetch.
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      signal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal?.reason)));
    });
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED, 20)).toEqual({ ok: false, reason: "siteverify_timeout" });
    expect(signal?.aborted).toBe(true);
  });

  it("gives up on a siteverify that stalls while sending its body", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const signal = init?.signal ?? undefined;
      const body = new ReadableStream({
        start(controller) {
          signal?.addEventListener("abort", () => controller.error(signal.reason));
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    });
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED, 20)).toEqual({ ok: false, reason: "siteverify_timeout" });
  });

  it("tells a 5xx and a failed connection apart from a timeout", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("busy", { status: 503 }));
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED)).toEqual({ ok: false, reason: "http_503" });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Network connection lost."));
    expect(await verifyTurnstile("token", SECRET, null, EXPECTED)).toEqual({ ok: false, reason: "network" });
  });
});

describe("allowedHostnames", () => {
  it("takes the hostnames of ALLOWED_ORIGINS and skips what isn't a URL", () => {
    expect(allowedHostnames("https://a.example, https://b.example:8443 ,nope")).toEqual(["a.example", "b.example"]);
    expect(allowedHostnames("")).toEqual([]);
    expect(allowedHostnames(undefined)).toEqual([]);
  });
});
