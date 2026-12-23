# 다음 세션 인계 (2026-10-19 저녁)

> **2026-12-22 추가**: 소유자 결정으로 무료 모델만 쓴다. 새 문장은 Cloudflare Workers AI(Gemma)가 번역하고, Claude는 코드에 남아 있지만 부르지 않는다(`MODEL_PROVIDER=workers-ai`, `MODEL_FALLBACK=` 빈 값, `PAID_DAILY_LIMIT=0`). 그래서 바로 아래 2026-10-22 추가를 포함해 이 문서에서 Claude를 기본 모델로 말하는 곳과 유료 비용 이야기는 지난 내용이다. 지금 설정은 [`MODELS.md`](MODELS.md#지금-설정-무료-모델만-2026-12-22부터)에 있다. 같은 때(2026-12-23) README를 짧게 줄이고 나머지를 `docs/`의 [`ARCHITECTURE.md`](ARCHITECTURE.md), [`OPERATIONS.md`](OPERATIONS.md), [`MODELS.md`](MODELS.md), [`EVALUATION.md`](EVALUATION.md)로 옮겼다. 이 문서는 2026-10-19 저녁의 기록이라, 본문은 README를 가리키던 곳에 지금 문서를 적어 넣은 것 말고는 고치지 않았다. 본문의 "링크로만 공유하는 베타"도 그때 표현이다. 지금은 주소를 아는 사람이면 누구나 사이트를 쓸 수 있고, 검색 엔진에는 `noindex`로 일부러 노출하지 않는다. 본문에 적힌 배포된 커밋이나 되돌릴 대상도 그때 것이니, 지금 것은 git 기록과 대시보드에서 본다.
>
> **2026-10-22 추가**: 기본 모델을 Anthropic(Claude Haiku 5.5)으로 바꿨다. 무료 모델(Gemma)은 Claude가 답하지 못할 때만 쓰는 보조다. push한 뒤의 확인은 [`FOLLOW-UP.md`](FOLLOW-UP.md) "지금 꼭 할 일" 1번에 있다. 그 전에 프롬프트 v6이 든 `main`은 2026-10-22 10:47(한국 시간)에 push돼 10:49에 배포됐다(그때는 Gemma가 기본). 그래서 아래의 "모델" 설명, "push 전"이라는 말, 비용 이야기, "정할 것"의 "Claude 전체 전환(3단계) 시점"은 지난 내용이다. 지금 순서와 상한은 [`MODELS.md`](MODELS.md) "모델 순서와 상한"에 있다. 남은 일은 FOLLOW-UP 맨 위 "지금 꼭 할 일"과 끝 쪽 "2026-10-22 점검에서 남은 것"에 있다. 같은 날 점검에서 나온 것 가운데 전환에 걸리는 것은 함께 고쳤다.
>
> **2026-10-20 추가**: 두 번째·세 번째 세션까지 끝낸 뒤 남은 일은 [`FOLLOW-UP.md`](FOLLOW-UP.md) 맨 위 "지금 꼭 할 일"에 있다. 이 문서의 아래 내용은 2026-10-19 저녁 기준이다. 그 뒤로 번역 평가 세트와 프롬프트 v6을 커밋했고(브랜치 `claude/zalpha-decoder-handoff-90d308`, 2026-10-20 로컬 `main`에 합침, push 전), Turnstile 실제 토큰 확인(2-1)은 2026-10-22에 통과했다.

첫 세션이 길어져서 새 세션으로 넘긴다. 새 세션은 다음 순서로 읽으면 된다.
1. 이 문서
2. [`FOLLOW-UP.md`](FOLLOW-UP.md): 전체 후속 목록과 결정 기록
3. [`README.md`](../README.md)와, 2026-12-23에 거기서 옮긴 [`ARCHITECTURE.md`](ARCHITECTURE.md)(구조), [`OPERATIONS.md`](OPERATIONS.md)(운영 명령, 로그, 배포, 되돌리기)

## 1. 지금 상태

- **배포**: `main`의 `9d15840`이 2026-10-19 11:24Z(한국 20:24)에 배포됐다.
  - 주소: https://zalpha-decoder-web.hs827.workers.dev
  - 링크로만 공유하는 베타이고, 검색 노출은 막혀 있다(`noindex`).
  - 대시보드에서 바로 이전 배포는 `fa25625` 커밋으로 만든 버전이다(16:27 KST push).
- **배포 방식**: `main`에 push하면 Workers Builds가 다음을 차례로 한다.
  1. `npm run check`: 타입 검사, 테스트, 사이트 키 확인, 사이트 빌드
  2. D1 마이그레이션 적용
  3. `wrangler deploy`

  Deploy command는 소유자가 대시보드에서 바꿔 두었다. 문서만 바뀐 push도 이 과정을 전부 다시 돈다.
- **push 상태**: `main`은 `origin/main`(`9d15840`) 위에 이 인계 문서 커밋만 더한 상태다. `git status`와 `git log origin/main..HEAD`로 확인한다.
- **원격 D1**: 마이그레이션 `0001`~`0006`이 적용돼 있다.
  - 쓰는 테이블: `expression_counts`, `expression_monthly`, `expression_seen`, `blocked_expressions`, `rate_limits`, `ai_daily`, `paid_daily`
  - 더 쓰지 않는 테이블: `expression_daily`. 이전 버전이 여기에 쓰면 `expression_monthly`로 옮겨 적는 트리거 2개가 달려 있다.
- **모델**
  - 기본은 무료 Gemma 4 26B(Workers AI)이고, 하루 400건까지다.
  - 무료 쪽이 답하지 못하면 Claude Haiku 5.5로 넘긴다. 한국 날짜로 하루 100건까지다.
  - 배포된 프롬프트는 v5다. 두 번째 세션이 v6을 커밋해서(2026-10-20) 코드의 `PROMPT_VERSION`(`worker/decode.ts`)은 6이고, 아직 push하지 않았다. push하면 v6이 배포된다.
- **이번 세션에 들어간 것** (커밋 `631171c..9d15840`)
  - **Anthropic 오류 처리**: 키·크레딧 오류는 재시도하지 않는다. 응답은 우리 검사기로 검사한다.
  - **운영 명령**: `npm run block / unblock / blocked / top` (`scripts/expressions.mjs`)
  - **인기 목록**: 한국 날짜 기준 이번 달, 영어·한국어 따로 상위 10개, 횟수 표시. 월별 횟수(`expression_monthly`)와 누적 횟수는 지우지 않는다.
  - **로그**: 이벤트 이름은 영어이고, 오류·경고에만 한국어 `msg`가 붙는다. 하루 상한의 80%에서 경고한다(`usage_warning`).
  - **보안**
    - 본문은 8KB까지만 받는다.
    - Turnstile 토큰의 hostname과 action까지 확인한다.
    - D1·KV 무료 한도를 넘으면 `503 storage_limit`로 답한다.
  - **운영**: 배포용 빌드에서 Turnstile 사이트 키를 확인한다(`scripts/check-build-env.mjs`). README에 되돌리기와 D1 복구 방법을 적었다(지금은 [`OPERATIONS.md`](OPERATIONS.md) "되돌리기와 복구").
  - **화면**
    - 광고 차단기 안내
    - 결과 위에 따옴표로 감싼 입력 문장과 "영어 → 한국어" 같은 방향 줄
    - 스크린리더 알림
    - 로딩 막대 높이
- **확인한 것**: 테스트 207개가 통과한다. 배포 뒤에는 다음을 확인했다.
  - 실제 사이트 키로 빌드됐다.
  - 8KB가 넘는 본문은 413으로 막힌다.
  - Turnstile 위젯이 실제 주소에서 정상으로 뜬다.
  - 토큰 없이 새 문장을 보내면 403 `turnstile_failed`로 막힌다.
  - 정각 Cron으로 월별 목록이 갱신된다.

## 2. 먼저 확인할 것 (사람이 해야 함)

### 1) 실제 Turnstile 토큰이 새 확인을 통과하는지 (커밋 `93f00ca`)

> **결과: 통과 (2026-10-22).** 소유자가 운영 사이트에서 처음 넣는 문장 2개를 디코드했다. 원격 D1을 읽어 보니 그날 `rate_limits`에 1명·2건, `ai_daily`에 2건이 남았다. 둘 다 Turnstile을 통과한 새 문장에만 생기는 기록이라, `wrangler tail` 없이 이것으로 확인했다(`rate_limits`는 날짜가 지나면 매시 정리에서 지워진다). 아래 확인 방법과 실패 대응은 기록으로 남겨 둔다.

서버가 토큰의 hostname(`ALLOWED_ORIGINS`)과 action(`decode`)까지 확인하도록 바뀐 뒤, 실제 토큰으로는 아직 확인하지 못했다. Claude의 브라우저에서는 체크박스가 떠서 확인할 수 없었다. Claude는 체크박스를 누르지 않는다.

**확인 방법**
1. `npx wrangler tail zalpha-decoder-web`를 켠다. 형식 옵션 없이 켜야 로그 줄이 그대로 보인다. `--format json`을 쓰면 따옴표가 `\"`로 바뀌어 보인다.
2. 사이트에서 **처음 넣는 문장**을 디코드한다. 이미 넣어 본 문장은 캐시라서 Turnstile을 거치지 않는다.

**통과하면**: `count` 줄에 `"turnstile":"ok"`가 찍힌다.

**실패하면**: `decode` 줄에 `"rejected":"turnstile"`와 `"turnstile":"hostname_mismatch"` 또는 `"action_mismatch"`가 찍히고, 화면에는 "자동 요청 확인에 실패했어요"가 뜬다. 이 상태에서는 새 디코드가 모두 막힌다. 다음 순서로 대응한다.
1. **바로 되돌린다.** 대시보드 → Workers → `zalpha-decoder-web` → Deployments에서 `fa25625`로 만든 버전으로 되돌린다.
   - `e7ceb14`~`9d15840`의 변경(8KB 제한, storage_limit, 화면 개선 등)도 함께 빠진다.
   - 이 구간에는 마이그레이션 변경이 없어서 DB는 그대로 써도 된다.
2. **고치기 전에는 push하지 않는다.** 고친 커밋이나 `git revert 93f00ca`가 들어가기 전까지는 아무것도 push하지 않는다. 이 인계 문서 커밋도 마찬가지다. push하면 문제 코드가 다시 배포된다.
   - `git revert 93f00ca`를 하면 `worker/handle-decode.ts`의 import 줄과 `worker/http.ts`에서 작은 충돌이 난다.
3. **원인을 찾는다.** 지금 로그에는 실패 이유만 남고, siteverify가 실제로 돌려준 hostname·action 값은 남지 않는다. 먼저 `verifyTurnstile`이 그 두 값을 이유와 함께 돌려주게 하고, `decode`·`count` 로그에 남겨서 확인한다.

### 2) (선택) 화면 확인

- 광고 차단기를 켠 브라우저에서 **처음 넣는 문장**으로 디코드하면 "사람 확인 도구(Cloudflare Turnstile)를 불러오지 못했어요…" 안내가 나오는지 본다. 이미 넣어 본 문장은 캐시라서 안내 없이 결과가 나온다.
- 휴대폰에서 결과 위에 따옴표로 감싼 입력 문장과 "영어 → 한국어" 줄이 잘 보이는지 본다.

### 3) (사용량이 쌓이면) 배포 사이트의 월별 인기 목록 확인

배포 사이트에서는 아직 실제 항목이 있는 목록으로 확인하지 못했다. 지금까지는 한 사람만 써서 3회 기준을 채운 표현이 없다. 서로 다른 사람의 사용이 쌓이면 다음을 확인한다.
- 정각 뒤 `/api/popular`의 `generated_at`과 `lists`(언어별 `month`, `items[].count`)
- tail의 `count` 줄(`counted`, `already_seen`)과 `popular_rebuilt` 줄

## 3. 다음 작업 후보 (추천 순)

### Claude가 바로 할 수 있는 것

**1. 번역 품질 평가 세트**(약 40문장, 규칙 채점)를 만들고 프롬프트를 조정한다. → **했다(2026-10-19~20, 두 번째 세션).** 43문장 평가 세트와 채점 스크립트를 만들었고 결과는 [`EVALUATION.md`](EVALUATION.md) "번역 품질 평가 세트", 남은 일은 FOLLOW-UP "번역 품질"에 있다. 아래는 처음 계획할 때의 메모다.
- 예: `chopped`(못생겼다)가 들어간 문장의 밈 번역이 "폼 미쳤음"(칭찬)으로 나와 뜻이 반대였다.
- 이미 있는 도구가 있다: `npm run samples`(`scripts/samples.json` 20문장, 원본 응답은 `samples/latest.json`). 다른 터미널에 `npm run dev`가 떠 있어야 한다. 평가 세트는 이걸 넓혀서 만든다.
- 기준선은 v5로 새로 돌린 결과를 쓴다. README의 샘플 표는 v3 결과라서 이모지가 섞여 있다(그 표는 2026-12-23에 [`EVALUATION.md`](EVALUATION.md)로 옮겼고, 지금은 v6 결과다).
- 로컬 KV에 결과가 `r:<PROMPT_VERSION>:…` 키로 캐시된다. 프롬프트를 고칠 때마다 `PROMPT_VERSION`을 올리거나 로컬 캐시를 비워야 새 결과가 나온다(stderr의 HIT/MISS로 확인).
- 로컬에서 돌려도 Workers AI는 운영과 같은 계정의 무료 할당(하루 10,000 뉴런)을 쓴다. 한 번 돌리는 데 약 9%가 든다. 할당이 바닥나면 운영 요청이 유료 보충으로 넘어갈 수 있으니, 돌리기 전에 소유자에게 알린다.
- 로컬 `.dev.vars`에는 Anthropic 키가 없다. 유료 모델과 비교하려면 예상 비용 승인과 소유자의 키 추가가 둘 다 필요하다.
- 운영에서 `PROMPT_VERSION`을 올리면 번역 캐시가 모두 무시돼서, 배포 직후 모델 호출이 늘어난다.

**2. `expression_daily` 테이블 지우기 ②단계**: 마이그레이션 `0007`에 `DROP TABLE IF EXISTS expression_daily;`(`0004`와 같은 방식)를 넣는다.
- ①단계(정리 코드에서 빼기)는 `b895708`로 배포됐다. 테이블을 지우면 트리거도 함께 지워진다.
- 함께 정리할 곳
  - 테스트: `decode.test.ts`의 트리거 테스트, 정리 테스트, beforeEach
  - README(지금은 [`ARCHITECTURE.md`](ARCHITECTURE.md)의 저장소 표, [`OPERATIONS.md`](OPERATIONS.md)의 0006·0002 절): 저장소 표의 `expression_daily` 행, 0006·0002 절
  - `worker/popular.ts`: `cleanupExpired` 주석
- 지운 뒤 되돌릴 때의 영향
  - `fa25625` 버전으로 되돌리면 매시 정리에서 `cleanup_error`가 찍힐 뿐 문제없다(그 버전은 이 테이블을 지우기만 한다).
  - 0006 이전 코드(`631171c` 무렵)로 되돌리면 표현 집계와 인기 목록 갱신이 실패한다.
- Turnstile 실제 토큰 확인(2-1)이 끝나고, 이전 버전으로 되돌릴 일이 없다고 소유자가 판단한 뒤에 한다.

**3. 지난달 인기 표현 보기**: `expression_monthly`에 달마다 쌓이고 있어서, 이번 달 목록과 같은 쿼리에 달만 바꾸면 된다(`worker/popular.ts`의 `topOfMonth`). 화면에 "지난달" 보기를 어떻게 둘지는 소유자와 정한다.
- `popular.json`은 매시 정각에만 다시 만들어진다. 그래서 배포 뒤 첫 정각까지는 KV에 예전 형식이 남는다(읽기 캐시 300초 포함).
- 응답 형태를 바꿀 때는 `lists`를 그대로 두고 새 필드를 덧붙인다. 화면과 `handlePopular`는 그 필드가 없어도 동작해야 한다. 지난번 월별 목록 배포 때도 인기 목록이 잠깐 숨었다.
- 로컬에서는 `curl http://localhost:8787/cdn-cgi/handler/scheduled`로 Cron을 직접 돌려 확인한다.

**4. 2단계 기능**(FOLLOW-UP "2단계" 참고)
- 인기 표현 결과 영구 보관
- 검수 파이프라인과 `/term/<slug>/` 페이지
- 공유 카드
- RAG 슬랭 사전
- 다른 언어

### 소유자가 정하거나 해야 하는 것

**정할 것**
- 공개 때 인기 목록 최소 횟수(`POPULAR_MIN_COUNT`, 지금 3)
- 도메인 이름과 연결 시점
- 공개 때 인기 목록을 승인제로 바꿀지
- 2단계 언어
- Claude 전체 전환(3단계) 시점

**대시보드나 외부 서비스에서 할 것**
- 외부 업타임 감시 서비스 가입(`/api/popular`의 `generated_at` 감시)
- Workers Logs에 IP나 위치가 남는지 확인
- 공개 때 검색 노출 차단 풀기(`PUBLIC_ALLOW_INDEXING`)
- 도메인이 생긴 뒤 WAF 요청 제한 규칙 걸기

## 4. 작업 규칙

### 소유자 요청

- 설명은 **한국어**로 한다. 어려운 용어 대신 예시와 시나리오로 풀어서 설명한다.
- **커밋은 작게** 나누고, **push는 소유자가** 한다. 배포는 push로만 일어난다.
- **유료 API**(Anthropic)를 부르기 전에 예상 비용을 알리고 승인을 기다린다.
- Turnstile이나 CAPTCHA는 대신 풀지 않는다. 체크박스가 필요하면 소유자에게 부탁한다.
- 비밀값(`.dev.vars`, Worker 시크릿)은 출력하지 않는다.
- **원격 D1·KV를 바꾸는 일은 승인을 받은 뒤에 한다.** 마이그레이션 수동 적용, 데이터 삭제, `npm run block`/`unblock`이 여기에 해당한다.
  - `npm run block/unblock/blocked/top`은 기본으로 **배포된 DB**에 실행된다.
  - 로컬에서 시험할 때는 `npm run blocked -- --local`처럼 `--` 뒤에 `--local`을 붙인다. `--` 앞에 붙이면 원격에 실행된다.
  - 평소에는 push할 때 Deploy command가 마이그레이션을 적용한다.

### 지금까지 지켜 온 관례

- 마이그레이션은 "추가 먼저, 삭제는 나중" 규칙을 따른다([`OPERATIONS.md`](OPERATIONS.md) "Workers Builds 연결").
- 커밋 전에 `npm run check`가 통과해야 한다. Workers Builds도 같은 검사를 하고, 실패하면 배포되지 않는다.
- 동작이 바뀌면 README와 `docs/`의 해당 문서(ARCHITECTURE, OPERATIONS, MODELS, EVALUATION), FOLLOW-UP도 함께 고친다. FOLLOW-UP의 끝낸 항목은 지우지 않고 `[x]`와 날짜를 적는다.
- 커밋 메시지는 영어로 짧게 쓰고, 맞으면 `Page:`, `Docs:` 같은 영역을 앞에 붙인다.
- 변경을 커밋하기 전에 여러 관점으로 검토하고, 나온 문제를 고친 뒤 커밋했다. 관점은 정확성, 보안·개인정보, 비용·무료 한도, 문서와 코드 일치였다. 같은 수준으로 검토하되, 워크플로나 서브에이전트를 쓸지는 그때 소유자에게 묻는다.
