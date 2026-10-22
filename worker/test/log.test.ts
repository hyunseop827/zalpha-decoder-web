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
    expect(line("model_call", { provider: "anthropic", ok: false, error: "credit" }).msg).toContain("크레딧이 떨어졌거나");
    expect(line("model_call", { provider: "anthropic", fallback: "free_cap", ok: false, error: "credit" }).msg).toContain(
      "보조로 부른 Claude의 크레딧",
    );
    // A first outage is retried; only the second one reaches the visitor.
    expect(line("model_call", { provider: "anthropic", attempt: 1, ok: false, error: "unavailable" }).msg).toContain("한 번 더 불러요");
    expect(line("model_call", { provider: "anthropic", attempt: 2, ok: false, error: "unavailable" }).msg).toContain("재시도에서도");
    expect(line("model_skipped", { provider: "anthropic", reason: "no_key" }).msg).toContain("키를 바로 넣으세요");
    expect(line("model_call", { provider: "anthropic", ok: false, error: "rate_limited" }).msg).toContain("요청 한도(429)");
    expect(line("model_call", { provider: "anthropic", ok: false, error: "bad_reply" })).not.toHaveProperty("msg");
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

  it("tells a full Claude cap from a failing Claude on fallback_warning", () => {
    expect(line("fallback_warning", { n: 5, paid: 400, cap: 400 }).msg).toBe(
      "Claude 하루 상한이 차서(400/400) 보조 모델(Gemma)이 대신 답하고 있어요. 오늘(UTC 날짜) Gemma 호출은 5번이에요. Claude 상한은 한국 시간 자정에 초기화돼요.",
    );
    const failing = line("fallback_warning", { n: 3, paid: 12, cap: 400 }).msg;
    expect(failing).toContain("Claude가 답하지 못해 보조 모델(Gemma)을 3번 불렀어요");
    expect(failing).toContain("model_call");
    // 00:00-09:00 KST: last night's full cap explains the calls, not a failing Claude.
    expect(line("fallback_warning", { n: 30, paid: 2, paid_yesterday: 400, cap: 400 }).msg).toContain(
      "어제(한국 날짜) Claude 하루 상한이 찼어요(400/400)",
    );
    expect(line("fallback_warning", { n: 30, paid: 2, paid_yesterday: 12, cap: 400 }).msg).toContain("Claude가 답하지 못해");
    // PAID_DAILY_LIMIT=0 pauses new decodes; earlier backup calls weren't a full cap.
    expect(line("fallback_warning", { n: 3, paid: 0, cap: 0 }).msg).toContain("Claude가 답하지 못해");
  });

  it("explains a Turnstile failure on our side, not a visitor's", () => {
    const refused = (turnstile: string) => line("decode", { cache: "miss", rejected: "turnstile", turnstile }).msg;
    expect(refused("no_secret")).toContain("TURNSTILE_SECRET_KEY가 없어요");
    expect(refused("missing-input-secret")).toContain("TURNSTILE_SECRET_KEY가 없어요");
    expect(refused("invalid-input-secret")).toContain("TURNSTILE_SECRET_KEY가 틀렸어요");
    expect(refused("invalid-input-response,invalid-input-secret")).toContain("TURNSTILE_SECRET_KEY가 틀렸어요");
    for (const reason of ["network", "siteverify_timeout", "http_503", "http_500", "internal-error"]) {
      expect(refused(reason)).toContain("Turnstile 확인 서버");
    }
    expect(refused("siteverify_timeout")).toContain("5초");
    const visitorSide = ["missing", "timeout-or-duplicate", "invalid-input-response", "hostname_mismatch", "action_mismatch"];
    for (const reason of [...visitorSide, "rejected", "http_400"]) expect(refused(reason)).toBeUndefined();
    // Only a Turnstile refusal (or a foreign origin): other rejected decodes are left alone here.
    expect(line("decode", { cache: "miss", rejected: "daily_limit" })).not.toHaveProperty("msg");
    expect(line("decode", { rejected: "forbidden_origin", origin: "evil.example" }).msg).toContain("ALLOWED_ORIGINS");

    // A hit is still served, but its count waits on the same check.
    expect(line("count", { cache: "hit", counted: 0, turnstile: "network" }).msg).toContain("집계되지 않아요");
    expect(line("count", { cache: "hit", counted: 0, turnstile: "missing" })).not.toHaveProperty("msg");
    expect(line("count", { cache: "miss", counted: 1, turnstile: "ok" })).not.toHaveProperty("msg");
  });
});
