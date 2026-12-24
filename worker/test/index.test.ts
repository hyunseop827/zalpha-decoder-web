import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { isStorageLimitError } from "../http";
import worker from "../index";
import { code, logged } from "./fixtures";

async function call(path: string, vars: Partial<Env>) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://zalpha.test${path}`), { ...env, ...vars } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe("free-plan storage limits", () => {
  it("recognizes D1's and KV's daily limit errors and nothing else", () => {
    expect(isStorageLimitError(new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit."))).toBe(true);
    expect(isStorageLimitError(new Error("Your account has exceeded D1's free tier daily row write limit"))).toBe(true);
    expect(isStorageLimitError(new Error("KV get() limit exceeded for the day."))).toBe(true);
    expect(isStorageLimitError(new Error("KV put() limit exceeded for the day."))).toBe(true);
    expect(isStorageLimitError(new Error("D1_ERROR: no such table: expression_monthly"))).toBe(false);
    expect(isStorageLimitError(new Error("429 Too Many Requests"))).toBe(false);
  });

  it("answers 503 storage_limit with retry-after until 00:00 UTC, and logs a Korean line", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-19T21:00:00Z")); // 06:00 KST: 3 hours to the reset
    try {
      const CACHE = {
        get: () => Promise.reject(new Error("KV get() limit exceeded for the day.")),
      } as unknown as KVNamespace;
      const { value: res, events } = await logged(() => call("/api/popular", { CACHE }));
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe(String(3 * 3600));
      expect(await code(res)).toBe("storage_limit");
      expect(events.at(-1)).toMatchObject({
        event: "storage_limit",
        path: "/api/popular",
        msg: expect.stringContaining("09:00"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still answers 500 internal for other errors", async () => {
    const CACHE = { get: () => Promise.reject(new Error("boom")) } as unknown as KVNamespace;
    const res = await call("/api/popular", { CACHE });
    expect(res.status).toBe(500);
    expect(await code(res)).toBe("internal");
  });
});
