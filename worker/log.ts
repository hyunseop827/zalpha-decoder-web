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
  cleanup_error: (f) => `지난 데이터(${f.table})를 지우지 못했어요. 다음 정각에 다시 해요.`,
  usage_error: () => "모델 호출 수를 읽지 못했어요.",
  popular_error: () => "인기 목록을 다시 만들지 못했어요. 다음 정각에 다시 해요.",
  // The free cap counts UTC days (Workers AI resets at 00:00 UTC), the paid cap KST days.
  usage_warning: (f) =>
    f.kind === "paid"
      ? `오늘(한국 날짜) 유료 모델 호출이 하루 상한의 80% 이상이에요 (${f.n}/${f.cap}). 자정에 초기화돼요.`
      : `오늘(UTC 날짜) 무료 모델 호출이 하루 상한의 80% 이상이에요 (${f.n}/${f.cap}). 한국 시간 09:00에 초기화돼요.`,
  model_call: (f) => {
    if (f.error === "config") return "AI 요청이 거절됐어요. API 키·크레딧·권한·모델 이름을 확인하세요.";
    if (f.error === "quota") return "무료 AI 할당이 바닥났어요. 09:00(한국 시간)에 다시 채워져요.";
    return undefined;
  },
};

/**
 * One JSON line per event, visible in `wrangler tail` and Workers Logs.
 * Never pass raw input text here: logs identify inputs by key hash only.
 */
export function log(event: string, fields: Fields = {}): void {
  const msg = MESSAGES[event]?.(fields);
  console.log(JSON.stringify({ event, ...fields, ...(msg && { msg }) }));
}
