# 운영과 배포

로컬에서 돌리는 법, 환경 변수, 소유자 명령, 로그, 검색 노출 스위치, 배포와 되돌리기를 적은 문서다. 2026-12-23에 README에서 옮겼다. 구조와 API는 [ARCHITECTURE.md](ARCHITECTURE.md), 모델은 [MODELS.md](MODELS.md), 번역 평가는 [EVALUATION.md](EVALUATION.md), 남은 일은 [FOLLOW-UP.md](FOLLOW-UP.md)에 있다. 이 문서에서 "2026-12-22부터"는 그날 결정한 무료 전용 설정을 가리킨다. 설정을 바꾼 커밋은 2026-12-23이고, 운영 사이트에는 그 커밋이 2026-12-24 01:36(한국 시간)에 배포된 때부터 적용됐다.

## 로컬 개발

필요한 것: Node.js 22.22 이상(`.node-version`은 22), Cloudflare 계정. 유료 API 키는 필요 없다. 로컬도 운영처럼 Workers AI만 쓴다(`.dev.vars.example`의 `MODEL_PROVIDER=workers-ai`, 소유자 결정 2026-12-22). Workers AI는 `wrangler dev`에서도 원격으로 호출되므로 `npx wrangler login`이 필요하고, 운영 사이트와 같은 계정의 무료 할당(하루 10,000 neurons)을 쓴다. 그래서 로컬 상한을 낮게 두었다(`GLOBAL_DAILY_LIMIT=50`. 프롬프트 v6 기준으로 할당의 약 14%). 캐시 적중은 할당을 쓰지 않는다.

```bash
npm ci
cp .dev.vars.example .dev.vars   # Turnstile 테스트 키, 로컬 제한, Workers AI 설정, DEBUG_META=1
npx wrangler login
npm run db:migrate:local         # 아직 적용하지 않은 마이그레이션(0002 등)만 적용한다
npm run dev                      # 사이트를 빌드하고 http://localhost:8787 에서 사이트 + API 실행
```

- 화면을 고치면서 바로 보려면, `npm run dev`를 띄운 채로 다른 터미널에서 `npm run dev:web`을 실행한다(http://localhost:4321, `/api`는 8787로 프록시). 이 개발 서버에는 `_headers`(CSP)가 적용되지 않는다. CSP까지 확인하려면 8787에서 본다.
- 로컬에서는 Cloudflare가 공개한 Turnstile 테스트 키를 쓴다. 사이트 키는 `1x00000000000000000000AA`, 비밀 키는 `.dev.vars.example`에 있고, 둘 다 항상 통과한다.
- Cron을 직접 실행(기한이 지난 행 삭제 → `popular.json` 갱신): `curl http://localhost:8787/cdn-cgi/handler/scheduled`. `.dev.vars.example`은 `POPULAR_MIN_COUNT=1`이라, 표현이 한 번만 집계돼도 목록에 나온다.
- 같은 사람(로컬에서는 모두 같은 IP)이 같은 표현을 다시 찾으면 그날은 더 세지 않는다. 로그의 `count` 줄에서 `counted`와 `already_seen`으로 확인한다. 로컬에서 다시 세려면 로컬 D1의 표시를 지운다: `npx wrangler d1 execute zalpha-decoder --local --command "DELETE FROM expression_seen"`
- 로컬은 Workers AI만 쓴다(`.dev.vars.example`의 `MODEL_PROVIDER=workers-ai`, `MODEL_FALLBACK=`, `PAID_DAILY_LIMIT=0`, `GLOBAL_DAILY_LIMIT=50`). 운영(`wrangler.jsonc`)과 같은 모델이고 상한만 낮다. UTC 날짜 하루 50회(재시도 포함)를 넘으면 `daily_cap_reached`다. 로컬 상한은 로컬 D1의 `ai_daily`로 센다. 계정의 무료 할당이 바닥나면 `quota_exhausted`다. 평가 실행처럼 새 문장을 많이 보낼 때는 먼저 소유자에게 알린다. 운영 사이트와 같은 할당을 쓰기 때문이다.
- 예전에 복사한 `.dev.vars`는 값이 다르다. `MODEL_PROVIDER=anthropic`이 든 파일(2026-10-22 저녁부터 2026-12-23까지의 예시)은 그대로 두면 계속 Claude를 부른다. 키가 들어 있으면 새 문장마다 과금되고, 키가 없으면 새 디코드가 모두 `model_unavailable`이다. 그보다 오래된 파일은 Workers AI로만 돈다(`MODEL_PROVIDER=workers-ai`가 들어 있거나, 그 줄이 없어서 `wrangler.jsonc`의 값을 따른다). 다만 로컬 상한이 예전 값(`GLOBAL_DAILY_LIMIT=1000`, 그 줄이 없으면 `wrangler.jsonc`의 400)이라, 로컬 실행이 운영 사이트와 함께 쓰는 무료 할당을 다 쓸 수 있다. 로컬을 지금 예시와 맞추려면 `.dev.vars.example`을 다시 복사한다.
- 값 하나를 그 실행에만 바꾸려면 `npx wrangler dev --var GLOBAL_DAILY_LIMIT:100`처럼 띄운다. `--var`가 `.dev.vars`보다 우선한다(2026-10-22 확인). `npx wrangler dev`는 사이트를 빌드하지 않으므로 `dist/`가 없으면 `npm run dev`를 한 번 먼저 띄운다.
- Claude로 돌려 보기(유료, 운영에서는 꺼 둔 순서): `.dev.vars`의 `# ANTHROPIC_API_KEY=` 줄에서 `#`를 지우고 키를 넣은 뒤 `npx wrangler dev --var MODEL_PROVIDER:anthropic --var PAID_DAILY_LIMIT:200`으로 띄운다. 새 문장마다 과금되므로(1건 약 $0.0004~0.001) 먼저 소유자에게 묻는다. 이렇게 띄우면 Claude가 먼저이고 보조는 없다. 한국 날짜 하루 200회(약 $0.2)를 넘으면 `daily_cap_reached`이고, Claude가 429를 주면 바로 `model_busy`다. 키가 없으면 새 디코드가 모두 `model_unavailable`이다(`model_skipped` 줄). Claude 모델을 바꿔 보려면 `--var ANTHROPIC_MODEL:<모델 id>`를 더한다(예: `claude-sonnet-5-5`. 1건이 Haiku의 10배가 넘는다).
- 모델끼리 비교할 때는 모델마다 `--persist-to <새 폴더>`를 붙여 로컬 저장소를 따로 쓴다. 캐시 키에 모델 이름이 없어서, 같은 저장소면 앞 모델의 답이 캐시에서 나온다. 새 폴더에는 먼저 마이그레이션을 적용한다: `npx wrangler d1 migrations apply zalpha-decoder --local --persist-to <폴더>`.
- 테스트는 `.dev.vars`와 상관없이 Workers AI 먼저, 보조 없음, 키 빈 값, `MODEL_FALLBACK_ON=any`로 돈다(`vitest.config.ts`). 보조를 켜는 테스트와 `limits` 테스트는 그 값을 따로 넣는다. Claude 쪽 테스트도 가짜 모델만 쓴다.
- 배포 때와 같은 검사(타입 검사 → 테스트 → 사이트 빌드 → 화면 스크립트 검사): `npm run check`. 하나씩 돌리려면 `npm run typecheck`, `npm test`, `npm run build`. `npm run dev`(`astro build && wrangler dev`)는 화면 스크립트 검사를 하지 않는다.
- 번역 평가 세트 실행: `npm run samples`. 쓰는 법과 옵션은 [번역 품질 평가 세트](EVALUATION.md#번역-품질-평가-세트-43문장)에 있다. 한 번에 무료 할당의 약 10%를 쓰므로 먼저 소유자에게 알린다. 43문장에 재시도까지 최대 86회를 부르므로, 로컬 상한(50)을 그 실행에만 올려서 띄운다(`npx wrangler dev --var GLOBAL_DAILY_LIMIT:100`).
- Lighthouse(모바일): `npm run dev`를 띄우고 `npx lighthouse http://localhost:8787/ --form-factor=mobile --only-categories=performance,accessibility,seo,best-practices`. 기본 빌드는 검색 노출을 막아 두어서 SEO 점수가 낮게 나온다(의도한 것). SEO까지 보려면 `PUBLIC_ALLOW_INDEXING=true npm run dev`로 빌드한다.

### 환경 변수

`wrangler.jsonc`의 `vars`(로컬에서는 `.dev.vars`가 덮어씀)와 시크릿:

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `MODEL_PROVIDER` | `workers-ai` | 주 모델. `workers-ai`(`WORKERS_AI_MODEL`) 또는 `anthropic`(`ANTHROPIC_MODEL`, 키 필요). 비우면 `workers-ai`. 모르는 값이면 캐시 미스가 모두 500(`internal`)이다. 2026-12-22부터 `workers-ai`다(2026-10-22부터 그때까지는 `anthropic`). 로컬(`.dev.vars.example`)도 `workers-ai`다 |
| `WORKERS_AI_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Workers AI 모델 |
| `WORKERS_AI_JSON_MODE` | `off` | `off`, `json_object`, `json_schema` |
| `ANTHROPIC_MODEL` | `claude-haiku-5-5` | Anthropic 모델. 비우면 `claude-haiku-5-5`. `MODEL_PROVIDER`나 `MODEL_FALLBACK`이 `anthropic`일 때만 쓰인다(운영에서는 지금 쓰이지 않는다) |
| `DAILY_LIMIT` | `30` | 한 사람(IPv4 주소, IPv6 `/64`)이 한국 날짜 하루에 할 수 있는 새 디코드 수. `0`이면 새 디코드를 모두 멈춘다(캐시 적중은 계속) |
| `GLOBAL_DAILY_LIMIT` | `400` | 모든 사람을 합친 UTC 날짜 하루 Workers AI 호출 수(주 모델이든 보조든, 재시도 포함). 무료 할당(하루 10,000 neurons)에 맞춰 잡은 값이지만, 프롬프트 v6에서는 빠르면 약 345~370회에서 할당이 끝나서 400회가 모두 할당 안에 들지 않을 수 있다. 무료 플랜에서는 그 뒤 호출이 실패할 뿐 과금되지 않고, Workers Paid에서는 넘는 만큼 과금된다([지금 설정](MODELS.md#지금-설정-무료-모델만-2026-12-22부터)). `0`이면 Workers AI를 부르지 않는다. 지금처럼 Workers AI가 주 모델이면 새 디코드가 모두 멈추고, 보조면 보조만 꺼진다. 로컬은 `50`(운영 사이트와 같은 할당을 쓰므로 낮게 둔다) |
| `MODEL_FALLBACK` | 빈 값 | 보조 모델. 주 모델이 답하지 못할 때 1회(+재시도 1회) 부를 다른 쪽 모델(`workers-ai` 또는 `anthropic`). 언제 부를지는 `MODEL_FALLBACK_ON`이 정한다. 비었거나, 모르는 값이거나, 주 모델과 같으면 보조가 없다. 2026-12-22부터 빈 값이라 보조가 없다(그 전에는 `workers-ai`). 로컬도 빈 값이다 |
| `MODEL_FALLBACK_ON` | `limits` | 보조 모델을 부르는 때. `limits`: 주 모델의 상한·무료 할당·크레딧(Console 월 사용 한도 포함)이 떨어졌거나 속도 제한(429)에 걸렸을 때만 부른다. 장애·요청 거절·키 없음·쓸 수 없는 답·두 번 거절이면 부르지 않는다(`decode` 줄에 `free: "not_limit"`). 그 밖의 값(비었거나 줄이 없을 때 포함)은 `any`: 주 모델이 어떤 이유로든 답하지 못하면 부른다. 지금은 운영에도 보조가 없어서 이 값은 쓰이지 않는다. 로컬(`.dev.vars.example`)에는 이 줄이 없어 `limits`지만, 보조가 없으므로 상관없다. 테스트는 `any` |
| `PAID_DAILY_LIMIT` | `0` | 모든 사람을 합친 한국 날짜 하루 Claude 호출 수(주 모델이든 보조든, 재시도 포함). `0`이면 Claude를 부르지 않는다. 2026-12-22부터 `0`이다. Claude가 주 모델일 때 `0`이면 새 디코드가 모두 멈추고, Claude가 보조면 보조만 꺼진다. 2026-10-22 저녁부터 이 설정이 배포되기 전까지는 `3000`이었다. 1회 약 $0.0004\~0.001이라 다 써도 하루 약 $1.2\~3이고, 무료 플랜에서는 KV·D1 하루 한도 때문에 3,000회를 다 쓰기 전에 캐시 저장과 새 번역이 먼저 멈춘다([모델 순서와 상한](MODELS.md#모델-순서와-상한-anthropic-먼저-무료-모델-보조)). 로컬도 `0` |
| `POPULAR_MIN_COUNT` | `3` | 인기 목록에 오르는 최소 그달 합계 |
| `ALLOWED_ORIGINS` | `https://zalpha-decoder-web.hs827.workers.dev` | 쉼표로 구분. 값이 있으면 다른 출처의 POST를 막는다. 로컬은 `.dev.vars`에서 빈 값으로 덮어써 끈다 |
| `DEBUG_META` | `0` | `1`이면 응답에 provider·model·토큰·neurons를 넣는다. 보조 모델이 답했으면 그 전에 실패한 주 모델의 시도도 `primary`에 넣는다 |
| `TURNSTILE_SECRET_KEY` | 시크릿 | Turnstile 비밀 키 |
| `IP_HASH_SECRET` | 시크릿 | 일일 제한 해시와 표현 중복 확인 표시에 쓰는 HMAC 키 |
| `ANTHROPIC_API_KEY` | 시크릿 | `MODEL_PROVIDER`나 `MODEL_FALLBACK`이 `anthropic`일 때만 쓴다. 2026-12-22부터 운영은 둘 다 아니라서 필요 없고, 시크릿이 남아 있어도 읽지 않는다. Claude를 쓸 때는 만료일 없는 유효한 키여야 한다. 로컬에서도 필요 없다(Claude로 돌려 볼 때만 `.dev.vars`에 넣는다). Claude가 주 모델인데 키가 없으면 Claude를 건너뛴다(`model_skipped`). 그때 `MODEL_FALLBACK_ON`이 `limits`면 보조도 부르지 않아 새 디코드가 모두 `model_unavailable`이다(`any`면 보조 모델이 답한다) |

`DAILY_LIMIT`·`GLOBAL_DAILY_LIMIT`는 0 이상의 정수만 받는다. 비우거나 숫자가 아니면 기본값을 쓴다(`0`은 멈춤으로 읽는다). `PAID_DAILY_LIMIT`도 0 이상의 정수만 받지만, 비우거나 숫자가 아니면 `0`으로 읽는다. 돈이 드는 값이라 잘못 넣었을 때 쓰지 않는 쪽으로 정했다. Claude가 주 모델일 때는 이때 새 디코드가 모두 멈춘다(`new_decodes_paused`). 지금은 Workers AI가 주 모델이라 멈추지 않는다.

`.env`, 또는 Workers Builds의 Build variables(`.env.example` 참고. 모두 공개 값이고 빌드에 들어감):

| 이름 | 설명 |
| --- | --- |
| `PUBLIC_TURNSTILE_SITE_KEY` | Turnstile 사이트 키. 비우면 테스트 키를 쓴다 |
| `SITE_URL` | 정식 도메인(예: `https://example.com`). 있으면 canonical, og:url, og:image가 들어간다 |
| `PUBLIC_ALLOW_INDEXING` | `true`일 때만 검색 엔진 노출을 허용한다. 비우거나 다른 값이면 막는다. 검색 엔진에 노출하지 않기로 한 지금은 비워 둔다([검색 노출](#검색-노출)) |

## 운영 명령

저장소 맨 위에서 `npx wrangler login`이 된 상태로 실행한다. 기본은 배포된 DB와 KV이고, `npm run dev`의 로컬 DB와 KV에 하려면 `--` 뒤에 `--local`을 붙인다.

```bash
npm run block -- "표현"      # 인기 목록에서 표현 내리기
npm run unblock -- "표현"    # 내린 표현 되돌리기 (횟수 그대로)
npm run blocked              # 내린 표현 목록
npm run top                  # 누적 많이 찾은 표현 (언어별 상위 20개)
npm run blocked -- --local   # 로컬 DB에서 실행
npm run uncache -- '문장'    # 저장된 번역 한 건 지우기 (지우기 전에 물어본다, 다음 방문자 때 새로 번역)
```

### 저장된 번역 한 건 지우기

잘못된 번역이 KV에 저장되면 30일 동안 그 문장을 넣는 사람 모두에게 같은 번역이 나간다. `PROMPT_VERSION`을 올리면 저장된 문장이 전부 버려져서 문장마다 모델을 다시 부른다(지금은 Workers AI의 무료 할당을 쓰고, Claude가 주 모델이면 유료다). 한 문장만 고칠 때는 그 문장의 저장분만 지운다.

```bash
npm run uncache -- '문장'                     # 사이트가 스스로 고르는 방향
npm run uncache -- '문장' --direction ko-en   # 방문자가 방향 토글을 바꿔서 번역한 경우
npm run uncache:local -- '문장'               # npm run dev의 로컬 KV
```

- 문장은 작은따옴표로 감싼다. 큰따옴표 안에서는 zsh가 `!`와 `$`를 바꿔 버린다(예: `"레전드!!"`의 `!!`가 직전 명령으로 바뀐다). 문장에 `'`가 있으면 `'it'\''s'`처럼 쓴다. 문장이 `--`로 시작하면 그대로 적으면 되지만, `--local`처럼 옵션 이름 같은 꼴이면 앞에 띄어쓰기를 하나 넣는다.
- 문장은 방문자가 넣은 대로 적으면 된다. 앞뒤 공백, 겹친 공백, 대소문자, 문장부호, 반복 글자는 사이트와 같은 규칙([입력 정규화](ARCHITECTURE.md#입력-정규화))으로 정리해서 같은 키(`r:<PROMPT_VERSION>:<방향>:<해시>`)를 찾는다. 방향을 적지 않으면 사이트처럼 글자를 보고 고른다(`detectDirection`). `--direction`은 `en-ko`(영어→한국어) 또는 `ko-en`(한국어→영어)이다.
- 배포된 KV에서 지우기 전에는 지울 번역의 캐주얼 문장, 모델, 저장 시각을 보여 주고 "지울까요? [y/N]"를 묻는다. `y`를 넣어야 지운다. 묻지 않고 지우려면 `--yes`를 붙인다. 로컬(`uncache:local`)은 묻지 않는다.
- 지우면 지운 키, 그 번역의 캐주얼 문장, 모델, 저장 시각을 보여 준다. 다음에 누가 그 문장을 넣으면 모델을 한 번 새로 부른다(지금은 Workers AI의 무료 할당에서 1번. Claude가 주 모델이면 유료 호출 1번, 약 $0.001). 배포된 KV는 사이트에 반영되기까지 1분쯤 걸리고, 그동안은 지운 번역이 나올 수 있다.
- 저장된 것이 없으면 아무것도 지우지 않고, 반대 방향으로 지우는 명령을 알려 준다. 연락처처럼 보이는 문장은 처음부터 저장하지 않으므로 지울 것이 없다. Claude가 주 모델이던 때에 무료 보조 모델이 대신 답한 문장도 저장하지 않았다.
- 빈 문장과 문장부호뿐인 문장은 거절한다. 사이트도 번역하지 않는 입력이다.
- 기본은 배포된 KV다. 로컬은 `npm run uncache:local`을 쓴다. `npm run uncache --local -- '문장'`처럼 `--local`을 `--` 앞에 쓰면 npm이 자기 옵션으로 가져가서 스크립트에 닿지 않는다. 그래도 배포된 KV에서 지우기 전에 묻기 때문에, 그 질문을 보고 알아챌 수 있다. `--direction`을 `--` 앞에 붙이면 거절한다. 모르는 옵션(오타)도 거절한다.
- 키 계산은 `scripts/uncache-key.ts`에 있고, Worker의 `worker/keys.ts`를 그대로 쓴다. 테스트(`worker/test/uncache.test.ts`)는 그 키에 넣어 둔 번역을 Worker가 캐시에서 내주는지, 지우면 모델을 다시 부르는지 확인한다.

### 표현 내리기와 되돌리기

인기 목록은 자동으로 노출된다(소유자 결정 2026-10-19, (가) 방식). 자동 필터를 빠져나간 표현(실존 인물을 놀리는 말, 광고 문구 등)은 소유자가 위의 명령으로 직접 내린다.

- 표현은 화면에 보이는 대로 적으면 된다. 대소문자, 문장부호, 반복 글자(`ㅋㅋㅋㅋ`)는 집계 때와 같은 규칙으로 정규화해서 같은 표현 해시를 찾는다. 영어 쪽(`en-ko`)과 한국어 쪽(`ko-en`)을 둘 다 막는다. 한국어 문장 속 영어 슬랭(`이 노래 slaps`)은 한국어 쪽으로 세지기 때문이다.
- 내리기: `expression_counts`의 행을 누적 횟수까지 그대로 `blocked_expressions`로 옮기고, 아직 세지 않은 쪽은 횟수 0인 행으로 막는다. 그 뒤로는 그 표현이 어느 쪽 결과에 나와도 세지 않고(중복 확인 표시도 남기지 않는다), 인기 목록 갱신에서도 뺀다. KV의 `popular.json`에서도 바로 빼므로 정각을 기다리지 않는다(사이트에는 캐시 때문에 몇 분 걸릴 수 있다). 캐시를 고치지 못하면 그렇다고 알려 주고, 다음 정각 갱신 때 빠진다. 다시 실행하면 캐시만 다시 고친다.
- 아직 아무도 세지 않은 표현도 미리 내릴 수 있다.
- 되돌리기: 옮겨 둔 행을 `expression_counts`로 그대로 되돌린다. 월별 횟수(`expression_monthly`)는 내릴 때 지우지 않으므로, 다음 정각 갱신 때 이번 달 조건을 채우면 예전 횟수 그대로 다시 보인다.
- 내린 동안의 사용은 세지 않으므로, 되돌려도 그 사이의 횟수는 없다.
- `npm run dev`의 로컬 DB에 하려면 `--` 뒤에 `--local`을 붙인다(`npm run blocked -- --local`, `npm run block -- "표현" --local`). `--` 앞에 붙이면 npm이 자기 옵션으로 가져가서 배포된 DB에 실행된다. 그 밖의 옵션은 거절한다.
- SQL은 `scripts/expressions-sql.ts`에 있고, 테스트(`worker/test/block.test.ts`)가 같은 SQL을 테스트 DB에서 돌린다.

자동 필터가 연락처로 보는 입력은 [ARCHITECTURE.md](ARCHITECTURE.md#연락처로-보는-입력)에 있다.

## 로그

- 어디서 보나: Cloudflare 대시보드 → Workers → `zalpha-decoder-web` → Observability(Logs) 탭. 최근 7일치를 보관한다. 무료 플랜도 7일이다(Cloudflare 문서 [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)의 Limits 표와 [Observability 요금](https://developers.cloudflare.com/observability/pricing/). 2026-12-23에 확인해 "3일"에서 고쳤다). 실시간으로는 `npx wrangler tail zalpha-decoder-web`(켜 둔 동안만 보이고 저장되지 않는다), 로컬은 `npm run dev`를 띄운 터미널에 찍힌다.
- 이 탭에는 Worker가 찍는 줄 말고 Cloudflare가 Worker 실행마다 남기는 기록(invocation log)도 있다. `observability`를 켜면 기본으로 남는다. 요청의 기록에는 요청 헤더(방문자 IP가 든 `cf-connecting-ip` 포함), 접속 위치 같은 `cf` 정보, 경로, 응답 상태가 들어가고, 요청 본문과 응답 본문은 들어가지 않는다. 한 IP가 API에 요청을 몰아 보낼 때 누구인지 볼 수 있는 곳이 이 기록이다. Worker가 직접 찍는 줄에는 IP도 입력 문장도 없다. 끄는 방법과 개인정보 쪽 설명은 [개인정보와 남용 방지](ARCHITECTURE.md#개인정보와-남용-방지)에 있다.
- 형식: 이벤트마다 JSON 한 줄이다. 이벤트 이름과 항목 이름은 영어로 둔다(대시보드에서 이 이름으로 검색한다). 주요 이벤트: `decode`, `model_call`, `count`, `usage`, `cleanup`, `popular_rebuilt`.
- 2026-12-22부터 모델은 Workers AI 하나다([지금 설정](MODELS.md#지금-설정-무료-모델만-2026-12-22부터)). 모델 쪽 문제에 한국어 `msg`가 붙는 줄은 둘뿐이다. 무료 할당이 바닥난 `model_call`(`error: "quota"`, "무료 AI 할당이 바닥났어요. 09:00(한국 시간)에 다시 채워져요.")과, 오늘 호출이 상한의 80%(400이면 320회) 이상인 정각의 `usage_warning`(`kind: "free"`)이다. Workers AI가 장애이거나 속도 제한에 걸려 새 문장이 실패할 때는 `msg` 줄이 찍히지 않는다. 그때는 `model_call` 줄의 `error`(`unavailable`, `rate_limited`)와 `decode` 줄의 `failed`로 찾는다. 하루 상한이 차서 부르지 않은 요청은 `decode` 줄에 `rejected: "daily_cap"`으로 남는다. `fallback_warning`은 찍히지 않는다. `reserve_error`와 `decode_error`의 `msg`에는 보조 모델과 `limits` 이야기가 들어 있다(Claude가 주 모델일 때 쓴 문구다). 지금은 보조가 없으므로 그 부분은 해당하지 않고, 방문자는 두 경우 모두 `model_unavailable`을 받는다.
- 아래에서 Claude, `fallback_warning`, "지금 설정(`limits`)"을 말하는 항목은 2026-10-22에 Claude를 주 모델로 두고 쓴 것이다. `MODEL_PROVIDER`가 `anthropic`일 때만 맞다.
- 소유자가 봐야 하는 줄에는 한국어 설명 `msg`가 붙는다: `unhandled`, `storage_limit`, `count_error`, `store_error`, `reserve_error`, `decode_error`, `cleanup_error`, `usage_error`, `popular_error`, `usage_warning`, `fallback_warning`, Claude가 주 모델인데 키가 없어 건너뛴 `model_skipped`, 키·권한·모델 이름·실행 지역 문제로 거절됐거나(`error: "config"`) 크레딧이 떨어졌거나 Console 월 사용 한도에 닿았거나(`error: "credit"`) 무료 할당이 바닥난(`error: "quota"`) `model_call`, Claude가 장애·과부하·시간 초과로 답하지 않았거나(`error: "unavailable"`) 요청 한도에 걸린(`error: "rate_limited"`) `model_call`(`provider: "anthropic"`), Turnstile 확인이 서버 쪽 이유로 실패한 `decode` 줄(`rejected: "turnstile"`)과 `count` 줄(캐시 적중인데 세지 않음), `ALLOWED_ORIGINS`에 없는 주소에서 와서 막은 `decode` 줄(`rejected: "forbidden_origin"`)이다. 거절·잘림 같은 쓸 수 없는 답(`error: "bad_reply"`), Workers AI의 장애·속도 제한, `decode` 줄의 `refused: true`에는 `msg`가 없다. Claude 장애(`unavailable`)는 대개 Anthropic 쪽 사정이라 고칠 것이 없다. 지금 설정(`limits`)에서는 그동안 새 문장이 '잠시 후 다시'를 받는다. 대시보드에서 `msg`가 있는 줄만 거르면 살펴볼 줄이 모인다.
- `model_call`·`model_skipped`의 `msg`(2026-10-22 저녁에 고침). Claude가 주 모델일 때 기준이다.
  - `config`: "AI 요청이 거절됐어요. API 키·권한·모델 이름·실행 지역을 확인하세요." 크레딧 문제는 이제 이것이 아니라 `credit`이다.
  - `credit`: "Anthropic 크레딧이 떨어졌거나 Console의 월 사용 한도에 닿았어요. Anthropic Console(Plans & Billing, Limits)을 확인하세요. 그동안 새 문장은 보조 모델이 켜져 있고 그 상한이 남아 있으면 보조 모델(Gemma)이 답해요." Claude가 보조일 때(`fallback`이 있는 줄)는 "보조로 부른 Claude의 크레딧이 떨어졌거나 월 사용 한도에 닿았어요. …"다.
  - `unavailable`: 첫 시도(`attempt: 1`)는 "Claude가 응답하지 않아서(장애·과부하·시간 초과) 한 번 더 불러요." 두 번째(`attempt: 2`)는 "Claude가 재시도에서도 응답하지 않았어요(장애·과부하·시간 초과). 방문자는 '잠시 후 다시' 안내를 받아요(MODEL_FALLBACK_ON이 any면 보조 모델이 답해요)."
  - `rate_limited`: "Claude가 요청 한도(429)에 걸렸어요. 보조 모델이 켜져 있으면 보조 모델이 답해요."
  - Claude가 보조일 때의 `unavailable`·`rate_limited`: "보조로 부른 Claude도 응답하지 않았어요(장애·과부하·시간 초과·요청 과다)."
  - `model_skipped`(`reason: "no_key"`): "MODEL_PROVIDER가 anthropic인데 ANTHROPIC_API_KEY가 없어서 Claude를 건너뛰었어요. 지금 운영 설정(MODEL_FALLBACK_ON=limits)에서는 보조 모델도 부르지 않아 새 문장이 모두 실패해요. 키를 바로 넣으세요(npx wrangler secret put ANTHROPIC_API_KEY)."
  - 예: 2026-10-23 10:00에 Anthropic이 잠깐 529를 냈다고 하자. 한 요청에 "한 번 더 불러요" 줄이 있고 그다음 `attempt: 2` 줄이 `ok: true`면 그 방문자는 답을 받았다. "재시도에서도" 줄까지 있으면 '잠시 후 다시'를 받았다.
- `decode` 줄의 새 항목(2026-10-22 저녁): `refused: true`는 Claude가 두 번 거절해서 `422 refused`로 끝났다는 뜻이고, `failed: "bad_reply"`와 함께 찍힌다. `free: "not_limit"`은 `limits`라서 Gemma를 부르지 않았다는 뜻이다. 예: `{"event":"decode","key":"…","direction":"en-ko","cache":"miss","failed":"bad_reply","ms":9800,"free":"not_limit","refused":true}`
- `reserve_error`: 재시도 자리(`ai_daily`나 `paid_daily`)를 D1에 잡다가 오류가 나서 재시도를 건너뛰었다. 모델 장애가 아니라 D1 오류다. 그 모델의 차례는 장애처럼 끝난다(`decode`의 `failed: "unavailable"`). 지금 설정(`limits`)에서는 Gemma를 부르지 않고 `model_unavailable`이다. `MODEL_FALLBACK_ON`이 `any`일 때만 보조 모델이 답한다. `msg`도 그렇게 말한다. 첫 시도가 요금이 나간 쓸 수 없는 답이었으면 그 사람의 1회는 돌려주지 않는다(예전에는 늘 돌려줬다). 항목은 `provider`, `model`, `attempt`(2), `message`(300자까지), 보조 차례면 `fallback`. D1 하루 한도에 닿은 것은 예전처럼 `storage_limit`이다.
- `decode_error`: 모델 차례에서 예상하지 못한 오류가 났다. 코드 문제일 수 있다. 모델 장애로 처리한다. 보조 모델은 `any`일 때만 답하고, 지금 설정에서는 `model_unavailable`이다. 항목은 `provider`, `model`, `message`. `reserve_error`와 `decode_error`는 평소에는 하나도 없어야 한다.
- Turnstile 서버 쪽 이유의 `msg`는 세 가지다. 비밀 키가 없을 때(`no_secret`, `missing-input-secret`), 틀렸을 때(`invalid-input-secret`), Cloudflare 확인 서버가 제대로 답하지 않았을 때(`network`, `siteverify_timeout`, `http_5xx`, `internal-error`). 문구는 모두 "그동안 새 문장은 모두 막히고, 캐시된 문장은 나가지만 집계되지 않아요."로 끝난다. 방문자 자신의 실패(`missing`, `timeout-or-duplicate`, `invalid-input-response`, `hostname_mismatch`, `action_mismatch`, `rejected`, `http_4xx`)에는 `msg`가 없다. 문제가 이어지는 동안은 요청마다 한 줄씩 찍힌다. 예: `{"event":"count","cache":"hit","counted":0,"turnstile":"siteverify_timeout","msg":"Cloudflare Turnstile 확인 서버가 제대로 답하지 않았어요(연결 실패·서버 오류·5초 시간 초과). …"}`
- `forbidden_origin`: 예: `{"event":"decode","rejected":"forbidden_origin","origin":"example.com","msg":"ALLOWED_ORIGINS에 없는 주소에서 온 디코드 요청을 막았어요(403). …"}`. `origin`은 호스트 이름만 남긴다(포트·경로·계정 정보는 버린다). 브라우저의 불투명 출처는 `"null"`, 주소 꼴이 아니면 `"invalid"`다. 본문을 읽기 전에 막으므로 `key`와 `direction`은 없다. 다른 사이트나 스크립트가 API를 부르면 이 줄이 늘 수 있다. 우리 주소가 보이면 `ALLOWED_ORIGINS`에 빠진 것이다.
- `fallback_warning`(매시 Cron, `usage` 줄 다음): Claude가 주 모델인데 오늘(UTC 날짜) Workers AI 호출이 3번 이상이면 정각마다 찍힌다. 이때 Workers AI는 Claude 대신 부를 때만 쓰므로, 이 수는 Claude 대신 부른 Gemma 호출 수다. 지금 설정(`limits`)에서는 Claude가 한도에 닿았을 때만 Gemma를 부르므로, 이 줄은 상한이 찼거나 크레딧이 떨어졌거나 429가 이어진다는 뜻이다. 항목은 `n`(오늘 UTC 날짜 Workers AI 호출), `paid`(오늘 한국 날짜 Claude 호출), `cap`(`PAID_DAILY_LIMIT`)이고, 한국 시간 00:00~09:00에는 `paid_yesterday`(어제 한국 날짜 Claude 호출)도 붙는다. `usage` 줄이 읽은 값을 그대로 써서 D1을 더 읽지 않는다. `msg`는 세 가지다.
  - 오늘 Claude 상한이 찼으면: "Claude 하루 상한이 차서(3000/3000) 보조 모델(Gemma)이 대신 답하고 있어요. …"
  - 한국 시간 00:00~09:00에 어제 상한이 찼으면: "어제(한국 날짜) Claude 하루 상한이 찼어요(3000/3000). …" Claude가 고장 난 것이 아니라, 어젯밤 찬 상한 때문에 Gemma가 답한 호출이 `n`에 섞여 있다는 뜻이다. 예: 10-23 23:30에 Claude 상한이 차서 자정까지 Gemma가 5번 답했다. 10-24 01:00에는 `paid`가 새 날짜라 작지만 `n`(UTC 10-23)에는 그 5번이 들어 있으므로 이 문구가 나오고, 09:00까지 이어진다.
  - 그 밖: "오늘(UTC 날짜, 한국 시간 09:00부터) Claude가 답하지 못해 보조 모델(Gemma)을 N번 불렀어요. …" 그 시각의 `model_call`·`model_skipped` 줄을 본다. `error`가 `credit`이면 크레딧이 떨어졌거나 Console 월 사용 한도에 닿은 것, `rate_limited`면 요청 한도(429), `config`면 키·실행 지역 문제, `unavailable`이면 Anthropic 쪽 장애다. 지금 설정에서는 `config`·`unavailable`로는 Gemma를 부르지 않으므로, 이 문구가 나오면 대개 `credit`이나 `rate_limited`다. 예: `{"event":"fallback_warning","n":3,"paid":10,"cap":3000,"msg":"오늘(UTC 날짜, 한국 시간 09:00부터) Claude가 답하지 못해 보조 모델(Gemma)을 3번 불렀어요. …"}`
  - 한계: 요청이 아니라 호출을 센다(재시도 포함. 실패한 디코드 하나가 Gemma 2번일 수 있다). UTC 하루 합계라서 그날 Claude가 회복된 뒤에도 한국 시간 09:00까지 계속 찍힌다. 그 UTC 날짜에 `MODEL_PROVIDER`가 한동안 `workers-ai`였으면 그때 주 모델로 부른 Gemma도 세어서 잘못 울린다. 예: 2026-10-22 10:49~11:46(한국 시간)에는 Gemma가 주 모델이었다. 그래서 이 버전을 2026-10-23 09:00(한국 시간) 전에 배포하면, 그 UTC 날짜의 `ai_daily`가 3 이상인 한 09:00까지 매시 잘못된 경고가 찍힌다. `MODEL_FALLBACK`이 비어 있으면 Gemma를 부르지 않으므로 이 줄은 찍히지 않는다. 그때는 Claude 문제를 `model_call` 줄로 직접 본다. 지금 설정(`limits`)에서도 Claude 장애나 키·실행 지역 문제는 Gemma를 부르지 않아 이 줄로는 보이지 않는다. 그런 문제는 `msg`가 있는 `model_call` 줄로 본다.
  - `MODEL_PROVIDER`에 모르는 값이 들어가면 이 단계가 `usage_error`("Unknown MODEL_PROVIDER: …")로 끝난다(`usage`·`usage_warning` 줄 다음).
- `model_call`의 항목(2026-10-22 추가): `retry_after`는 Claude 429가 기다릴 초를 주었을 때만 붙는다. 거절·잘림으로 끝난 Claude 호출(`error: "bad_reply"`)도 요금이 나가므로 토큰 수(`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`)를 남긴다. `DEBUG_META=1`이면 같은 토큰이 응답의 `meta.primary.usage`(재시도가 성공했으면 `meta.usage`)에도 들어간다.
- 알림은 오지 않는다. 대시보드에서 직접 본다(알림은 [후속 작업](FOLLOW-UP.md)의 모니터링 항목).

## 검색 노출

사이트는 주소를 아는 사람이면 누구나 쓸 수 있다. 다만 검색 엔진에는 일부러 노출하지 않는다. 모든 페이지에 `noindex`를 넣어 색인을 막아 둔다. 빌드할 때 `PUBLIC_ALLOW_INDEXING`(`src/indexing.ts`)을 보고 정한다.

- 막을 때(기본): 모든 페이지에 `<meta name="robots" content="noindex, nofollow">`.
- 허용할 때(`true`): robots 메타 없음.
- `robots.txt`는 두 경우 모두 `Allow: /`와 `Disallow: /api/`다. 페이지까지 막으면 검색엔진이 `noindex` 태그를 읽지 못해서, 링크가 공유된 주소가 내용 없이 검색에 뜰 수 있기 때문이다.
- `robots.txt`는 `public/`의 고정 파일이 아니라 `src/pages/robots.txt.ts`가 빌드 때 만든다.
- 막아 둔 동안에는 Lighthouse SEO 점수가 떨어진다. 색인 차단 여부 항목(`is-crawlable`)이 감점되기 때문이고, 의도한 것이다.
- 검색 엔진에 노출하기로 하면: Workers Builds의 Build variables에 `PUBLIC_ALLOW_INDEXING` = `true`를 넣고 다시 빌드한다.

## CI/CD

`main`에 push하면 Cloudflare Workers Builds가 검사하고 배포한다. 별도의 CI(GitHub Actions)는 두지 않는다.

1. 의존성 설치 (Workers Builds가 자동으로 `npm ci`)
2. `npm run check`: Worker 타입 검사 → Worker 테스트 → 사이트 키 확인 → `astro check` + 사이트 빌드 → 화면 스크립트 검사
3. 2번이 통과할 때만 아직 적용하지 않은 D1 마이그레이션을 원격에 적용하고(`npx wrangler d1 migrations apply zalpha-decoder --remote`), 그것도 성공하면 `npx wrangler deploy`

검사나 마이그레이션 적용이 실패하면 배포 단계가 실행되지 않아서, 사이트에는 마지막으로 성공한 버전이 그대로 남는다. 실패 로그는 대시보드의 Worker → Deployments(빌드 기록)에서 본다. 테스트로 잡지 못하는 문제(비밀값 누락, 응답 품질 등)가 배포되면, 대시보드에서 이전 버전으로 되돌리거나 `npx wrangler rollback`을 실행한다. 되돌리기 전에 아래 [되돌리기와 복구](#되돌리기와-복구)를 읽는다. 무료 전용 설정보다 앞선 버전은 Claude를 부른다.

push하기 전에 로컬에서 같은 검사를 돌려 볼 수 있다: `npm run check`

사이트 키 확인(`scripts/check-build-env.mjs`): 배포용 빌드, 즉 Workers Builds(`WORKERS_CI=1`)와 `npm run deploy`(`REQUIRE_REAL_SITE_KEY=1`)에서는 `PUBLIC_TURNSTILE_SITE_KEY`가 비어 있거나 Cloudflare 테스트 키면 빌드를 멈춘다. 그대로 배포되면 페이지가 테스트 키를 쓰고, 그 토큰은 실제 비밀 키 검증에서 모두 떨어져 새 디코드가 전부 `turnstile_failed`가 되기 때문이다. 키는 Astro 빌드와 같은 순서로 찾는다(환경 변수 → `.env.production.local` → `.env.production` → `.env.local` → `.env`). 빌드 로그에 `PUBLIC_TURNSTILE_SITE_KEY: 실제 키 확인됨`이 찍히면 통과다. 그 밖의 로컬 빌드(`npm run build`, `npm run check`)는 어떤 키를 쓰는지만 알려 준다. `npm run dev`(`astro build && wrangler dev`)는 이 확인을 돌리지 않는다.

화면 스크립트 검사(`scripts/check-page-bundle.mjs`, 2026-10-22): `npm run build`의 마지막 단계라서 `npm run check`, `npm run deploy`, Workers Builds가 모두 돌린다. `dist/`의 모든 `.js`·`.mjs`에 정규식 lookbehind(`(?<=`, `(?<!`)가 있으면 빌드를 멈춘다. 이름 붙은 그룹(`(?<name>`)과 lookahead는 괜찮다.

- 이유: 화면 스크립트가 방향 감지 때문에 `worker/text.ts`를 가져오므로, 그 파일의 맨 위 정규식(연락처 패턴 등)이 방문자 브라우저에서 페이지를 열 때마다 만들어진다. iOS 16.4보다 오래된 Safari(iOS 15에 머무는 아이폰 7 이하)는 lookbehind를 읽지 못해서, 번들에 하나만 있어도 화면 스크립트 전체가 멈추고 디코드 버튼이 듣지 않는다. `normalizeInput`에는 lookbehind가 있지만 화면이 가져가지 않아서 괜찮다.
- 통과하면 빌드 로그 끝에 `화면 스크립트 lookbehind 검사: 통과 (N개 파일)`이 찍힌다(지금은 `_astro` 번들과 `theme.js`, 2개).
- 걸리면 "빌드 중단: 화면 스크립트에 정규식 lookbehind((?<= 또는 (?<!)가 있어요. …"와 함께 파일과 코드 조각을 줄마다 찍는다. `dist/`가 없거나 `dist/_astro`에 화면 스크립트가 없어도 멈춘다(검사할 파일 0개로 통과하지 않게).
- `worker/text.ts`에 새 정규식을 더할 때 lookbehind가 필요하면, 화면이 쓰지 않는 함수 안에 리터럴로 둔다. 화면 번들에 들어가면 이 검사가 잡는다.

### 되돌리기와 복구

- **코드 되돌리기**: 대시보드 → Workers → `zalpha-decoder-web` → Deployments에서 이전 버전을 고르거나 `npx wrangler rollback`. 그다음 문제 커밋을 `git revert <커밋>`으로 되돌려 push한다. 이걸 안 하면 다음 push 때 문제 코드가 다시 배포된다.
- **되돌리면 그 버전의 설정도 함께 돌아온다.** Worker 버전에는 코드와 함께 그때의 변수(`MODEL_PROVIDER`, `MODEL_FALLBACK`, `PAID_DAILY_LIMIT` 등)가 들어 있다. 무료 전용 설정(커밋 `87d47bc`)을 처음 배포한 버전보다 앞선 버전은 2026-10-19의 `e901a25`부터 모두 Claude를 주 모델이나 보조 모델로 부르고, 바로 앞 버전(`43c5fce`)은 Claude가 주 모델에 상한이 하루 3,000회다. 그 버전으로 되돌리면 `ANTHROPIC_API_KEY`가 살아 있는 동안 새 문장마다 과금되고(하루 최대 약 $1.2~3), 키를 폐기한 뒤라면 새 문장이 모두 `model_unavailable`로 실패한다. `npx wrangler rollback`은 버전을 지정하지 않으면 바로 앞 배포의 버전을 고르므로, 무료 전용 설정을 배포한 직후에는 그 유료 버전이 대상이다. 그래서 무료 전용 배포보다 앞선 버전으로는 되돌리지 않고, 문제 커밋을 `git revert`해서 push한다. 어쩔 수 없이 되돌렸다면 바로 대시보드(Worker → Settings → Variables and Secrets)에서 세 값을 `workers-ai`, 빈 값, `0`으로 바꾸고, 새 문장의 `decode` 줄에 `provider: "workers-ai"`가 찍히는지 확인한다([배포 뒤 확인](#배포-뒤-확인)).
- 마이그레이션은 코드를 되돌려도 되돌아가지 않는다. 그래서 마이그레이션은 추가만 하고, 이전 코드가 새 테이블 구조에서도 돌게 만든다(`0006`의 트리거가 이전 버전의 집계를 옮겨 적는 것도 그래서다).
- **DB 되돌리기(D1 Time Travel)**: 잘못된 SQL이나 명령으로 데이터가 망가졌을 때 DB 전체를 특정 시각으로 되돌린다. 무료 플랜은 최근 7일까지다. 되돌린 시각 뒤의 기록(집계, 내린 표현, 일일 제한)은 모두 사라진다.

  ```bash
  npx wrangler d1 time-travel info zalpha-decoder --timestamp=2026-10-19T08:00:00Z     # 그 시각의 북마크 확인
  npx wrangler d1 time-travel restore zalpha-decoder --timestamp=2026-10-19T08:00:00Z  # 그 시각으로 되돌리기
  ```

  `restore`는 되돌리기 직전 상태의 북마크도 알려 준다. 잘못 되돌렸다면 `npx wrangler d1 time-travel restore zalpha-decoder --bookmark=<그 북마크>`로 다시 돌아간다.
- KV(번역 캐시, `popular.json`)는 되돌리는 기능이 없다. 캐시는 다시 디코드하면 채워지고, `popular.json`은 매시 Cron이 다시 만든다.

### Workers Builds 연결 (처음 한 번)

대시보드 → Workers & Pages → `zalpha-decoder-web` → Settings → Build에서 GitHub 저장소를 연결하고 아래처럼 설정한다. Worker 이름은 `wrangler.jsonc`의 `name`(`zalpha-decoder-web`)과 같아야 한다.

| 항목 | 값 |
| --- | --- |
| Branch | `main` |
| Root directory | 비워 둠 (저장소 맨 위) |
| Build command | `npm run check` |
| Deploy command | `npx wrangler d1 migrations apply zalpha-decoder --remote && npx wrangler deploy` |
| Non-production branch builds | 끔 (`main`에서만 작업한다) |
| Build variables | `NODE_VERSION` = `22`, `PUBLIC_TURNSTILE_SITE_KEY` = Turnstile 사이트 키, (도메인이 정해지면) `SITE_URL`, (검색 노출을 열 때) `PUBLIC_ALLOW_INDEXING` = `true` |

- 연결하기 전에 push한 커밋은 빌드되지 않는다. 첫 빌드는 연결한 뒤의 첫 push 때 시작된다.
- 이미 연결해 둔 프로젝트는 Deploy command를 대시보드에서 직접 바꿔야 한다(저장소에는 이 설정이 없다). 바꾼 뒤 첫 빌드 로그에 `No migrations to apply!`(또는 적용한 파일 이름)가 나오면 빌드 토큰이 D1에 접근할 수 있다는 뜻이다. 그 전까지는 마이그레이션을 push 전에 `npx wrangler d1 migrations apply zalpha-decoder --remote`로 직접 적용한다. 대시보드의 D1 콘솔에서 SQL을 직접 실행하면 `d1_migrations`에 기록되지 않으므로 대신 쓰지 않는다.
- Deploy command는 `migrations/`에서 아직 적용하지 않은 파일을 원격 D1에 먼저 적용하고, 성공하면 배포한다. 적용할 것이 없으면 그대로 배포한다. 빌드 토큰(Settings → Build의 API token)에 D1 편집 권한이 없으면 이 단계에서 빌드가 실패하고, 사이트에는 이전 버전이 남는다.
- 마이그레이션은 적용된 뒤 배포가 실패해도 되돌아가지 않는다. 그동안 이전 코드가 새 테이블 구조로 돌기 때문에, 마이그레이션은 추가만 하고(테이블·열 추가) 지우는 것은 새 코드가 더는 쓰지 않게 된 다음 배포의 별도 마이그레이션으로 한다(`0002`에서 추가, `0004`에서 삭제).
- `NODE_VERSION`: 빌드 이미지 기본값은 Node 24다. 로컬(`.node-version`)과 같은 22로 맞춘다.
- `PUBLIC_TURNSTILE_SITE_KEY`·`SITE_URL`·`PUBLIC_ALLOW_INDEXING`: Build variables에 넣는다. 빌드할 때 정적 파일에 들어가는 값이라 런타임 변수가 아니다. 검색 엔진에 노출하지 않는 동안 `PUBLIC_ALLOW_INDEXING`은 넣지 않는다.
- 비밀값(`TURNSTILE_SECRET_KEY`, `IP_HASH_SECRET`, 그리고 Claude를 쓸 때만 `ANTHROPIC_API_KEY`): Worker 시크릿으로 따로 넣는다. 배포해도 지워지지 않는다. 대시보드(Worker → Settings → Variables and Secrets, 종류 Secret)에서 넣어도 `npx wrangler secret put`과 같다.
- 빌드가 `Cannot find native binding`으로 실패하면 다시 실행한다. npm이 플랫폼별 바이너리(선택 의존성) 다운로드에 실패해도 경고 없이 넘어가는 알려진 문제([npm/cli#4828](https://github.com/npm/cli/issues/4828))라서, 다시 받으면 해결된다.

## 배포

저장소 맨 위 폴더에서 실행한다. 아래 "처음 한 번"을 마친 뒤에는, `main`에 push하면 Workers Builds가 배포한다.

### 처음 한 번

1. 로그인: `npx wrangler login`
2. KV와 D1을 만들고, 출력된 ID를 `wrangler.jsonc`에 넣는다.

   ```bash
   npx wrangler kv namespace create zalpha-decoder-cache
   # → kv_namespaces[0]에 "id": "<출력된 id>" 추가

   npx wrangler d1 create zalpha-decoder --location apac
   # → d1_databases[0]에 "database_id": "<출력된 id>" 추가

   npx wrangler d1 migrations apply zalpha-decoder --remote
   ```

3. Turnstile 위젯: Cloudflare 대시보드 → Turnstile → 위젯 추가. 호스트 이름에는 `zalpha-decoder-web.<계정 서브도메인>.workers.dev`와, 정해지면 정식 도메인을 넣는다. 모드는 Managed.
   - 사이트 키 → Workers Builds의 Build variables `PUBLIC_TURNSTILE_SITE_KEY` (수동 배포라면 `.env`)
   - 비밀 키 → `npx wrangler secret put TURNSTILE_SECRET_KEY`
4. IP 해시 키(일일 제한과 표현 중복 확인에 쓴다): `openssl rand -base64 32`로 만든 값을 `npx wrangler secret put IP_HASH_SECRET`에 넣는다.
5. `wrangler.jsonc`의 `ALLOWED_ORIGINS`에 배포 주소(예: `https://zalpha-decoder-web.<계정 서브도메인>.workers.dev`)를 넣는다.
6. 위의 "Workers Builds 연결"을 한다.

### 수동 배포 (Workers Builds 없이)

```bash
npm run deploy                   # = 사이트 키 확인을 켠 npm run check && wrangler deploy
```

`.env`에 실제 `PUBLIC_TURNSTILE_SITE_KEY`가 있어야 한다. 없거나 테스트 키면 빌드가 멈춘다. D1 마이그레이션은 자동으로 적용되지 않는다. `migrations/`에 파일을 추가했다면, 배포 전에 `npx wrangler d1 migrations apply zalpha-decoder --remote`를 먼저 실행한다.

### 배포 뒤 확인

- `npx wrangler tail`을 켜 두고 사이트에서 디코드해 본다. 로그에 `decode`(`cache: miss`)와 `model_call`이 찍히는지, 같은 문장을 다시 넣으면 `cache: hit`만 찍히는지 본다.
- `count` 줄에서 처음 찾은 표현은 `counted`로, 같은 날 다시 찾은 표현은 `already_seen`으로 잡히는지 본다. `caution`이 붙거나 연락처처럼 보이는 문장은 `skipped`가 찍힌다.
- 정각이 지나면 `/api/popular`의 `generated_at`이 바뀌고, 같은 정각에 `cleanup`과 `popular_rebuilt` 로그가 찍히는지 본다.
- 같은 정각에 `usage` 줄(어제·오늘 Workers AI·Claude 호출 수)이 찍히는지 본다.
- 새 문장의 `decode` 줄에 `provider: "workers-ai"`가 찍히고 `fallback`이 없는지 본다(2026-12-22부터). `provider: "anthropic"`이 보이면 `MODEL_PROVIDER`나 `MODEL_FALLBACK`이 `wrangler.jsonc`와 다르게 들어가 있는 것이다. 대시보드(Worker → Settings → Variables and Secrets)의 값과 `wrangler.jsonc`를 견주어 본다. D1에서는 배포 뒤로 `paid_daily`의 호출 수가 늘지 않아야 한다. 배포한 날(한국 날짜)의 행은 배포 전에 Claude를 부른 만큼 이미 있을 수 있고, 그다음 날부터는 새 행이 생기지 않는다.
- Claude가 주 모델일 때의 확인(지금은 해당 없음): 새 문장의 `decode` 줄에 `provider: "anthropic"`이 찍히고 `fallback`이 없는지 본다. `model_skipped` 줄이 있으면 키가 없는 것이다(`limits` 설정에서는 새 문장이 모두 실패하므로 바로 넣는다). `decode` 줄이 `failed`와 `free: "not_limit"`으로 끝나면 그 앞의 Claude `model_call` 줄의 `error`와 `msg`를 본다. `config`(msg "AI 요청이 거절됐어요…")면 키·권한·실행 지역 문제이고, `unavailable`(msg "Claude가 재시도에서도 응답하지 않았어요…")이면 Anthropic 장애·과부하라 기다리면 된다. `provider: "workers-ai"`와 `fallback`이 보이면 Claude가 한도에 닿은 것이다. `paid_credit`이면 크레딧이나 Console 월 사용 한도(msg "Anthropic 크레딧이 떨어졌거나…"), `paid_failed`면 429(msg "Claude가 요청 한도(429)에 걸렸어요…"), `paid_cap`이면 하루 상한이다. D1만 볼 때는, Claude를 부르기 전에 `paid_daily`에 1을 먼저 더하므로 키가 틀려도 행이 생긴다는 점에 주의한다.
- Claude가 주 모델일 때만: Claude 429나 거절은 일부러 만들 수 없으니, 생겼을 때 본다.
  - 429: Claude `model_call`이 `error: "rate_limited"`(`attempt` 1만, `retry_after`가 붙을 수 있다)이고, 바로 다음에 Workers AI `model_call`(`fallback: "paid_failed"`)이 와야 한다. Claude의 `attempt` 2는 없어야 한다.
  - 거절: Claude `model_call`이 `error: "bad_reply"`·`message: "refusal"`(토큰 수가 붙는다)이고, 바로 다음에 Claude `attempt` 2가 와야 한다. Workers AI 줄은 없어야 한다. 두 번째도 거절이면 `decode` 줄에 `refused: true`가 있고 응답은 `422 refused`다.
- 돈이 들지 않는 짧은 확인(2026-10-22 묶음):
  1. `npx wrangler tail zalpha-decoder-web`를 켜고, 이미 캐시된 문장을 디코드한다. `decode` 줄은 `cache: "hit"`이고 `msg`가 없고, `count` 줄은 `turnstile: "ok"`이고 `msg`가 없어야 한다. 모델을 부르지 않으므로 배포가 살아 있는지만 공짜로 본다.
  2. 다른 출처를 흉내 낸 요청이 막히는지 본다. `{"error":{"code":"forbidden_origin",…}}`가 오고, tail에 `origin: "example.com"`과 `msg`가 있는 `decode` 줄이 찍혀야 한다. Turnstile·캐시·모델보다 먼저 막으므로 아무것도 쓰지 않는다.

     ```bash
     curl -s -X POST https://zalpha-decoder-web.hs827.workers.dev/api/decode \
       -H 'origin: https://example.com' -H 'content-type: application/json' -d '{"text":"no cap"}'
     ```

  3. 휴대폰에서 `???`를 넣는다. 문장부호 안내가 바로 나오고 버튼이 "확인 중…"으로 바뀌지 않아야 하며, tail에 `/api/decode` 줄이 없어야 한다. 캐시된 문장은 예전처럼 나와야 한다.
- 그 밖에 Workers Builds 로그 끝에 `화면 스크립트 lookbehind 검사: 통과`가 있는지, Workers Logs에서 `reserve_error`·`decode_error`를 찾으면 아무것도 없는지 본다. siteverify 시간 초과와 비밀 키 문구는 단위 테스트로만 확인한다. 확인하려고 운영 비밀 키를 망가뜨리지 않는다.
- 페이지에 `noindex` 메타가 있는지 본다(검색 엔진에 노출하지 않는 동안).
- 배포 주소에 Lighthouse 모바일을 다시 돌린다. 검색 노출을 막아 둔 동안 SEO 점수가 낮은 것은 의도한 것이다.

### 정식 도메인을 붙일 때

`wrangler.jsonc`에 `"routes": [{ "pattern": "<도메인>", "custom_domain": true }]`를 추가한다. `routes`를 넣어도 workers.dev 주소는 `wrangler.jsonc`의 `"workers_dev": true` 때문에 계속 열려 있다(이 키가 없으면 wrangler는 `routes`가 생긴 배포부터 workers.dev 주소를 끈다). 끌 거라면 `false`로 바꾸고, README 맨 위의 사이트 링크 두 곳(글자 링크와 그림 링크)과 `ALLOWED_ORIGINS`를 새 도메인으로 바꾼다. 그리고 `ALLOWED_ORIGINS`, Turnstile 호스트 이름, Build variables의 `SITE_URL`에 도메인을 넣고 다시 배포한다. `ALLOWED_ORIGINS`를 빠뜨리면 새 도메인에서는 캐시 적중까지 모든 디코드가 `403 forbidden_origin`이 되고, 방문자는 "이 주소에서는 지금 디코드할 수 없어요…"를 본다. 그때 로그의 `decode` 줄(`rejected: "forbidden_origin"`)에 새 도메인의 호스트 이름이 찍힌다.

### 지난 버전을 배포하기 전에 적어 둔 것 (기록)

아래 여섯 절은 각 버전을 배포하기 전에 확인할 것을 적어 둔 기록이다. 여섯 버전 모두 이미 배포됐다. 본문에서 "지금", "이 버전"이라고 한 것은 그 절을 쓴 때를 가리킨다.

#### Gemma는 한도일 때만, Claude 하루 3,000회 버전을 배포하기 전에 (2026-10-22 저녁)

이 버전부터 Gemma는 Claude가 한도에 닿았을 때만 답하고(`MODEL_FALLBACK_ON=limits`), Claude 상한은 하루 3,000회다. 거절은 한 번 더 묻는다. 새 마이그레이션은 없다.

- 운영 Worker에 `ANTHROPIC_API_KEY` 시크릿이 꼭 있어야 한다(`npx wrangler secret list`로 이름만 본다). 이 버전에서는 키가 없으면 Gemma도 부르지 않아 새 문장이 모두 `model_unavailable`이다. 그 전 버전은 Gemma가 대신 답했다.
- 배포 뒤에는 Claude 장애(5xx·529·시간 초과가 두 번)나 키·실행 지역 문제(401·403) 동안 새 문장이 '잠시 후 다시'를 받는다. 예: 2026-10-22 11:46~11:56의 홍콩 403이 다시 생기면 Gemma 답 대신 새 문장마다 `model_unavailable`이 나간다. 이런 문제는 `fallback_warning`에 잡히지 않으므로 Workers Logs에서 `msg`가 있는 `model_call` 줄을 본다.
- Claude가 두 번 거절한 문장은 `422 refused`로 끝나고 Gemma도 답하지 않는다.
- 하루 비용은 최대 약 $1.2\~3으로 늘어난다(400회일 때 약 $0.2\~0.4). 무료 플랜에서는 새 문장이 UTC 하루 약 976건을 넘으면 캐시 저장과 인기 목록이, 약 2,500건이면 새 번역이 한국 시간 09:00까지 멈춘다([모델 순서와 상한](MODELS.md#모델-순서와-상한-anthropic-먼저-무료-모델-보조)).
- 급하게 예전처럼(Claude가 못 하면 늘 Gemma) 돌리려면 대시보드에서 `MODEL_FALLBACK_ON`을 `any`로 바꾼다. 바로 적용되지만 다음 배포 때 `wrangler.jsonc` 값(`limits`)으로 돌아간다.

#### Claude 먼저 버전을 배포하기 전에 (2026-10-22)

이 버전이 배포되면 새 문장은 Claude가 먼저 번역하고, 그때부터 호출마다 과금된다. 새 마이그레이션은 없다(`paid_daily`는 `0003`에 있고 이미 적용했다).

- push하기 전에 운영 Worker에 `ANTHROPIC_API_KEY` 시크릿이 있는지 본다: `npx wrangler secret list`(이름만 나오고 값은 나오지 않는다). 없으면 Claude를 건너뛴다(`model_skipped` 줄). 그 버전에서는 새 문장을 모두 Workers AI가 답했고, 지금 버전에서는 새 문장이 모두 실패한다(위 절).
- 키가 만료·폐기됐으면 `model_call`에 `error: "config"`와 `msg`가 찍힌다. 그 버전에서는 Workers AI가 대신 답했고(`decode`의 `fallback: "paid_failed"`), 지금 버전에서는 `model_unavailable`이다. 크레딧이 떨어졌으면 지금은 `error: "credit"`이고 Workers AI가 대신 답한다(`fallback: "paid_credit"`). 자세한 것은 아래 `0003` 절에 있다.
- 배포 뒤에도 그 전에 캐시된 답(대부분 무료 모델이 v6로 만든 것)은 최대 30일 그대로 나간다. Claude가 답하는 것은 새 문장뿐이다.
- 문제가 생기면 대시보드에서 `MODEL_PROVIDER`를 `workers-ai`로 바꾼다. 바로 Claude 호출이 멈추고 Workers AI만 답한다. 다음 배포 때 `wrangler.jsonc` 값으로 돌아가므로, 예전 순서로 계속 두려면 `wrangler.jsonc`도 `MODEL_PROVIDER=workers-ai`, `MODEL_FALLBACK=anthropic`, `MODEL_FALLBACK_ON=any`, `PAID_DAILY_LIMIT=100`으로 고친다.
- **실행 지역(2026-10-22).** 한국에서 들어온 무료 플랜 요청은 Cloudflare 홍콩 데이터센터(`colo=HKG`)가 받는다. Worker가 홍콩에서 돌면 Anthropic이 Claude 호출을 `403 forbidden "Request not allowed"`로 거절한다(`model_call`에 `error: "config"`). 전환 직후 실제로 세 번 모두 이렇게 거절됐고, Workers AI가 대신 답했다. 같은 키는 한국에서 직접 부를 때 잘 됐다. 그래서 `wrangler.jsonc`의 `placement`(`"region": "aws:ap-northeast-1"`)로 `/api/*`를 도쿄 근처에서 돌린다. 정적 화면은 그대로 가까운 곳에서 나간다. 어디서 돌았는지는 응답 헤더 `cf-placement`(예: `remote-NRT`)로 본다. 이 컴퓨터에서 어느 데이터센터로 가는지는 `curl -s https://zalpha-decoder-web.hs827.workers.dev/cdn-cgi/trace`의 `colo=`로 본다. D1과 거리가 조금 멀어져 새 번역 1건이 수십~수백 ms 느려질 수 있다. 이 설정을 배포한 뒤(2026-10-22 11:56) 홍콩으로 들어온 새 문장에 Claude가 정상으로 답했다(12:00 확인). 지금 설정(`limits`)에서 이 403이 다시 생기면 Gemma가 대신 답하지 않고 새 문장마다 `model_unavailable`이 나간다.

#### 월별 인기 목록 버전을 배포하기 전에 (마이그레이션 0006)

이 버전은 `migrations/0006_expression_monthly.sql`의 `expression_monthly` 테이블에 월별 횟수를 쌓고, 인기 목록을 여기서 계산한다. 마이그레이션은 지금까지의 `expression_daily`를 달별로 더해서 채워 넣고, 그 뒤로 이전 버전 Worker가 `expression_daily`에 쓰는 횟수도 트리거로 옮겨 적는다. 그래서 마이그레이션을 먼저 적용하고 새 버전이 올라가기까지 몇 분이 걸리거나, 나중에 이전 버전으로 되돌려도 월별 횟수가 빠지지 않는다. Deploy command에 마이그레이션 적용을 넣었다면 push할 때 배포 전에 자동으로 적용된다. 아직 넣지 않았다면 push하기 전에 `npx wrangler d1 migrations apply zalpha-decoder --remote`를 먼저 실행한다.

순서가 바뀌면 표현 집계가 모두 실패하고(`count_error` 로그, 디코드 응답은 정상) 매시 인기 목록 갱신도 실패한다(`popular_error`). `0006`은 테이블과 트리거를 추가하기만 해서, 먼저 적용해도 지금 배포된 버전은 그대로 돈다. 배포 직후부터 다음 정각까지는 KV에 예전 형식(최근 7일) 목록이 남아 있어서, `/api/popular`가 빈 목록을 돌려주고 화면에서 인기 목록이 잠깐 숨는다.

#### 표현 내리기 버전을 배포하기 전에 (마이그레이션 0005)

이 버전은 `migrations/0005_blocked_expressions.sql`의 `blocked_expressions` 테이블이 있어야 돈다. Deploy command에 마이그레이션 적용을 넣었다면([Workers Builds 연결](#workers-builds-연결-처음-한-번)) push할 때 배포 전에 자동으로 적용된다. 아직 넣지 않았다면 push하기 전에 원격 D1에 먼저 적용한다.

```bash
npx wrangler d1 migrations apply zalpha-decoder --remote
```

순서가 바뀌면 표현 집계가 모두 실패하고(`count_error` 로그, 디코드 응답은 정상), 매시 인기 목록 갱신도 실패한다(`popular_error`). 이 버전은 월별 목록(`0006`)과 함께 나가므로, KV에 남은 목록은 예전 형식이라 화면에서 인기 목록이 마이그레이션을 적용할 때까지 숨는다. Cron의 정리와 `usage` 줄은 갱신보다 먼저 돌아서 영향이 없다. `0005`는 테이블을 추가하기만 해서, 먼저 적용해도 지금 배포된 버전에는 영향이 없다.

#### 유료 보충 버전을 배포하기 전에 (마이그레이션 0003, API 키)

이 버전은 `migrations/0003_paid_daily.sql`의 `paid_daily` 테이블이 있어야 유료 보충이 돈다. `main`에 push하면 바로 배포되므로, push하기 전에 원격 D1에 먼저 적용한다.

```bash
npx wrangler d1 migrations apply zalpha-decoder --remote
```

순서가 바뀌면 무료 모델이 답하지 못한 요청이 `paid_daily`를 찾다가 500(`internal`)으로 실패하고, Cron의 `paid_daily` 정리와 `usage` 줄도 실패한다(다른 정리와 인기 목록 갱신은 계속 돈다). 무료 모델이 답한 요청과 캐시 적중은 영향이 없다. `0003`은 테이블을 추가하기만 해서, 먼저 적용해도 지금 배포된 버전에는 영향이 없다.

`ANTHROPIC_API_KEY`는 Worker 시크릿(`npx wrangler secret put ANTHROPIC_API_KEY`, 또는 대시보드의 Secret 종류)이어야 하고, 만료일이 없는 유효한 키여야 한다. 키가 만료되거나 폐기되면 Claude 호출이 401로 실패한다(`model_call` 로그에 `error: "config"`, `msg`, `401`). 권한 없음·막힌 실행 지역(403), 없는 모델(404)도 같은 `config`다. 크레딧 부족(402, 또는 크레딧·사용 한도를 말하는 400)은 2026-10-22 저녁부터 `credit`으로 따로 본다. `config`와 `credit`은 다시 시도해도 같으므로 재시도하지 않는다. 지금 설정(Claude 먼저, `MODEL_FALLBACK_ON=limits`)에서는 `config`면 Gemma 없이 `model_unavailable`이고(`decode` 로그에 `free: "not_limit"`), `credit`이면 Workers AI가 대신 답한다(`fallback: "paid_credit"`). `any`면 `config`도 Workers AI가 대신 답한다(`fallback: "paid_failed"`). Workers AI가 먼저일 때는 무료 쪽의 응답이 그대로 나간다(`decode` 로그에 `fallback_failed: "config"`. 무료 상한이 찼으면 `daily_cap_reached`, 무료 할당이 끝났으면 `quota_exhausted`). 실패한 호출도 Claude 상한에서 1회를 쓰므로, 한국 날짜로 하루 `PAID_DAILY_LIMIT`(3,000)건 뒤에는 상한이 차서 Claude 호출이 멈추고, 그 뒤로는 Workers AI만 답한다(`fallback: "paid_cap"`). 예: 키가 폐기된 날 지금 설정이면, 그날 첫 3,000건은 `model_unavailable`이고 그 뒤로는 Gemma가 답한다. Anthropic은 거절한 요청에 요금을 매기지 않는다. 키가 아예 없으면 Claude를 건너뛰고 자리도 쓰지 않는다. Claude가 주 모델이면 `model_skipped`(`reason: "no_key"`)가 찍히고 지금 설정에서는 `model_unavailable`(`any`면 `fallback: "paid_failed"`), 보조면 `decode` 로그에 `paid: "no_key"`가 찍힌다.

#### 표현 집계 버전을 배포하기 전에 (마이그레이션 0002)

이 버전은 `migrations/0002_expressions.sql`의 테이블(`expression_counts`, `expression_daily`, `expression_seen`, `ai_daily`)이 있어야 돈다. `main`에 push하면 바로 배포되므로, push하기 전에 원격 D1에 먼저 적용한다.

```bash
npx wrangler d1 migrations apply zalpha-decoder --remote
```

순서가 바뀌면 새 코드가 없는 테이블을 찾다가, 캐시 미스가 전체 상한 확인에서 모두 500(`internal`)으로 실패하고 표현 집계와 Cron의 인기 목록 갱신도 실패한다. `0002`는 테이블을 추가하기만 해서, 먼저 적용해도 지금 배포된 버전에는 영향이 없다.
