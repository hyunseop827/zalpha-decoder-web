# 모델

모델과 프롬프트, 모델 순서와 하루 상한, Workers AI 무료 할당 실측을 적은 문서다. 2026-12-23에 README에서 옮겼다. 구조와 API는 [ARCHITECTURE.md](ARCHITECTURE.md), 명령과 로그는 [OPERATIONS.md](OPERATIONS.md), 번역 평가는 [EVALUATION.md](EVALUATION.md), 남은 일은 [FOLLOW-UP.md](FOLLOW-UP.md)에 있다.

> **2026-12-22 결정**: 지금은 무료 모델만 쓴다. 새 문장은 Cloudflare Workers AI가 번역하고, 유료 모델(Anthropic Claude)은 코드에 남아 있지만 부르지 않는다. 지금 설정은 바로 아래 "지금 설정"에 있다. "모델 순서와 상한 (Anthropic 먼저, 무료 모델 보조)" 절은 2026-10-22부터 이 설정이 배포되기 전까지 쓴 순서의 기록이고, `MODEL_PROVIDER`가 `anthropic`일 때만 맞다.
>
> 날짜에 대해: 결정한 날이 2026-12-22이고, 설정을 바꾼 커밋은 2026-12-23이다. 운영 사이트에는 그 커밋이 2026-12-24 01:36(한국 시간)에 배포된 때부터 적용됐고, 그때까지는 Claude가 먼저 답했다. 문서에서 "2026-12-22부터"라고 한 것은 이 결정에 따른 설정을 가리킨다.

## 지금 설정: 무료 모델만 (2026-12-22부터)

- 새 문장은 Cloudflare Workers AI의 `@cf/google/gemma-4-26b-a4b-it`(`WORKERS_AI_MODEL`)가 번역한다. 보조 모델은 없다. `wrangler.jsonc`의 값은 `MODEL_PROVIDER=workers-ai`, `MODEL_FALLBACK=`(빈 값), `PAID_DAILY_LIMIT=0`이다.
- Anthropic API는 부르지 않는다. 세 값이 저마다 막는다. `MODEL_PROVIDER`가 `workers-ai`라 주 모델이 Workers AI이고, `MODEL_FALLBACK`이 비어 보조가 없고(주 모델이 답하지 못한 `decode` 줄에 `paid: "off"`), `PAID_DAILY_LIMIT`가 `0`이라 유료 호출 자리를 잡을 수 없다. `ANTHROPIC_API_KEY` 시크릿이 남아 있어도 읽지 않는다. 매시 Cron과 `/api/popular`는 모델을 부르지 않는다. 이 잠금은 이 설정이 든 버전에만 걸린다. 그보다 앞선 버전으로 되돌리면 그 버전의 값으로 돈다([되돌리기와 복구](OPERATIONS.md#되돌리기와-복구)).
- 하루 상한: Workers AI 호출은 `ai_daily`에 쌓이고 `GLOBAL_DAILY_LIMIT`(400, UTC 날짜, 재시도 포함)로 묶인다. 부르기 전에 자리를 먼저 잡고, 첫 시도가 실패하면 자리가 남아 있을 때만 한 번 더 부른다. 실패한 호출(장애, 속도 제한, 할당 소진)도 자리를 쓰고, 그 자리는 돌려주지 않는다. 그 사람의 일일 제한은 돌려주므로 같은 사람이 계속 다시 시도할 수 있고, 장애가 길거나 할당이 끝난 뒤에는 실패한 호출만으로 그날 상한(400)이 찰 수 있다. 그러면 Workers AI가 돌아와도 한국 시간 오전 9시까지 `daily_cap_reached`다. 상한과 무료 할당(하루 10,000 neurons)은 둘 다 UTC 00:00, 한국 시간 오전 9시에 풀린다. 프롬프트 v6에서는 빠르면 호출 약 345\~370회에서(실행 평균으로는 약 385\~420회) 할당이 끝나므로, 상한 400보다 할당이 먼저 바닥날 수 있다([실측](#실측-workers-ai-무료-쿼터로-하루-몇-건인가)). 할당이 바닥났을 때 호출이 `4006`으로 실패하는 것은 Workers Free 플랜에서이고, Workers Paid 계정에서는 실패하지 않고 넘는 만큼 과금된다.
- 새 문장에 답하지 못할 때 방문자가 받는 응답:

  | 이유 | 응답 |
  | --- | --- |
  | 하루 상한(400)이 참 | `503 daily_cap_reached`. `retry-after`는 한국 시간 오전 9시까지 남은 초 |
  | 무료 할당 소진(2026-10-20에 본 오류 번호는 `4006`. Cloudflare의 Workers AI 오류 표에는 같은 문구가 `3036`·HTTP 429로 적혀 있다(2026-12-23 확인). 코드는 번호뿐 아니라 `daily free allocation`·`neurons` 문구로도 판별한다) | `503 quota_exhausted`. 재시도하지 않는다 |
  | 용량 부족·속도 제한(`3040`·429) | 1회 재시도한 뒤 `503 model_busy` |
  | 그 밖의 Workers AI 오류(장애) | 1회 재시도한 뒤 `503 model_unavailable` |
  | 쓸 수 없는 답(형식 오류, 빈 응답)이 두 번 | `502 decode_failed` |

  `422 refused`는 Claude의 거절에서만 나오므로 지금은 나오지 않는다. 캐시된 문장은 어느 경우에도 계속 나온다.
- 일시 정지: `DAILY_LIMIT`나 `GLOBAL_DAILY_LIMIT`를 `0`으로 두면 새 번역이 모두 멈춘다(`new_decodes_paused`). `PAID_DAILY_LIMIT=0`은 지금은 아무것도 멈추지 않는다.
- 캐시: 답은 KV에 30일 저장된다(연락처처럼 보이는 입력은 뺀다). 캐시 키에 모델 이름이 없어서, 이 설정이 배포되기 전에 Claude가 답해 저장된 번역은 만료될 때까지(최대 30일) 그대로 나간다.
- 로그: 매시 `usage` 줄의 `free`가 Workers AI 호출 수다. 오늘 호출이 상한의 80%(320회) 이상이면 `usage_warning`(`kind: "free"`)이 찍힌다. `fallback_warning`은 Claude가 주 모델일 때만 찍히므로 지금은 찍히지 않는다. Workers AI의 장애나 속도 제한에는 한국어 `msg` 줄이 없다([로그](OPERATIONS.md#로그)).
- 유료 순서로 되돌리기: `wrangler.jsonc`에서 `PAID_DAILY_LIMIT`를 다시 올리고(예전 값 3,000) `MODEL_PROVIDER=anthropic`, `MODEL_FALLBACK=workers-ai`로 바꾼다. `MODEL_PROVIDER`가 `anthropic`인데 `PAID_DAILY_LIMIT`가 `0`이면 새 번역이 모두 멈추므로 세 값을 함께 바꾼다. 예전 키는 2026-12-24에 지웠으므로, 새 키를 만들어 운영 Worker의 `ANTHROPIC_API_KEY` 시크릿에 넣어야 한다. 화면의 `daily_cap_reached` 문구도 끝을 "한국 시간 자정이나 오전 9시에 다시 열려요."로 되돌린다(`src/scripts/page-rules.ts`. Claude 상한은 한국 자정에 풀린다. [오류 문구](ARCHITECTURE.md#오류-문구)). 그때의 규칙과 비용은 아래 [모델 순서와 상한](#모델-순서와-상한-anthropic-먼저-무료-모델-보조)에 있다.

## 프롬프트와 검증

- Gemma는 이 작업에 추론(thinking)이 필요 없어서 끈다. 켜 두면 출력 1,400토큰을 전부 추론에 쓰고 빈 응답을 낸다(호출당 54.6 neurons 낭비).
- 프롬프트: [`worker/prompts/decode.md`](../worker/prompts/decode.md). iOS 앱 프롬프트의 스타일·노트·안전 규칙을 바탕으로, 세 스타일을 한 번에 JSON으로 내도록 고쳤다. 프롬프트나 출력 형식, 입력 정규화(`normalizeInput`)를 바꾸면 [`worker/prompt-version.ts`](../worker/prompt-version.ts)의 `PROMPT_VERSION`을 올린다. 그러면 예전 캐시는 무시된다. 잘못된 번역 한 건만 고칠 때는 버전을 올리지 않고 그 문장만 지운다([저장된 번역 한 건 지우기](OPERATIONS.md#저장된-번역-한-건-지우기)). 지금은 v6다(2026-10-20). v6은 프롬프트 맨 앞에 모든 답이 지킬 점검 다섯 가지(뜻 그대로, 세기 그대로, 소리만 옮기지 않기, 유행어는 실제 뜻으로만, 번역 문장에 괄호 메모 넣지 않기)를 두었다. 밈 번역은 캐주얼 번역과 같은 뜻을 유행어로 말하게 했고, v5가 나쁜 예로 인용하던 문구는 뺐다. 그 전 v5(2026-10-19)는 이모지 금지, 근거 없는 유래 금지, 완화 표현 유지 등을 더한 것이다([후속 작업](FOLLOW-UP.md)의 모델 전환 단계). v5·v6 평가 결과와 평가 방법은 [번역 품질 평가 세트](EVALUATION.md#번역-품질-평가-세트-43문장)에 있다. 아래 Workers AI 실측 표는 v3로 잰 것이고, v6의 호출당 neurons는 표 아래 문단에, Claude의 호출당 비용은 [모델 순서와 상한](#모델-순서와-상한-anthropic-먼저-무료-모델-보조)에 있다.
- 검증: zod 스키마에 더해, 세 표현과 `why`가 대상 언어로 쓰였는지 검사한다. 실패하면 문제점을 붙여 한 번 더 부른다. `terms`도 형식이 틀리면(표현 9개 이상, 60자가 넘는 표현, 300자가 넘는 설명 등) 답 전체가 검증 실패다. 형식이 맞으면 실패로 치지 않고 아래 순서로 걸러낸다([`worker/schema.ts`](../worker/schema.ts)의 `filterTerms`). 화면의 표현 풀이와 [인기 목록](ARCHITECTURE.md#인기-목록-표현-단위-집계) 집계는 걸러내고 남은 표현을 쓴다.
  - 먼저 버린다: 앞에 남긴 표현과 같은 것(대소문자·문장부호·띄어쓰기·아포스트로피만 다르면 같다. `it's giving`과 `Its giving`), 띄어쓰기로 일곱 단어 이상인 것, 뜻풀이(`meaning`)가 대상 언어로 쓰이지 않은 것, 문장부호뿐인 것. 유래(`origin`)의 언어는 보지 않는다.
  - 남은 표현 중 원문에 들어 있는 것이 하나라도 있으면 그것만 남기고 나머지는 버린다. 들어 있는지는 대소문자·문장부호·띄어쓰기를 무시하고 글자가 이어져 있는지로 본다. 그래서 `cooked`의 `cook`은 원문에 있는 것으로 친다.
  - 원문에 들어 있는 표현이 하나도 없으면 원문에 없어도 모델이 준 표현을 그대로 둔다. 모델이 활용형 대신 기본형을 쓰는 일이 있어서다. 예: "킹받네 진짜"에 모델이 `킹받다` 하나만 주면 `킹받다`가 남고, 이 표기로 인기 목록에 세어진다. `킹받다`와 `진짜`를 함께 주면 원문에 있는 `진짜`만 남고 `킹받다`는 버린다.
  - 마지막으로 모델이 준 순서대로 5개까지만 남긴다.

## 모델 순서와 상한 (Anthropic 먼저, 무료 모델 보조)

> **2026-12-22부터 꺼 둔 순서다.** 이 절은 2026-10-22부터 지금 설정이 배포되기 전까지 쓴 순서(Claude 먼저, Gemma 보조)의 규칙과 비용을 적은 기록이고, `MODEL_PROVIDER`가 `anthropic`일 때만 맞다. 본문의 "지금"은 그때의 설정을 가리킨다. 지금 설정은 위 [지금 설정](#지금-설정-무료-모델만-2026-12-22부터)에 있다. Workers AI가 주 모델일 때의 규칙으로 적힌 것(재시도, `free_*` 값, 보조가 없을 때)은 지금도 그대로 맞다.

- Claude: 키는 Worker 시크릿 `ANTHROPIC_API_KEY`(`npx wrangler secret put ANTHROPIC_API_KEY`)다. 시스템 프롬프트는 프롬프트 캐시를 쓴다. 모델을 바꾸려면 `ANTHROPIC_MODEL`만 고친다(예: `claude-sonnet-5-5`. 호출당 비용이 Haiku의 10배가 넘는다). 유료 API이므로 모델이나 상한을 바꾸기 전에 비용을 확인한다.

결정(2026-10-22): 새 문장은 Claude Haiku 5.5(`MODEL_PROVIDER=anthropic`)가 번역한다. 무료 모델 Workers AI Gemma(`MODEL_FALLBACK=workers-ai`)는 Claude가 한도에 닿았을 때만 대신한다(`MODEL_FALLBACK_ON=limits`). 같은 날 11:46에 Claude 먼저로 바꿨을 때는 Claude가 어떤 이유로든 답하지 못하면 Gemma가 대신했고, 저녁에 Claude가 크레딧이나 한도에 닿았을 때만 Gemma가 대신하도록 좁혔다. 2026-10-19부터 그 전환까지는 반대였다. 무료 모델이 먼저 하고, 무료 쪽이 답하지 못한 요청만 Claude가 하루 100회까지 맡았다. 순서와 규칙은 변수 세 개로 정하므로 코드를 고치지 않고 바꿀 수 있다.

- 상한은 모델별로 센다. 어느 쪽이 먼저든 Claude 호출은 `paid_daily`에 쌓이고 `PAID_DAILY_LIMIT`(3,000, 한국 날짜)로 묶인다. Workers AI 호출은 `ai_daily`에 쌓이고 `GLOBAL_DAILY_LIMIT`(400, UTC 날짜)로 묶인다. 재시도도 1회로 센다. Claude 상한은 2026-10-22 저녁에 400에서 3,000으로 올렸다.
- 부르기 전에 그 모델의 상한에서 1회를 먼저 잡는다(원자적 증가라 동시 요청이 와도 넘지 않는다). 주 모델(`MODEL_PROVIDER`)을 부르고, 첫 시도가 실패하면 자리가 하나 더 남아 있을 때만 한 번 더 부른다(재시도하지 않는 경우는 아래). 주 모델이 답하지 못했고 아래 "보조 모델을 부르는 때" 표에 해당하면 보조 모델(`MODEL_FALLBACK`)을 1회 부르고, 보조 상한에 자리가 남으면 재시도도 1회 한다.
- 재시도 규칙(2026-10-22). 다시 불러도 같은 결과가 나올 때는 재시도하지 않는다. 결과 검증은 두 모델이 같다.
  - Claude 429(속도 제한): 재시도하지 않고 바로 보조 모델을 부른다. Claude 자리는 1회만 쓴다. 바로 다시 부르면 거의 또 429라서 자리만 하나 더 쓰기 때문이다(예전에는 재시도해서 2회를 썼다). Workers AI가 먼저이고 Claude가 보조일 때도 Claude 429는 재시도하지 않는다.
  - Claude 크레딧 소진(`credit`, 2026-10-22 저녁): 402(`billing_error`), 또는 메시지에 credit balance·usage limits·spend limit·regain access가 든 400이다. 크레딧이 떨어졌을 때와 Console에서 정한 월 사용 한도에 닿았을 때("…You will regain access on …")가 여기에 든다. 충전하거나 한도를 올릴 때까지 같으므로 재시도하지 않고 바로 보조 모델을 부른다(`fallback: "paid_credit"`). 예전에는 `config`로 보았다.
  - Claude 거절(`stop_reason: "refusal"`, 2026-10-22 저녁부터): 1회 다시 묻는다. 재시도에는 "앞 답이 거절됐다. 이 사이트는 언어 학습자에게 일상 슬랭과 가벼운 문장을 설명하는 곳이다. 슬랭이나 평범한 말이면 평소처럼 답하고 거친 말은 `caution`에 표시하라. 사람을 향한 혐오·모욕이면 다시 거절해도 된다"는 메모(영어, `worker/providers/anthropic.ts`의 `REFUSAL_FEEDBACK`)를 붙인다. 평범한 슬랭도 거절에 걸릴 때가 있는데, 사이트 설명이 있으면 대개 답하기 때문이다. 첫 거절은 이유와 상관없이 한 번 다시 묻고, 또 거절하면 욕설·혐오 표현으로 보고 받아들이기로 했다.
    - 재질문에서 답하면 평소처럼 나간다. Claude 호출 2회, 자리 2회다.
    - 재질문에서도 거절하면 최종이다. `422 refused`가 나가고, 화면은 "이 문장은 번역하지 않아요. …"를 보여 준다. `decode` 줄에 `refused: true`가 찍힌다. 두 번 다 요금이 나가므로 그 사람의 일일 제한 1회는 돌려주지 않는다. 지금 설정에서는 Gemma에 넘기지 않는다(`any`면 Gemma가 답한다).
    - 거절이 재시도에서 처음 나오면 최종이 아니다. 첫 시도가 형식이 틀린 답, 잘린 답, 장애였으면 재시도에 거절 메모가 붙지 않았기 때문이다. 이때는 `502 decode_failed`다.
    - 예: 2026-10-23에 누가 "this song slaps"를 넣었는데 Claude가 첫 시도에서 거절했다고 하자. 재질문에서 답하면 방문자는 결과를 받고, `model_call` 줄은 `attempt: 1`(`error: "bad_reply"`, `message: "refusal"`)과 `attempt: 2`(`ok: true`) 두 개다. 남을 욕설로 모욕하는 문장을 두 번 다 거절하면 `refused`다.
    - 한도가 거절보다 앞선다. 첫 시도가 거절이었는데 재시도 때 Claude 상한이 찼거나, 재시도가 429·크레딧 소진으로 끝나면 Gemma가 답한다(`paid_cap`, `paid_failed`, `paid_credit`). Gemma를 부를지는 Claude 차례가 마지막에 어떻게 끝났는지로 정하기 때문이다.
  - Claude 출력이 `max_tokens`(2048)에서 잘림: 1회 재시도한다. 재시도에는 "답이 길이 제한에서 잘렸으니 설명을 한 문장씩으로 줄이고 JSON을 끝까지 내라"는 메모(영어)를 붙인다. 메모 없이 다시 부르면 같은 요청이라 또 잘리기 쉽다. 두 번째도 잘리면 `decode_failed`다(`any`면 보조 모델이 답한다).
  - Workers AI `3040`·429(용량 부족·속도 제한): 예전처럼 1회 재시도한다. 빈 응답도 예전처럼 재시도한다.
  - Anthropic 408·409·5xx·529·시간 초과(25초): 1회 재시도한다. 두 번 다 이러면 지금 설정에서는 `model_unavailable`이다.
  - `config`: 408·409·429와 크레딧을 뺀 4xx. 키(401)·권한이나 실행 지역(403)·모델 이름(404) 문제로 요청 자체가 거절된 것이라, 다시 불러도 같으므로 재시도하지 않는다. 지금 설정에서는 Gemma도 부르지 않는다.
  - Workers AI 무료 할당 소진(`4006`): 재시도하지 않는다.
- `MODEL_FALLBACK`이 비었거나, 모르는 값이거나, 주 모델과 같으면 보조 모델이 없다.
- 예전 순서(무료 먼저, Claude 보충)로 되돌리기: `MODEL_PROVIDER=workers-ai`, `MODEL_FALLBACK=anthropic`, `MODEL_FALLBACK_ON=any`, `PAID_DAILY_LIMIT=100`. `any`를 빼면 Workers AI가 장애일 때 Claude가 대신하지 않는다(아래).
- 번역은 계속하고 Claude 비용만 멈추기: 대시보드(Worker → Settings → Variables and Secrets)에서 `MODEL_PROVIDER`만 `workers-ai`로 바꾼다. 그러면 `MODEL_FALLBACK`(`workers-ai`)이 주 모델과 같아져 보조가 없어지고, Claude를 부르지 않는다. `PAID_DAILY_LIMIT`를 `0`으로 두면 지금은 그 값이 주 모델의 상한이라 새 번역이 모두 멈춘다(`new_decodes_paused`). 대시보드 값은 바로 적용되지만 다음 배포 때 `wrangler.jsonc` 값으로 돌아가므로, 계속 그렇게 두려면 `wrangler.jsonc`도 고친다.

보조 모델을 부르는 때(`MODEL_FALLBACK_ON`, 결정 2026-10-22 저녁). 지금 값은 `limits`다. Gemma를 부를지는 Claude 차례가 마지막에 어떻게 끝났는지로 정한다.

| Claude 차례가 끝난 이유 | `limits`(지금) | `any` |
| --- | --- | --- |
| 하루 상한이 이미 참, 또는 첫 시도 뒤 재시도할 자리가 없음 | Gemma(`paid_cap`) | Gemma(`paid_cap`) |
| 크레딧 소진, Console 월 사용 한도(`credit`) | Gemma(`paid_credit`) | Gemma(`paid_credit`) |
| 429(`rate_limited`) | Gemma(`paid_failed`) | Gemma(`paid_failed`) |
| 장애(5xx, 529, 시간 초과) | `503 model_unavailable` | Gemma(`paid_failed`) |
| 요청 거절(401 키, 403 권한·실행 지역, 404 모델), 키 없음 | `503 model_unavailable` | Gemma(`paid_failed`) |
| 재시도 자리를 잡다 난 D1 오류(`reserve_error`), 예상하지 못한 오류(`decode_error`) | `503 model_unavailable` | Gemma(`paid_failed`) |
| 쓸 수 없는 답(형식 오류, 잘림, 재시도에서 처음 나온 거절) | `502 decode_failed` | Gemma(`paid_failed`) |
| 두 번 거절(두 번째는 사이트 설명을 붙인 재질문) | `422 refused` | Gemma(`paid_failed`) |

- `limits`에서 Gemma를 부르지 않았으면 `decode` 줄에 `free: "not_limit"`이 찍힌다. 예: Claude가 529로 두 번 실패하면 `"failed":"unavailable","free":"not_limit"`이고, 방문자는 "지금 번역 모델에 연결하지 못했어요. 잠시 후 다시 시도해 주세요. …"를 받는다. 캐시된 문장은 계속 나온다.
- 예: 2026-10-22 11:46~11:56(한국 시간)에 Worker가 홍콩에서 돌아 Claude가 `403 "Request not allowed"`(`config`)를 받았을 때는 그때 규칙(`any`)대로 Gemma가 대신 답했다. 지금 설정이면 그 요청들은 모두 '잠시 후 다시'를 받는다.
- `limits`가 아닌 값(빈 값 포함)은 모두 `any`다. 테스트(`vitest.config.ts`)는 `any`로 돈다.
- Workers AI가 먼저일 때도 같은 규칙이다. `limits`면 Workers AI의 상한(`free_cap`), 무료 할당 소진(`free_quota`), 속도 제한(`3040`·429로 끝남, `free_failed`)일 때만 Claude를 부르고, 장애나 형식 오류에는 부르지 않는다(`decode` 줄에 `paid: "not_limit"`). Workers AI가 먼저이고 Claude가 모든 실패를 맡게 하려면 `any`로 둔다.

보조 모델로 넘긴 이유는 `decode`·`model_call` 로그의 `fallback`에 `<주 모델 쪽>_<이유>`로 찍힌다. 앞부분은 주 모델이 Claude면 `paid`, Workers AI면 `free`다. 지금 설정에서 나오는 값은 `paid_cap`, `paid_credit`, `paid_failed`(429일 때)다.

| `fallback` | 언제 |
| --- | --- |
| `paid_cap`, `free_cap` | 주 모델의 상한이 이미 찼을 때, 또는 첫 시도가 실패했는데 상한 때문에 재시도할 자리가 없을 때 |
| `free_quota` | Workers AI가 주 모델이고, 무료 할당을 다 썼다고 답할 때(`4006`) |
| `paid_credit` | Claude가 주 모델이고, 크레딧이 떨어졌거나 Console 월 사용 한도에 닿았을 때(재시도 없음) |
| `paid_failed`, `free_failed` | 주 모델이 상한·할당·크레딧 말고 다른 이유로 답하지 못했을 때. `limits`(지금)에서는 마지막 시도가 속도 제한일 때(Claude 429, Workers AI `3040`·429)뿐이다. `any`에서는 그 밖에 두 번 실패(검증 실패, 오류, 출력 잘림), 두 번 거절, 요청 거절(`config`, 재시도 없음), Claude가 주 모델인데 `ANTHROPIC_API_KEY`가 없을 때, 재시도 자리를 D1에 잡지 못했을 때(`reserve_error`)도 여기에 든다 |

- 키가 없을 때: Claude가 주 모델인데 `ANTHROPIC_API_KEY`가 없으면 Claude를 부르지 않는다. `model_skipped` 줄(`provider: "anthropic"`, `reason: "no_key"`, 한국어 `msg`)을 남긴다. 지금 설정(`limits`)에서는 Gemma도 부르지 않아 새 문장이 모두 `model_unavailable`이다(`decode` 줄에 `"rejected":"config","free":"not_limit"`). `any`면 보조 모델이 답한다.
- 보조 모델을 부르지 않았을 때: `decode` 줄에 보조 모델 쪽 이름(`free` = Workers AI, `paid` = Claude)으로 이유가 찍힌다. `off`(보조 없음), `not_limit`(`limits`인데 주 모델이 한도가 아닌 이유로 실패), `no_key`(Claude가 보조인데 키 없음), `limit_0`(보조 상한이 `0`), `daily_cap`(보조 상한도 참). 이 순서로 보므로, 보조가 없으면 `limits`여도 `off`다. 예: 지금 순서에서 두 상한이 모두 찼으면 `"rejected":"daily_cap","free":"daily_cap"`이다.
- 두 모델 다 답하지 못했을 때의 응답: 보조 모델이 이 입력에서 실패했을 때(검증 실패, 거절, 출력이 잘림)만 보조 쪽 실패가 응답을 정하고, `decode_failed`가 나간다(보조 Claude가 두 번 거절했으면 `refused`). 장애, 키 오류, 크레딧, 속도 제한, 상한은 입력과 상관없으므로 주 모델의 실패가 응답을 정한다. 주 모델의 상한이 찼으면 `daily_cap_reached`, 할당이 끝났으면 `quota_exhausted`, 속도 제한이면 `model_busy`, 장애·키 문제·크레딧이면 `model_unavailable`, 두 번 거절이면 `refused`, 그 밖에 이 입력에서 실패했으면 `decode_failed`다. 주 모델이 상한이나 할당으로 닫혀 있고 보조도 상한이나 할당으로 닫혀 있으면 `daily_cap_reached`다. 크레딧 소진은 상한처럼 닫힌 것으로 보지 않는다. `decode` 줄의 `fallback_failed`에 보조 쪽 실패 종류가 찍힌다.
  - 예: 지금 설정에서 Claude 상한이 찼는데 Workers AI가 장애였으면 `daily_cap_reached`, Claude 크레딧이 떨어졌는데 Workers AI가 장애였거나 Workers AI 상한도 찼으면 `model_unavailable`, Claude가 429를 받고 Workers AI가 장애였으면 `model_busy`다. `any`에서 Claude가 두 번 다 형식이 틀린 답을 냈고 Workers AI가 장애였으면 `decode_failed`다.
- 일일 제한 반환: 답이 나오지 않았고 어느 모델도 이 입력에 쓸 수 없는 답을 내지 않았으면(상한, 할당, 크레딧, 장애, 속도 제한, 키 없음·키 오류) 그 사람의 일일 제한 1회를 돌려준다. 시도마다 따로 본다. 예: Claude의 첫 답이 형식이 틀렸고(요금이 나감) 재시도가 529로 끝났으면 응답은 `model_unavailable`이지만 1회는 돌려주지 않는다. 예전에는 무료 모델을 부르지 않았을 때만 돌려줬다. 모델의 첫 자리(`ai_daily`나 `paid_daily`)를 D1에 잡다가 오류가 나서 `500 internal`이나 `503 storage_limit`으로 끝날 때도 같은 규칙으로 돌려준다. 돌려주는 쓰기까지 실패하면 그 1회는 쓰인 채로 남는다.
- `daily_cap_reached`의 `retry-after`: 보조도 상한이 찼거나 할당이 끝났으면 둘 중 먼저 풀리는 쪽까지, 아니면 주 모델 상한이 풀릴 때까지 남은 초다. 예: 지금 순서에서 한국 시간 12:00에 두 상한이 모두 찼으면 12시간(한국 자정에 Claude 상한이 풀린다), 05:00이면 4시간(09:00에 Workers AI 상한이 풀린다). Claude 상한이 찼고 Workers AI는 할당이 끝났다면(`4006`) 둘 다 닫힌 것으로 보아, 05:00에는 4시간이다. Claude 상한만 찼고 Workers AI는 장애였다면 Claude 상한이 풀리는 한국 자정까지다.
- 캐시: 어느 모델의 답이든 같은 KV 캐시에 30일 저장되고, 캐시 항목의 `provider`·`model`에 실제로 답한 모델이 남는다. 캐시 키에는 모델 이름이 없다. 그래서 프롬프트 v6을 배포한 2026-10-22 10:49(한국 시간)부터 같은 날 Claude 먼저로 바꿀 때까지 무료 모델이 저장한 답은 그 뒤 최대 30일 동안 그대로 나갔다. 다만 Claude가 먼저일 때 보조 무료 모델이 대신 낸 답은 저장하지 않는다(`decode` 줄에 `stored: false`). 같은 문장이 다시 오면 그때 Claude가 답할 수 있고, KV 무료 쓰기(UTC 하루 1,000회)도 아낀다. 그 1,000회를 넘으면 Claude 답도 저장하지 못한다(아래 무료 플랜 한도). Workers AI가 먼저일 때 보조(Claude)가 낸 답은 그대로 저장한다. 캐시 적중은 어느 모델도 부르지 않는다. 1인 일일 제한과 표현 집계는 어느 모델이 답했든 똑같이 센다.
- 매시 Cron이 `usage` 줄 하나를 남긴다. `free`는 `ai_daily`(Workers AI 호출)의 어제·오늘(UTC 날짜), `paid`는 `paid_daily`(Claude 호출)의 어제·오늘(한국 날짜) 호출 수다. 어느 순서든 뜻이 같다. 예: `{"event":"usage","free":{"2026-10-22":3,"2026-10-23":0},"paid":{"2026-10-22":120,"2026-10-23":8}}`
- 오늘 호출이 상한의 80% 이상이면 같은 정각에 `usage_warning` 줄이 상한마다 하나씩 찍힌다(하루가 바뀔 때까지 매시). Workers AI 상한(`kind: "free"`)은 UTC 날짜(한국 시간 09:00에 초기화), Claude 상한(`kind: "paid"`)은 한국 날짜로 센다. 예: `{"event":"usage_warning","kind":"paid","n":2400,"cap":3000,"msg":"오늘(한국 날짜) 유료 모델 호출이 하루 상한의 80% 이상이에요 (2400/3000). 자정에 초기화돼요."}`
- Claude가 주 모델인데 Gemma 호출이 오늘(UTC 날짜) 3번 이상이면 같은 정각에 `fallback_warning` 줄도 찍힌다. 뜻과 한계는 [로그](OPERATIONS.md#로그)에 있다.

비용(2026-10-22 실측: 43문장 평가 세트, 프롬프트 v6, 로컬, 프롬프트 캐시를 읽은 호출):

| 모델 | 100만 토큰당 가격 (입력 / 출력) | 호출당 비용 | 응답 시간 (중앙값) |
| --- | --- | --- | --- |
| Claude Haiku 5.5 (`claude-haiku-5-5`, 그때 쓴 모델) | $0.10 / $0.50 | 약 $0.00043 | 5.5초 |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) | $2 / $10 | 약 $0.0048 | 4.2초 |

- 시스템 프롬프트는 약 4,500토큰이다. 호출 사이가 5분보다 길면 프롬프트 캐시를 읽지 못하고(입력 가격의 0.1배) 매번 새로 쓴다(1.25배). 그래서 지금처럼 요청이 드문 때에는 Haiku 1회가 약 $0.001, Sonnet 1회가 약 $0.015다.
- 최악: Haiku로 `PAID_DAILY_LIMIT` 3,000회를 모두 써도 하루 약 $1.2\~3(한 달 약 $36\~90)다. 재시도와 거절 뒤 재질문도 3,000회 안에서 세므로 이보다 늘지 않는다. 그때 사용량(하루 새 문장 몇 개)으로는 한 달 몇 센트였다. 예전 상한 400회일 때는 하루 약 $0.2\~0.4였다.
- 무료 플랜 하루 한도와 3,000회(2026-10-22 실측). 3,000회는 비용 상한이고, 무료 플랜에서는 새 문장이 그만큼 오기 전에 Cloudflare 한도에 먼저 닿는다. 두 한도 모두 UTC 날짜라 한국 시간 09:00에 풀린다.
  - KV 쓰기는 UTC 하루 1,000회다. 저장하는 새 답 1건이 1회이고, 매시 `popular.json`이 하루 24회를 쓴다. 그래서 새 답이 약 976건을 넘으면 답은 보여 주지만 저장하지 못한다(`store_error`). 같은 문장이 다시 오면 캐시 적중이 아니라 새 Claude 호출이라 또 과금되고, 인기 목록도 09:00까지 갱신되지 않는다(`popular_error`).
  - D1 쓰기는 UTC 하루 10만 행이다. 새 문장 1건에 색인까지 세면 최대 약 38행을 쓴다. 그래서 새 문장이 약 2,500건이면 D1 한도에 닿아, 09:00까지 새 디코드가 `503 storage_limit`("오늘 서버 사용 한도에 닿았어요…")으로 멈춘다.
  - 예: 어느 날 한국 시간 09:00부터 새 문장이 몰려 14:00에 1,000건째가 됐다고 하자. 그 뒤 답은 저장되지 않고 인기 목록은 다음 날 09:00까지 그대로다. 같은 날 밤 2,500건쯤에서 새 번역도 다음 날 09:00까지 멈춘다. Claude 상한 3,000회에는 닿지 않는다.
  - 3,000회를 다 쓰려면 Workers Paid(월 $5)로 옮겨야 한다. 옮길지는 [후속 작업](FOLLOW-UP.md)에 있다. 지금처럼 하루 새 문장이 몇 건이면 상관없다.

## 실측: Workers AI 무료 쿼터로 하루 몇 건인가

2026-10-18, 프롬프트 v3, `wrangler dev`(Workers AI는 로컬에서도 원격 호출)로 서로 다른 입력 19개를 처리했다. 호출마다 Workers AI가 `usage.neurons`로 돌려준 실제 과금량을 모았다(`DEBUG_META=1`).

| 항목 | 값 |
| --- | --- |
| 모델 호출 | 19회 (재시도 0회, 실패 0회) |
| 입력 토큰 | 평균 2,043 (대부분 시스템 프롬프트) |
| 출력 토큰 | 평균 189, 최대 259 |
| neurons / 호출 | 평균 **22.6** (최소 14.8, 최대 25.7) |
| 하루 처리 가능 (10,000 neurons) | 평균 기준 **약 440건**, 최악 기준 약 390건 |
| 응답 시간 (캐시 미스) | 중앙값 4.9초 (1.7~9.5초) |
| 응답 시간 (캐시 적중) | 중앙값 5ms |

이 숫자는 캐시 미스(새 입력) 기준이다. 캐시 적중은 neurons를 쓰지 않으므로, 같은 표현을 여러 사람이 찾을수록 하루에 처리하는 요청 수는 늘어난다. 무료 할당은 UTC 00:00(한국 시간 오전 9시)에 초기화된다. 무료 플랜에서 할당을 다 쓰면 추가 과금 없이 Workers AI 호출이 `4006`으로 실패한다. 유료 플랜(Workers Paid)에서는 넘는 만큼 과금되므로 주의한다.

이 실측을 바탕으로 Workers AI 호출 상한 `GLOBAL_DAILY_LIMIT`를 400회(UTC 날짜, 재시도 포함)로 둔다. 상한에 닿으면 Workers AI를 부르지 않는다. 400은 평균 기준(약 440건)보다 낮지만 최악 기준(약 390건)보다는 높아서, 응답이 길게 나오는 날에는 상한 전에 무료 할당이 먼저 바닥날 수 있다.

프롬프트 v6(2026-10-20)은 입력이 호출당 약 2,390토큰으로 v5(2,258)보다 6% 길다. 평가 세트로 잰 호출당 neurons는 다음과 같다.

- 같은 입력이어도 호출마다 두 가지 값이 나온다. 예를 들어 "it's giving main character energy"는 두 번 다 입력 2,389토큰이었는데, 한 번은 28.7, 한 번은 18.3이었다. 낮게 나온 호출은 시스템 프롬프트 일부(약 1,100토큰)를 반값에 센 것과 맞아떨어진다. 어느 호출이 낮게 나올지는 정할 수 없다.
- 낮게 나온 호출은 43번 중 v5에서 8·9번, v6에서 4·6·13번이었다. 실행 평균(v5 23.7·23.3, v6 25.9·25.4·23.7)은 이 횟수에 따라 오르내렸다.
- 낮은 호출을 빼고 보면 v5는 약 25.5, v6은 약 26.9로 v6이 약 5% 더 든다. 모든 호출이 26.9라면 무료 할당으로 하루 약 370건이고, 가장 비싼 호출(29.0) 기준으로는 약 345건이다.

그래서 v6에서는 Workers AI를 많이 부르는 날 상한 400에 닿기 전에 무료 할당이 먼저 바닥날 수 있다. 2026-12-22부터 Workers AI가 새 문장을 모두 맡으므로, 할당이 바닥나면 한국 시간 오전 9시까지 새 번역이 `quota_exhausted`로 멈춘다(캐시된 문장은 계속 나온다). 상한을 낮출지는 [후속 작업](FOLLOW-UP.md)에 있다.

다른 무료 한도와 비교:

| 한도 (무료 플랜) | 이 서비스의 사용량 | 여유 |
| --- | --- | --- |
| Workers AI 10,000 neurons/일 | 호출 1건당 약 22.6(v3). v6은 낮게 나온 호출을 빼면 약 27\~29, 실행 평균은 약 24\~26. 2026-12-22부터 새 문장은 모두 여기서 나간다 | v6 기준 하루 호출 약 345\~370회(실행 평균으로는 약 385\~420회)에서 할당이 끝난다. 호출 수는 `GLOBAL_DAILY_LIMIT` 400으로 묶는다 |
| KV 쓰기 1,000/일 | 저장하는 새 답 1건당 1 + 매시 `popular.json` 24/일 | 새 답 약 976건/일. 넘으면 답은 나가지만 저장하지 못한다(`store_error`). 지금은 새 답이 하루 400건(Workers AI 상한)을 넘지 못해 닿지 않는다 |
| D1 쓰기 100,000행/일 | 새 문장 1건당 색인까지 세면 최대 약 38행(2026-10-22 실측). 표의 행만 세면 제한·상한 2행에 처음 세는 표현 1개당 3행이지만, D1은 색인 쓰기도 센다 | 새 문장 약 2,500건/일. 넘으면 `storage_limit`. 지금은 새 문장만 보면 Workers AI 상한 400이 훨씬 먼저 닿는다(400건이면 약 15,000행). Claude가 주 모델이던 때에는 상한 3,000회보다 KV·D1 한도가 먼저였다 |
| Workers 요청 100,000/일 | `/api/*`만 셈 | 약 10만 요청/일 |
