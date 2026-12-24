// Page rules that don't touch the DOM, so worker/test/page-rules.test.ts can test them.
// Keep this file free of regex lookbehind: it ships in the page bundle, and Safari before 16.4
// can't parse it (the whole page script would stop).
import type { ErrorCode } from "../../worker/http";
import { MAX_INPUT_CHARS } from "../../worker/text";

/** Failures the page names itself: no answer at all, or an answer without a server code it knows. */
export type PageErrorCode = "network" | "timeout" | "http_429" | "http_4xx" | "http_5xx" | "bad_response";

// Server codes a request from this page never earns on its own (a bad body, a wrong method or
// path); if one does come back, the status picks the message.
type UnshownServerCode = "invalid_json" | "payload_too_large" | "method_not_allowed" | "not_found";

export type FailureCode = Exclude<ErrorCode, UnshownServerCode> | PageErrorCode;

// A new server code in worker/http.ts fails the typecheck here until it has a message.
export const ERRORS = {
  // The page checks emptiness, length and punctuation itself; this one is for a tab opened before a deploy.
  invalid_input: `글자를 넣어 1~${MAX_INPUT_CHARS}자로 입력해 주세요. 문장부호만으로는 디코드할 수 없어요.`,
  forbidden_origin: "이 주소에서는 지금 디코드할 수 없어요. 사이트 설정 문제라 다시 시도해도 같아요.",
  turnstile_failed: "자동 요청 확인에 실패했어요. 잠시 후 다시 시도해 주세요.",
  // The per-person limit resets at Korean midnight; the Workers AI cap and quota at 00:00 UTC (09:00 KST).
  daily_limit:
    "오늘 새로 디코드할 수 있는 횟수를 다 썼어요. 한국 시간 자정에 다시 열려요. 이미 디코드된 표현은 계속 볼 수 있어요.",
  // Workers AI is the only model since 2026-12-22, so the only cap a visitor can hit is its cap and
  // 09:00 is the only reset. The Claude cap resets at Korean midnight: when Anthropic is a primary
  // or backup model again, this text needs both times again (it was "자정이나 오전 9시에").
  daily_cap_reached:
    "오늘 새 번역 한도가 다 찼어요. 이미 번역된 표현은 계속 볼 수 있어요. 한국 시간 오전 9시에 다시 열려요.",
  new_decodes_paused: "지금은 새 번역을 잠시 멈췄어요. 이미 번역된 표현은 계속 볼 수 있어요.",
  quota_exhausted: "오늘 무료 처리량을 모두 썼어요. 한국 시간 오전 9시에 다시 열려요.",
  model_busy: "지금 요청이 많아요. 잠시 후 다시 시도해 주세요.",
  model_unavailable: "지금 번역 모델에 연결하지 못했어요. 잠시 후 다시 시도해 주세요. 이미 번역된 표현은 계속 볼 수 있어요.",
  refused: "이 문장은 번역하지 않아요. 욕설이나 혐오 표현처럼 다루기 어려운 내용이 있으면 답하지 않도록 되어 있어요.",
  decode_failed: "이 문장은 디코드하지 못했어요. 표현을 조금 바꿔서 다시 시도해 주세요.",
  storage_limit: "오늘 서버 사용 한도에 닿았어요. 한국 시간 오전 9시에 다시 열려요.",
  internal: "서버에서 오류가 났어요. 잠시 뒤에도 같으면 서버 쪽을 고쳐야 하는 문제예요.",
  network: "인터넷 연결을 확인하고 다시 시도해 주세요.",
  // No answer within DECODE_TIMEOUT_MS (app.ts).
  timeout: "응답이 너무 오래 걸렸어요. 잠시 후 다시 시도해 주세요. 이미 번역된 표현은 계속 볼 수 있어요.",
  // Not JSON or not a code we know: a Cloudflare error page, a WAF rule, a wifi login page.
  http_429: "요청이 너무 잦아요. 1분쯤 기다렸다가 다시 시도해 주세요.",
  http_4xx: "요청을 처리하지 못했어요. 페이지를 새로 고친 뒤 다시 시도해 주세요.",
  http_5xx: "서버가 응답하지 않았어요. 잠시 후 다시 시도해 주세요.",
  bad_response: "응답을 읽지 못했어요. 와이파이 로그인 화면이 떠 있지 않은지 확인하고 다시 시도해 주세요.",
} satisfies Record<FailureCode, string>;

export const GENERIC_ERROR = "문제가 생겼어요. 잠시 후 다시 시도해 주세요.";

function isFailureCode(code: unknown): code is FailureCode {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(ERRORS, code);
}

/**
 * Why a /api/decode response is not a result: the server's error code when the page has a
 * message for it, otherwise a guess from the status (the body may not be JSON at all).
 */
export function failureCode(status: number, body: unknown): FailureCode {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  if (isFailureCode(code)) return code;
  if (status === 429) return "http_429";
  if (status === 500) return "internal";
  if (status > 500) return "http_5xx";
  if (status >= 400) return "http_4xx";
  // A 2xx (or a redirect that ended somewhere else) without renderings.
  return "bad_response";
}

/** The Korean message for a failure code; anything unexpected gets the generic one. */
export function errorMessage(code: string): string {
  return isFailureCode(code) ? ERRORS[code] : GENERIC_ERROR;
}

// What normalizeInput (worker/text.ts) turns into spaces when nothing else is around it:
// whitespace, sentence punctuation, quote marks and apostrophes. normalizeInput needs lookbehind
// for the apostrophes and periods it keeps inside words and numbers; a string of only these
// characters has none of those, so a plain character class gives the same answer. A test
// compares the two on every Unicode character.
const NOTHING_TO_DECODE = /^[\s.,!?¡¿…‥~〜。、"“”„‟«»「」『』—–'‘’ʼ`´]*$/u;

/** True for input like "???" or "「」": normalizeInput leaves nothing, so the server would refuse it. */
export function isPunctuationOnly(text: string): boolean {
  // The same first steps as normalizeInput: NFC (U+1FEF becomes "`"), then full-width ASCII ("？").
  const folded = text.normalize("NFC").replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  return folded.trim() !== "" && NOTHING_TO_DECODE.test(folded);
}

export const TIMED_OUT = Symbol("timed out");

/** The promise's value, or TIMED_OUT if it hasn't settled within `ms`. A settled promise wins even at 0 ms. */
export function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** What is left of a `limitMs` budget that started at `startedAt`, never below 0. */
export function msLeft(startedAt: number, limitMs: number, now: number): number {
  return Math.max(0, startedAt + limitMs - now);
}
