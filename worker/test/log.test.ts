import { describe, expect, it, vi } from "vitest";
import { log } from "../log";

function line(event: string, fields?: Record<string, unknown>) {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    log(event, fields);
    return JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
  } finally {
    spy.mockRestore();
  }
}

describe("log", () => {
  it("adds a Korean msg to errors and warnings only", () => {
    expect(line("count_error", { key: "k", message: "boom" })).toEqual({
      event: "count_error",
      key: "k",
      message: "boom",
      msg: "표현 집계에 실패했어요. 디코드 응답은 정상이에요.",
    });
    expect(line("model_call", { ok: false, error: "config" }).msg).toContain("API 키");
    expect(line("model_call", { ok: false, error: "unavailable" })).not.toHaveProperty("msg");
    expect(line("model_call", { provider: "anthropic", ok: false, error: "unavailable" }).msg).toContain("Claude");
    expect(line("model_call", { provider: "anthropic", ok: false, error: "rate_limited" }).msg).toContain("Claude");
    expect(line("model_call", { provider: "anthropic", fallback: "free_cap", ok: false, error: "unavailable" }).msg).toContain(
      "보조로 부른 Claude",
    );
    expect(line("model_call", { ok: true })).not.toHaveProperty("msg");
    expect(line("reserve_error", { provider: "anthropic", attempt: 2, message: "boom" }).msg).toContain("D1 오류");
    expect(line("reserve_error", { provider: "workers-ai", fallback: "paid_failed", attempt: 2 }).msg).toContain("보조 모델의 재시도");
    expect(line("decode_error", { provider: "anthropic", message: "boom" }).msg).toContain("예상하지 못한 오류");
    expect(line("decode_error", { provider: "workers-ai", fallback: "paid_failed" }).msg).toContain("보조 모델로");
    expect(line("decode", { cache: "hit" })).toEqual({ event: "decode", cache: "hit" });
  });
});
