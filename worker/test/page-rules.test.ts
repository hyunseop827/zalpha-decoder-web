import { describe, expect, it } from "vitest";
import {
  ERRORS,
  GENERIC_ERROR,
  TIMED_OUT,
  errorMessage,
  failureCode,
  isPunctuationOnly,
  msLeft,
  raceTimeout,
} from "../../src/scripts/page-rules";
import type { ErrorCode } from "../http";
import { normalizeInput } from "../text";

// Every server code; the Record type makes the typecheck fail when worker/http.ts gains one.
const SERVER_CODES = Object.keys({
  not_found: 0,
  method_not_allowed: 0,
  forbidden_origin: 0,
  payload_too_large: 0,
  invalid_json: 0,
  invalid_input: 0,
  turnstile_failed: 0,
  daily_limit: 0,
  daily_cap_reached: 0,
  new_decodes_paused: 0,
  quota_exhausted: 0,
  model_busy: 0,
  model_unavailable: 0,
  refused: 0,
  decode_failed: 0,
  storage_limit: 0,
  internal: 0,
} satisfies Record<ErrorCode, 0>) as ErrorCode[];

const serverError = (code: string) => ({ error: { code, message: "..." } });

describe("failureCode", () => {
  it("keeps known server codes", () => {
    expect(failureCode(403, serverError("forbidden_origin"))).toBe("forbidden_origin");
    expect(failureCode(500, serverError("internal"))).toBe("internal");
    expect(failureCode(503, serverError("model_busy"))).toBe("model_busy");
    expect(failureCode(503, serverError("model_unavailable"))).toBe("model_unavailable");
    expect(failureCode(403, serverError("turnstile_failed"))).toBe("turnstile_failed");
    expect(failureCode(429, serverError("daily_limit"))).toBe("daily_limit");
    expect(failureCode(400, serverError("invalid_input"))).toBe("invalid_input");
  });

  it("falls back to the status for unknown codes and non-JSON bodies", () => {
    // Codes a request from the page never earns on its own.
    expect(failureCode(400, serverError("invalid_json"))).toBe("http_4xx");
    expect(failureCode(413, serverError("payload_too_large"))).toBe("http_4xx");
    expect(failureCode(404, serverError("not_found"))).toBe("http_4xx");
    expect(failureCode(405, serverError("method_not_allowed"))).toBe("http_4xx");
    // A code from a newer server, or a property name that isn't a code.
    expect(failureCode(503, serverError("brand_new"))).toBe("http_5xx");
    expect(failureCode(400, serverError("toString"))).toBe("http_4xx");
    expect(failureCode(400, { error: { code: 5 } })).toBe("http_4xx");
    // HTML error pages (Cloudflare, a WAF rule) and wifi login pages read as null.
    expect(failureCode(403, null)).toBe("http_4xx");
    expect(failureCode(404, null)).toBe("http_4xx");
    expect(failureCode(429, null)).toBe("http_429");
    expect(failureCode(500, null)).toBe("internal");
    for (const status of [501, 502, 503, 504, 520, 522, 524]) expect(failureCode(status, null)).toBe("http_5xx");
    expect(failureCode(200, null)).toBe("bad_response");
    expect(failureCode(200, {})).toBe("bad_response");
    expect(failureCode(200, "<html>")).toBe("bad_response");
    expect(failureCode(200, [])).toBe("bad_response");
  });

  it("gives every outcome a Korean message", () => {
    const bodies: unknown[] = [null, {}, ...SERVER_CODES.map(serverError), serverError("brand_new")];
    for (let status = 200; status < 600; status++) {
      for (const body of bodies) {
        const code = failureCode(status, body);
        expect(ERRORS[code], `${status} ${JSON.stringify(body)}`).toMatch(/[가-힣]/);
        expect(errorMessage(code)).toBe(ERRORS[code]);
      }
    }
  });
});

describe("errorMessage", () => {
  it("names the new codes", () => {
    expect(errorMessage("forbidden_origin")).toContain("이 주소에서는");
    expect(errorMessage("internal")).toContain("서버에서 오류");
    expect(errorMessage("http_429")).toContain("1분쯤");
    expect(errorMessage("bad_response")).toContain("와이파이 로그인");
    expect(errorMessage("timeout")).toContain("너무 오래");
    expect(errorMessage("network")).toContain("인터넷 연결");
  });

  it("falls back to the generic message for anything else", () => {
    expect(errorMessage("unknown")).toBe(GENERIC_ERROR);
    expect(errorMessage("Cannot read properties of undefined")).toBe(GENERIC_ERROR);
    expect(errorMessage("toString")).toBe(GENERIC_ERROR);
    expect(errorMessage("__proto__")).toBe(GENERIC_ERROR);
  });
});

/** What the server does with the text: refuses it as invalid_input when normalizeInput empties it. */
const serverRefuses = (text: string) => text.trim() !== "" && normalizeInput(text) === "";

describe("isPunctuationOnly", () => {
  it("flags punctuation-only input", () => {
    for (const text of ["???", "!!!", "...", "~~~", "「」", "'''", "... ?", "？？", "´´", "“”", "…", "。、", "——"]) {
      expect(isPunctuationOnly(text), text).toBe(true);
    }
  });

  it("lets real input through", () => {
    for (const text of [":)", "💀", "---", "ㅋ", "a?", "1,", "１.２", "?!ㅋ", "<3", "-_-", "^^", "ㅠㅠ...", "#", "*"]) {
      expect(isPunctuationOnly(text), text).toBe(false);
    }
    // Blank input gets the empty-input message first.
    expect(isPunctuationOnly("")).toBe(false);
    expect(isPunctuationOnly("   ")).toBe(false);
    expect(isPunctuationOnly("\u3000")).toBe(false);
  });

  it("agrees with normalizeInput on every character", () => {
    const mismatches: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (isPunctuationOnly(ch) !== serverRefuses(ch)) mismatches.push(`U+${cp.toString(16).toUpperCase()}`);
    }
    expect(mismatches).toEqual([]);
    // About a second for 1.1 million characters; the room is for a busy machine.
  }, 20_000);

  it("agrees with normalizeInput on pairs of characters", () => {
    const emptied: string[] = [];
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if (serverRefuses(String.fromCharCode(cp))) emptied.push(String.fromCharCode(cp));
    }
    expect(emptied).toContain("?");
    // Letters, digits and symbols next to the punctuation; U+0301 is a combining accent.
    const others = [" ", "a", "Z", "ㅋ", "한", "1", "-", ":", ")", "_", "💀", "\u0301", "\u3000"];
    const chars = [...emptied, ...others];
    const mismatches: string[] = [];
    for (const a of chars) {
      for (const b of chars) {
        if (isPunctuationOnly(a + b) !== serverRefuses(a + b)) mismatches.push(JSON.stringify(a + b));
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe("raceTimeout", () => {
  it("returns the value when the promise wins", async () => {
    expect(await raceTimeout(Promise.resolve(1), 1000)).toBe(1);
    const late = new Promise((resolve) => setTimeout(() => resolve("late but in time"), 5));
    expect(await raceTimeout(late, 1000)).toBe("late but in time");
  });

  it("gives up on a promise that never settles", async () => {
    expect(await raceTimeout(new Promise(() => {}), 10)).toBe(TIMED_OUT);
  });

  it("still takes an already settled promise at 0 ms", async () => {
    // A decode after the Turnstile script has loaded: no time left, but nothing to wait for.
    expect(await raceTimeout(Promise.resolve("loaded"), 0)).toBe("loaded");
    expect(await raceTimeout(new Promise(() => {}), 0)).toBe(TIMED_OUT);
  });

  it("passes a rejection through", async () => {
    await expect(raceTimeout(Promise.reject(new Error("no")), 1000)).rejects.toThrow("no");
  });
});

describe("msLeft", () => {
  it("counts from when the wait started, never below 0", () => {
    // The Turnstile script started loading at 1000 (the first focus) with a 10 s limit.
    expect(msLeft(1000, 10_000, 1000)).toBe(10_000);
    expect(msLeft(1000, 10_000, 7000)).toBe(4000);
    expect(msLeft(1000, 10_000, 11_000)).toBe(0);
    expect(msLeft(1000, 10_000, 60_000)).toBe(0);
  });
});
