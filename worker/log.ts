import { SITEVERIFY_TIMEOUT_MS } from "./turnstile";

type Fields = Record<string, unknown>;

/**
 * A Korean line (`msg`) for the owner on the events that need attention: errors and warnings.
 * Event and field names stay English, since they are what Workers Logs searches and filters on.
 */
const MESSAGES: Record<string, (f: Fields) => string | undefined> = {
  unhandled: () => "처리하지 못한 오류예요. 사용자는 500(internal)을 받았어요.",
  storage_limit: () =>
    "D1·KV 무료 플랜의 하루 한도를 넘었어요. 한국 시간 09:00(UTC 자정)에 풀려요. 사용자는 503(storage_limit)을 받았어요.",
  count_error: () => "표현 집계에 실패했어요. 디코드 응답은 정상이에요.",
  store_error: () => "번역 결과를 캐시에 저장하지 못했어요. 같은 문장이 다시 오면 AI를 다시 불러요.",
  reserve_error: (f) =>
    f.fallback
      ? "보조 모델의 재시도 자리를 D1에 잡지 못해서 재시도를 건너뛰었어요. 모델 장애가 아니라 D1 오류예요."
      : "재시도 자리를 D1에 잡지 못해서 재시도를 건너뛰었어요. 모델 장애가 아니라 D1 오류예요. 보조 모델은 MODEL_FALLBACK_ON이 any일 때만 답하고, 지금 운영 설정(limits)에서는 방문자가 '잠시 후 다시'를 받아요.",
  decode_error: (f) =>
    f.fallback
      ? "보조 모델로 디코드하다 예상하지 못한 오류가 났어요. 코드 문제일 수 있어요. 모델 장애로 처리했어요."
      : "디코드하다 예상하지 못한 오류가 났어요. 코드 문제일 수 있어요. 모델 장애로 처리했어요. 보조 모델은 MODEL_FALLBACK_ON이 any일 때만 답하고, limits에서는 방문자가 '잠시 후 다시'를 받아요.",
  cleanup_error: (f) => `지난 데이터(${f.table})를 지우지 못했어요. 다음 정각에 다시 해요.`,
  usage_error: () => "모델 호출 수를 읽지 못했어요.",
  popular_error: () => "인기 목록을 다시 만들지 못했어요. 다음 정각에 다시 해요.",
  // The free cap counts UTC days (Workers AI resets at 00:00 UTC), the paid cap KST days.
  usage_warning: (f) =>
    f.kind === "paid"
      ? `오늘(한국 날짜) 유료 모델 호출이 하루 상한의 80% 이상이에요 (${f.n}/${f.cap}). 자정에 초기화돼요.`
      : `오늘(UTC 날짜) 무료 모델 호출이 하루 상한의 80% 이상이에요 (${f.n}/${f.cap}). 한국 시간 09:00에 초기화돼요.`,
  // Anthropic is the primary and Workers AI answered in its place: `n` backup calls this UTC day,
  // `paid`/`cap` this KST day's Claude calls and cap, to tell a full cap from a failing Claude.
  fallback_warning: (f) => {
    const cap = Number(f.cap);
    if (cap > 0 && Number(f.paid) >= cap) {
      return `Claude 하루 상한이 차서(${f.paid}/${f.cap}) 보조 모델(Gemma)이 대신 답하고 있어요. 오늘(UTC 날짜) Gemma 호출은 ${f.n}번이에요. Claude 상한은 한국 시간 자정에 초기화돼요.`;
    }
    if (cap > 0 && f.paid_yesterday !== undefined && Number(f.paid_yesterday) >= cap) {
      return `어제(한국 날짜) Claude 하루 상한이 찼어요(${f.paid_yesterday}/${f.cap}). 지금 센 Gemma 호출 ${f.n}번(UTC 날짜, 어제 한국 시간 09:00부터)에는 그때 Gemma가 대신 답한 호출이 섞여 있어서, 이 줄은 한국 시간 09:00까지 이어져요. 그 뒤에도 Claude가 실패한 model_call 줄이 있으면 그것도 보세요.`;
    }
    return `오늘(UTC 날짜, 한국 시간 09:00부터) Claude가 답하지 못해 보조 모델(Gemma)을 ${f.n}번 불렀어요. 그 시각의 model_call·model_skipped 줄을 보세요. error가 credit이면 크레딧이 떨어진 것, rate_limited면 요청 한도(429), config면 키·실행 지역 문제, unavailable이면 Anthropic 쪽 장애예요.`;
  },
  decode: (f) => {
    if (f.rejected === "forbidden_origin") {
      return "ALLOWED_ORIGINS에 없는 주소에서 온 디코드 요청을 막았어요(403). 우리 사이트 주소라면 wrangler.jsonc의 ALLOWED_ORIGINS에 넣고 배포하세요. 모르는 주소면 그대로 둬도 돼요.";
    }
    // A miss refused by Turnstile: only when our side is the problem.
    return f.rejected === "turnstile" ? turnstileServerProblem(f.turnstile) : undefined;
  },
  // A hit that went uncounted, for the same reasons.
  count: (f) => turnstileServerProblem(f.turnstile),
  model_skipped: (f) =>
    f.reason === "no_key"
      ? "MODEL_PROVIDER가 anthropic인데 ANTHROPIC_API_KEY가 없어서 Claude를 건너뛰었어요. 지금 운영 설정(MODEL_FALLBACK_ON=limits)에서는 보조 모델도 부르지 않아 새 문장이 모두 실패해요. 키를 바로 넣으세요(npx wrangler secret put ANTHROPIC_API_KEY)."
      : undefined,
  model_call: (f) => {
    if (f.error === "config") return "AI 요청이 거절됐어요. API 키·권한·모델 이름·실행 지역을 확인하세요.";
    if (f.error === "credit") {
      return f.fallback
        ? "보조로 부른 Claude의 크레딧이 떨어졌거나 월 사용 한도에 닿았어요. Anthropic Console(Plans & Billing, Limits)을 확인하세요."
        : "Anthropic 크레딧이 떨어졌거나 Console의 월 사용 한도에 닿았어요. Anthropic Console(Plans & Billing, Limits)을 확인하세요. 그동안 새 문장은 보조 모델이 켜져 있고 그 상한이 남아 있으면 보조 모델(Gemma)이 답해요.";
    }
    if (f.error === "quota") return "무료 AI 할당이 바닥났어요. 09:00(한국 시간)에 다시 채워져요.";
    // Only Claude's outages and rate limits get a line: it was the primary model when this was
    // written (2026-10-22), and Workers AI hiccups are common enough to be noise. So with Workers AI
    // alone (2026-12-22) an outage or a rate limit of the model writes no msg line.
    if (f.provider !== "anthropic") return undefined;
    if (f.fallback && (f.error === "unavailable" || f.error === "rate_limited")) {
      return "보조로 부른 Claude도 응답하지 않았어요(장애·과부하·시간 초과·요청 과다).";
    }
    if (f.error === "rate_limited") return "Claude가 요청 한도(429)에 걸렸어요. 보조 모델이 켜져 있으면 보조 모델이 답해요.";
    if (f.error === "unavailable") {
      return Number(f.attempt) > 1
        ? "Claude가 재시도에서도 응답하지 않았어요(장애·과부하·시간 초과). 방문자는 '잠시 후 다시' 안내를 받아요(MODEL_FALLBACK_ON이 any면 보조 모델이 답해요)."
        : "Claude가 응답하지 않아서(장애·과부하·시간 초과) 한 번 더 불러요.";
    }
    return undefined;
  },
};

const TURNSTILE_EFFECT = "그동안 새 문장은 모두 막히고, 캐시된 문장은 나가지만 집계되지 않아요.";

/**
 * The owner's line for a Turnstile check that failed on our side (the secret, or siteverify not
 * answering), which refuses every new sentence until fixed. A visitor's own failure ("missing",
 * "timeout-or-duplicate", "invalid-input-response", "hostname_mismatch", ...) gets none.
 * siteverify can return several error codes, joined with ",".
 */
function turnstileServerProblem(reason: unknown): string | undefined {
  const codes = String(reason ?? "").split(",");
  if (codes.some((c) => c === "no_secret" || c === "missing-input-secret")) {
    return `TURNSTILE_SECRET_KEY가 없어요. npx wrangler secret put TURNSTILE_SECRET_KEY로 넣으세요. ${TURNSTILE_EFFECT}`;
  }
  if (codes.includes("invalid-input-secret")) {
    return `TURNSTILE_SECRET_KEY가 틀렸어요. 대시보드의 Turnstile 위젯 비밀 키와 맞추세요. ${TURNSTILE_EFFECT}`;
  }
  if (codes.some((c) => c === "network" || c === "siteverify_timeout" || c === "internal-error" || /^http_5\d\d$/.test(c))) {
    return `Cloudflare Turnstile 확인 서버가 제대로 답하지 않았어요(연결 실패·서버 오류·${SITEVERIFY_TIMEOUT_MS / 1000}초 시간 초과). ${TURNSTILE_EFFECT}`;
  }
  return undefined;
}

/**
 * One JSON line per event, visible in `wrangler tail` and Workers Logs.
 * Never pass raw input text here: logs identify inputs by key hash only.
 */
export function log(event: string, fields: Fields = {}): void {
  const msg = MESSAGES[event]?.(fields);
  console.log(JSON.stringify({ event, ...fields, ...(msg && { msg }) }));
}
