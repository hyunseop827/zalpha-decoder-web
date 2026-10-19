# Zalpha Decoder (웹)

영어 밈·슬랭·일상 문장을 한국어로, 한국어 유행어를 영어로 옮긴다. 결과는 항상 격식·캐주얼·밈 세 가지 표현이 한 번에 나오고, 문장에 들어 있는 표현의 뜻과 유래를 함께 보여준다. iOS 앱 [zalpha-decoder](https://github.com/hyunseop827/zalpha-decoder)의 웹 버전이다.

- 언어: 영어 ↔ 한국어. 방향은 입력을 보고 자동으로 정하고, 토글로 바꿀 수 있다.
- 로그인·히스토리·단어장은 없다. 서버에는 결과 캐시와 입력 횟수만 남는다.
- 런타임 비용 0원을 목표로 Cloudflare 무료 플랜 안에서 돈다.

## 구조

```
src/              사이트 화면 (Astro): 페이지, 디자인, 버튼 동작 → 빌드하면 dist/
public/           아이콘, 보안 헤더(_headers) 같은 정적 파일
worker/           서버 (Cloudflare Worker): /api/*, 매시 Cron
  prompts/        AI 지시문 (decode.md)
  providers/      모델 연결 (Workers AI, Anthropic)
  test/           자동 테스트
migrations/       D1 표를 만드는 SQL
scripts/          샘플 실행 스크립트
wrangler.jsonc    Cloudflare 설정 (Worker, KV, D1, Cron, 정적 파일)
astro.config.mjs  사이트 빌드 설정
package.json      설치 목록과 명령 (dev, check, deploy …)
```

한 저장소, 한 `package.json`이다. 사이트(`src/`)와 서버(`worker/`)가 같은 설치를 쓰고, 방향 감지 코드(`worker/text.ts`)는 사이트에서도 그대로 가져다 쓴다.

사이트와 API는 하나의 Worker(`zalpha-decoder-api`)가 같은 출처로 내보낸다. `/api/*`만 Worker 코드를 실행하고, 나머지 경로는 Workers Static Assets가 `dist/`에서 바로 응답한다. 정적 요청은 무료이고 Worker 호출로 세지 않는다.

```
POST /api/decode
  입력 정규화 → KV 캐시 조회
    ├ 적중: 바로 응답. 카운트는 응답 뒤에, Turnstile 토큰이 유효할 때만 올린다.
    └ 미스: Turnstile 검증 → D1 일일 제한(IP 해시당 30회) → 모델 호출(실패 시 1회 재시도)
            → KV 저장(30일) + D1 카운트 → 응답
GET  /api/popular   KV의 popular.json
Cron (매시 정각)     최근 7일 상위 10개 → popular.json, 지난 날짜의 IP 해시 행 삭제
```

| 저장소 | 키 / 테이블 | 내용 |
| --- | --- | --- |
| KV `CACHE` | `r:<프롬프트 버전>:<방향>:<해시>` | 결과 JSON, TTL 30일 |
| KV `CACHE` | `popular.json` | 인기 목록 (Cron이 매시 갱신) |
| D1 `DB` | `term_counts` | `count:<키>` — 입력별 누적 횟수, 처음 들어온 입력 문장, 인기 목록 노출 여부 |
| D1 `DB` | `daily_counts` | `daily:<YYYY-MM-DD>:<키>` — UTC 날짜별 횟수 (90일 보관) |
| D1 `DB` | `rate_limits` | 날짜별 IP 해시와 모델 호출 횟수 |

카운트와 IP 제한을 KV가 아니라 D1에 두는 이유: KV 무료 플랜은 쓰기가 하루 1,000회라서, 요청마다 쓰면 하루 수백 건에서 막힌다. D1 무료 플랜은 하루 10만 행까지 쓸 수 있고 증가 연산이 원자적이다.

키의 `<해시>`는 정규화한 입력의 SHA-256 앞 128비트다. 정규화는 소문자화, 전각 영문 변환, 아포스트로피 제거(`it's` → `its`), 나머지 문장부호를 공백으로, 3번 이상 반복된 글자를 2번으로(`ㅋㅋㅋㅋ` → `ㅋㅋ`), 공백 정리 순서로 한다. 이모지는 뜻이 달라지므로 남긴다.

## API

### `POST /api/decode`

```json
{ "text": "it's giving main character energy", "direction": "auto", "turnstileToken": "..." }
```

- `text`: 1~200자.
- `direction`: `"auto"`(기본), `"en-ko"`, `"ko-en"`.
- `turnstileToken`: 캐시 미스일 때 필수. 캐시 적중일 때는 없어도 결과를 주지만 카운트하지 않는다.

```json
{
  "direction": "en-ko",
  "renderings": {
    "formal": { "text": "...", "why": "..." },
    "casual": { "text": "...", "why": "..." },
    "meme":   { "text": "...", "why": "...", "exact_match": true }
  },
  "terms": [{ "term": "it's giving", "meaning": "...", "origin": "..." }],
  "caution": "",
  "cached": false
}
```

- 응답 헤더 `x-cache: HIT | MISS`.
- `why`·`meaning`·`origin`·`caution`은 읽는 사람의 언어(en-ko면 한국어, ko-en이면 영어)로 쓴다.
- `meme.exact_match`가 `false`면 화면에 "딱 맞는 밈은 없어서 가장 가까운 유행 표현"이라고 표시한다.

오류 응답은 `{ "error": { "code", "message" } }` 형식이다.

| 상태 | code | 뜻 |
| --- | --- | --- |
| 400 | `invalid_json`, `invalid_input` | 본문이나 입력값이 잘못됨 |
| 403 | `turnstile_failed` | 캐시 미스인데 Turnstile 검증 실패 |
| 403 | `forbidden_origin` | `ALLOWED_ORIGINS`에 없는 출처 |
| 413 | `payload_too_large` | 본문 8KB 초과 |
| 429 | `daily_limit` | 오늘 새 디코드 횟수 초과. `retry-after`는 UTC 자정까지 남은 초 |
| 502 | `decode_failed` | 모델 응답이 두 번 모두 검증 실패 |
| 503 | `quota_exhausted` | Workers AI 무료 처리량 소진 (재시도하지 않음) |
| 503 | `model_busy` | 모델 쪽 속도 제한 |

### `GET /api/popular`

```json
{ "generated_at": "2026-10-18T06:00:00.000Z", "window_days": 7, "items": [{ "text": "no cap", "direction": "en-ko", "count": 12 }] }
```

## 개인정보와 남용 방지

- IP는 원문을 저장하지 않는다. `HMAC(IP_HASH_SECRET, 날짜 + IP)`로 만든 해시만 일일 제한에 쓴다. 해시가 날마다 바뀌어서 다른 날짜끼리 이어 볼 수 없고, 그날이 끝난 뒤 첫 Cron(최대 1시간 뒤)에 행을 지운다. 그래서 길어야 약 25시간 남는다.
- 로그에는 입력 문장을 남기지 않는다. 입력은 키 해시로만 식별한다.
- 일일 제한(기본 30회)은 모델을 부르는 캐시 미스에만 걸린다. 캐시 적중은 제한 없이 볼 수 있다.
- 인기 목록에서 빠지는 입력: 모델이 `caution`을 단 입력, 이메일·URL·전화번호처럼 보이는 입력, 최근 7일 합계가 `POPULAR_MIN_COUNT`(기본 3)보다 적은 입력. 카운트는 Turnstile을 통과한 요청만 올라가서, 스크립트로 목록을 밀어 올리기 어렵다.
- 정적 페이지는 엄격한 CSP를 쓴다(`public/_headers`). 인라인 스크립트와 스타일이 없어서 `'unsafe-inline'`이 필요 없다. 외부 출처는 Turnstile(`challenges.cloudflare.com`) 하나뿐이고, 입력창에 처음 포커스할 때 불러온다.

## 모델

- 기본값: Workers AI `@cf/google/gemma-4-26b-a4b-it`. 이 작업에는 추론(thinking)이 필요 없어서 끈다. 켜 두면 출력 1,400토큰을 전부 추론에 쓰고 빈 응답을 낸다(호출당 54.6 neurons 낭비).
- 프롬프트: [`worker/prompts/decode.md`](worker/prompts/decode.md). iOS 앱 프롬프트의 스타일·노트·안전 규칙을 바탕으로, 세 스타일을 한 번에 JSON으로 내도록 고쳤다. 프롬프트나 출력 형식을 바꾸면 [`worker/decode.ts`](worker/decode.ts)의 `PROMPT_VERSION`을 올린다. 그러면 예전 캐시는 무시된다.
- 검증: zod 스키마에 더해, 세 표현과 `why`가 대상 언어로 쓰였는지 검사한다. 실패하면 문제점을 붙여 한 번 더 부른다. `terms`는 실패로 치지 않고 걸러낸다(중복, 원문에 없는 표현, 다른 언어로 쓴 설명).
- Anthropic으로 바꾸기: `wrangler.jsonc`의 `MODEL_PROVIDER`를 `"anthropic"`으로 바꾸고 `npx wrangler secret put ANTHROPIC_API_KEY`. 모델은 `ANTHROPIC_MODEL`(기본 `claude-haiku-5-5`, 입력 $0.10 / 출력 $0.50 per MTok)이고, 시스템 프롬프트는 프롬프트 캐시를 쓴다. 호출당 비용은 약 $0.00015~0.0004로 **추정**한다(입력 약 2,000·출력 약 250토큰 기준. 낮은 쪽은 시스템 프롬프트가 캐시에서 읽힐 때다. 아직 실측하지 않음). 유료 API이므로 켜기 전에 비용을 확인한다.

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

이 숫자는 캐시 미스(새 입력) 기준이다. 캐시 적중은 neurons를 쓰지 않으므로, 같은 표현을 여러 사람이 찾을수록 하루에 처리하는 요청 수는 늘어난다. 무료 할당은 UTC 00:00(한국 시간 오전 9시)에 초기화된다. 무료 플랜에서 할당을 다 쓰면 추가 과금 없이 `quota_exhausted`가 나간다. 유료 플랜(Workers Paid)에서는 넘는 만큼 과금되므로 주의한다.

다른 무료 한도와 비교:

| 한도 (무료 플랜) | 이 서비스의 사용량 | 여유 |
| --- | --- | --- |
| Workers AI 10,000 neurons/일 | 미스 1건당 약 22.6 | **병목**, 약 440 미스/일 |
| KV 쓰기 1,000/일 | 미스 1건당 1 + Cron 24/일 | 약 970 미스/일 |
| D1 쓰기 100,000행/일 | 요청 1건당 약 3행 | 약 3만 요청/일 |
| Workers 요청 100,000/일 | `/api/*`만 셈 | 약 10만 요청/일 |

## 샘플 결과 (20개)

`npm run samples`(`scripts/samples.json`)로 만든 표다. 모델은 `gemma-4-26b-a4b-it`, 프롬프트는 v3다. 밈 칸의 ≈는 `exact_match: false`(딱 맞는 밈이 없어 가장 가까운 유행 표현을 썼다는 뜻)를 나타낸다. 방향은 20개 모두 자동 감지가 맞혔다.

<!-- samples:start -->
| # | 입력 | 방향 | 격식 | 캐주얼 | 밈 | 표현 설명 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | it's giving main character energy | en-ko | 주인공과 같은 압도적인 분위기를 자아내고 있습니다. | 완전 주인공 느낌 나는데? | 주인공 바이브 미쳤음 | **it's giving**: 특정한 분위기나 느낌이 강하게 풍긴다는 뜻이다. 뒤에 명사를 붙여서 '~한 느낌이다'라고 자주 사용한다.<br>**main character energy**: 자신감이 넘치고 주변의 시선을 사로잡는, 마치 영화나 드라마 속 주인공 같은 분위기를 뜻한다. |
| 2 | no cap this is the best ramen ever | en-ko | 거짓 없이, 이것은 지금까지 경험한 라면 중 가장 훌륭합니다. | 진짜로 이거 역대급 라면이야. | 노캡 이거 진짜 라면 폼 미쳤다 🍜 | **no cap**: 거짓말이 아니라는 뜻이다. 자신의 말이 진실임을 강조할 때 사용한다. |
| 3 | bro is lowkey cooked for the exam | en-ko | 해당 학생은 시험 결과가 매우 좋지 않을 것으로 예상됩니다. | 걔 이번 시험 진짜 망한 것 같아. | 얘 시험 개망함 💀 | **lowkey**: 대놓고는 아니지만 은근히, 혹은 약간 그런 느낌이 있다는 뜻이다.<br>**cooked**: 상황이 끝장났다, 망했다, 혹은 더 이상 손쓸 수 없는 상태라는 뜻이다. |
| 4 | she ate and left no crumbs | en-ko | 그녀는 완벽한 성과를 거두었으며, 어떠한 결점도 남기지 않았습니다. | 걔 진짜 완벽하게 잘했어. | 걔가 무대를 찢었음 💅 ≈ | **ate and left no crumbs**: 어떤 일을 완벽하게 해내거나, 스타일이 매우 멋져서 흠잡을 데가 없다는 뜻이다. |
| 5 | that's so delulu | en-ko | 그것은 매우 망상에 가깝습니다. | 그건 진짜 망상이야. | 완전 망상병임 🤡 | **delulu**: 'delusional'의 줄임말로, 현실과 동떨어진 망상을 하거나 근거 없는 믿음에 빠져 있는 상태를 뜻한다. |
| 6 | the rizz is unmatched | en-ko | 그의 매력은 그 누구도 따라올 수 없을 만큼 독보적입니다. | 걔 매력이 진짜 장난 아니야. | 플러팅 실력 미쳤음 ≈ | **rizz**: 이성을 유혹하거나 매력을 발산하는 능력, 즉 '플러팅 실력'을 뜻하는 말이다. |
| 7 | this ain't it chief | en-ko | 이것은 적절한 방안이 아닌 것으로 판단됩니다. | 이건 좀 아닌 것 같아. | 이건 좀 아니지 않냐? ≈ | **this ain't it**: 상황이나 행동이 기대에 못 미치거나, 잘못되었거나, 전혀 멋지지 않을 때 쓰는 표현이다.<br>**chief**: 상대방을 부르는 호칭이지만, 여기서는 약간의 비꼼이나 권위적인 태도를 풍자하는 용도로 쓰인다. |
| 8 | go touch grass | en-ko | 현실 세계의 자연과 교감하며 휴식을 취하시길 권고합니다. | 제발 밖에 나가서 바람 좀 쐬어. | 나가서 풀 좀 만지고 와라 | **go touch grass**: 인터넷이나 게임에 너무 몰두해 있는 사람에게 현실 세계로 돌아가 자연을 접하거나 실제 생활을 하라고 비꼬는 표현이다. |
| 9 | that movie was mid ngl | en-ko | 솔직히 말씀드리면, 해당 영화는 평이한 수준이었습니다. | 솔직히 그 영화 그냥 그랬어. | 솔직히 그 영화 좀 별로였음 😐 ≈ | **mid**: 평범하거나 기대에 못 미쳐서 별로라는 뜻이다. 보통 무언가를 깎아내릴 때 쓴다.<br>**ngl**: 'not gonna lie'의 줄임말로, 솔직히 말해서라는 뜻이다. 자신의 의견을 강조할 때 쓴다. |
| 10 | can you give me a heads up before you come over? | en-ko | 방문하시기 전에 미리 알려주실 수 있습니까? | 오기 전에 미리 말 좀 해줄래? | 오기 전에 미리 예고 좀 해줘 🚨 ≈ | **heads up**: 어떤 일이 일어나기 전에 미리 알려주는 정보나 경고를 뜻한다. |
| 11 | 킹받네 진짜 | ko-en | It is truly most vexing. | That's so annoying. | I'm actually triggered 💀 ≈ | **킹받네**: A slang term used when something is incredibly annoying or irritating. The 'King' prefix is added to emphasize the intensity. |
| 12 | 오늘 폼 미쳤다 | ko-en | Your performance today is truly exceptional. | You're doing amazing today. | Your aura is insane today ⚡ ≈ | **폼 미쳤다**: Used to describe someone who is performing at an incredibly high level or looking exceptionally good. |
| 13 | 시험 개망했다 ㄹㅇ | ko-en | The examination results are profoundly regrettable. | I totally failed my exam, seriously. | exam is cooked fr fr | **개망했다**: A slang expression used when something goes extremely wrong or fails miserably.<br>**ㄹㅇ**: An abbreviation of '리얼' (real), used to emphasize that something is true or serious. |
| 14 | 알잘딱깔센하게 해줘 | ko-en | Please execute the task with utmost efficiency and precision. | Just do it well and handle the details. | just use your brain and cook 👨‍🍳 ≈ | **알잘딱깔센**: An abbreviation for '알아서 잘 딱 깔끔하고 센스 있게', meaning to do something smartly, efficiently, and with good sense without being told exactly how. |
| 15 | 점메추 좀 | ko-en | I would appreciate your recommendations for lunch. | Any lunch recommendations? | lunch recs pls | **점메추**: A slang abbreviation for '점심 메뉴 추천' (lunch menu recommendation). It is used when someone wants others to suggest what to eat for lunch. |
| 16 | 중꺾마 | ko-en | One must maintain an unwavering spirit regardless of the circumstances. | Don't give up, no matter what. | Never back down 😤 | **중꺾마**: An abbreviation for '중요한 것은 꺾이지 않는 마음', which means 'the important thing is an unbreakable heart/spirit.' It emphasizes perseverance over results. |
| 17 | 어쩔티비 저쩔티비 | ko-en | I am indifferent to your statements and shall not engage in further discussion. | Whatever, I don't care. | So what? Cry about it. ≈ | **어쩔티비**: A dismissive slang phrase used to shut down a conversation or annoy someone by acting like you don't care what they say. It literally translates to 'So what, go watch TV.'<br>**저쩔티비**: The rhyming counterpart to '어쩔티비', used to counter someone else's attempt to use the same slang or to keep the annoying rhythm going. |
| 18 | 퇴근하고 치맥 ㄱ? | ko-en | Would you care to join me for fried chicken and beer after work? | Wanna grab chicken and beer after work? | chimaek after work? bet ≈ | **치맥**: A combination of fried chicken and beer, which is a very popular food pairing in Korea.<br>**ㄱ?**: A shorthand way of asking 'Shall we go?' or 'Do you want to do this?' using the Korean consonant for 'go'. |
| 19 | 이거 완전 내 취향 저격이다 | ko-en | This aligns perfectly with my personal preferences. | This is exactly my type. | This is so me 🎯 | **취향 저격**: When something perfectly hits your specific taste or preference, much like a sniper hitting a target. |
| 20 | 내일 회의 몇 시였지? | ko-en | At what time is the meeting scheduled for tomorrow? | What time is the meeting tomorrow? | meeting time tomorrow? 👀 ≈ |  |
<!-- samples:end -->

눈에 띄는 약점은 모델의 지식 한계에서 온다. 예를 들어 "망상병임"(5번)은 실제로 쓰는 밈이 아닌데 `exact_match: true`로 나왔다. `origin`은 확실하지 않을 때 비워 두라고 했기 때문에 빈 경우가 많다.

## 로컬 개발

필요한 것: Node.js 22 이상, Cloudflare 계정. Workers AI는 `wrangler dev`에서도 원격으로 호출되므로 로그인이 필요하고 무료 할당을 쓴다.

```bash
npm ci
cp .dev.vars.example .dev.vars   # Turnstile 테스트 키, 로컬 제한 완화, DEBUG_META=1
npx wrangler login
npm run db:migrate:local
npm run dev                      # 사이트를 빌드하고 http://localhost:8787 에서 사이트 + API 실행
```

- 화면을 고치면서 바로 보려면, `npm run dev`를 띄운 채로 다른 터미널에서 `npm run dev:web`을 실행한다(http://localhost:4321, `/api`는 8787로 프록시). 이 개발 서버에는 `_headers`(CSP)가 적용되지 않는다. CSP까지 확인하려면 8787에서 본다.
- 로컬에서는 Cloudflare가 공개한 Turnstile 테스트 키를 쓴다. 사이트 키는 `1x00000000000000000000AA`, 비밀 키는 `.dev.vars.example`에 있고, 둘 다 항상 통과한다.
- Cron을 직접 실행: `curl http://localhost:8787/cdn-cgi/handler/scheduled`
- 배포 때와 같은 검사(타입 검사 → 테스트 → 사이트 빌드): `npm run check`. 하나씩 돌리려면 `npm run typecheck`, `npm test`, `npm run build`.
- 샘플 실행: `npm run samples`. 옵션은 `--per-lang 5`, `--lang en`, `--limit 3`, `--base <URL>`이고, 원본 응답은 `samples/latest.json`에 저장된다(커밋하지 않음).
- Lighthouse(모바일): `npm run dev`를 띄우고 `npx lighthouse http://localhost:8787/ --form-factor=mobile --only-categories=performance,accessibility,seo,best-practices`

### 환경 변수

`wrangler.jsonc`의 `vars`(로컬에서는 `.dev.vars`가 덮어씀)와 시크릿:

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `MODEL_PROVIDER` | `workers-ai` | `workers-ai` 또는 `anthropic` |
| `WORKERS_AI_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Workers AI 모델 |
| `WORKERS_AI_JSON_MODE` | `off` | `off`, `json_object`, `json_schema` |
| `ANTHROPIC_MODEL` | `claude-haiku-5-5` | Anthropic 모델 |
| `DAILY_LIMIT` | `30` | IP 해시당 하루 새 디코드 수 |
| `POPULAR_MIN_COUNT` | `3` | 인기 목록에 오르는 최소 7일 합계 |
| `ALLOWED_ORIGINS` | `https://zalpha-decoder-api.hs827.workers.dev` | 쉼표로 구분. 값이 있으면 다른 출처의 POST를 막는다. 로컬은 `.dev.vars`에서 빈 값으로 덮어써 끈다 |
| `DEBUG_META` | `0` | `1`이면 응답에 provider·model·토큰·neurons를 넣는다 |
| `TURNSTILE_SECRET_KEY` | 시크릿 | Turnstile 비밀 키 |
| `IP_HASH_SECRET` | 시크릿 | IP 해시용 HMAC 키 |
| `ANTHROPIC_API_KEY` | 시크릿 | `anthropic`을 쓸 때만 |

`.env`, 또는 Workers Builds의 Build variables(`.env.example` 참고. 둘 다 공개 값이고 빌드에 들어감):

| 이름 | 설명 |
| --- | --- |
| `PUBLIC_TURNSTILE_SITE_KEY` | Turnstile 사이트 키. 비우면 테스트 키를 쓴다 |
| `SITE_URL` | 정식 도메인(예: `https://zalphadecoder.com`). 있으면 canonical, og:url, og:image가 들어간다 |

## CI/CD

`main`에 push하면 Cloudflare Workers Builds가 검사하고 배포한다. 별도의 CI(GitHub Actions)는 두지 않는다.

1. 의존성 설치 (Workers Builds가 자동으로 `npm ci`)
2. `npm run check`: Worker 타입 검사 → Worker 테스트 → `astro check` + 사이트 빌드
3. 2번이 통과할 때만 `npx wrangler deploy`

검사가 실패하면 배포 단계가 실행되지 않아서, 사이트에는 마지막으로 성공한 버전이 그대로 남는다. 실패 로그는 대시보드의 Worker → Deployments(빌드 기록)에서 본다. 테스트로 잡지 못하는 문제(비밀값 누락, 응답 품질 등)가 배포되면, 대시보드에서 이전 버전으로 되돌리거나 `npx wrangler rollback`을 실행한다.

push하기 전에 로컬에서 같은 검사를 돌려 볼 수 있다: `npm run check`

### Workers Builds 연결 (처음 한 번)

대시보드 → Workers & Pages → `zalpha-decoder-api` → Settings → Build에서 GitHub 저장소를 연결하고 아래처럼 설정한다. Worker 이름은 `wrangler.jsonc`의 `name`(`zalpha-decoder-api`)과 같아야 한다.

| 항목 | 값 |
| --- | --- |
| Branch | `main` |
| Root directory | 비워 둠 (저장소 맨 위) |
| Build command | `npm run check` |
| Deploy command | `npx wrangler deploy` |
| Non-production branch builds | 끔 (`main`에서만 작업한다) |
| Build variables | `NODE_VERSION` = `22`, `PUBLIC_TURNSTILE_SITE_KEY` = Turnstile 사이트 키, (도메인이 정해지면) `SITE_URL` |

- 연결하기 전에 push한 커밋은 빌드되지 않는다. 첫 빌드는 연결한 뒤의 첫 push 때 시작된다.
- `NODE_VERSION`: 빌드 이미지 기본값은 Node 24다. 로컬(`.node-version`)과 같은 22로 맞춘다.
- `PUBLIC_TURNSTILE_SITE_KEY`·`SITE_URL`: Build variables에 넣는다. 빌드할 때 정적 파일에 들어가는 값이라 런타임 변수가 아니다.
- 비밀값(`TURNSTILE_SECRET_KEY`, `IP_HASH_SECRET`, `ANTHROPIC_API_KEY`): Worker 시크릿으로 따로 넣는다. 배포해도 지워지지 않는다.
- 빌드가 `Cannot find native binding`으로 실패하면 다시 실행한다. npm이 플랫폼별 바이너리(선택 의존성) 다운로드에 실패해도 경고 없이 넘어가는 알려진 문제(npm/cli#4828)라서, 다시 받으면 해결된다.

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

3. Turnstile 위젯: Cloudflare 대시보드 → Turnstile → 위젯 추가. 호스트 이름에는 `zalpha-decoder-api.<계정 서브도메인>.workers.dev`와, 정해지면 정식 도메인을 넣는다. 모드는 Managed.
   - 사이트 키 → Workers Builds의 Build variables `PUBLIC_TURNSTILE_SITE_KEY` (수동 배포라면 `.env`)
   - 비밀 키 → `npx wrangler secret put TURNSTILE_SECRET_KEY`
4. IP 해시 키: `openssl rand -base64 32`로 만든 값을 `npx wrangler secret put IP_HASH_SECRET`에 넣는다.
5. `wrangler.jsonc`의 `ALLOWED_ORIGINS`에 배포 주소(예: `https://zalpha-decoder-api.<계정 서브도메인>.workers.dev`)를 넣는다.
6. 위의 "Workers Builds 연결"을 한다.

### 수동 배포 (Workers Builds 없이)

```bash
npm run deploy                   # = npm run check && wrangler deploy
```

D1 마이그레이션은 자동으로 적용되지 않는다. `migrations/`에 파일을 추가했다면, 배포 전에 `npx wrangler d1 migrations apply zalpha-decoder --remote`를 먼저 실행한다.

### 배포 뒤 확인

- `npx wrangler tail`을 켜 두고 사이트에서 디코드해 본다. 로그에 `decode`(`cache: miss`)와 `model_call`이 찍히는지, 같은 문장을 다시 넣으면 `cache: hit`만 찍히는지 본다.
- 정각이 지나면 `/api/popular`의 `generated_at`이 바뀌는지 본다.
- 배포 주소에 Lighthouse 모바일을 다시 돌린다.

### 정식 도메인을 붙일 때

`wrangler.jsonc`에 `"routes": [{ "pattern": "<도메인>", "custom_domain": true }]`를 추가한다. 그리고 `ALLOWED_ORIGINS`, Turnstile 호스트 이름, Build variables의 `SITE_URL`에 도메인을 넣고 다시 배포한다.

## 1단계 완료 기준

| 기준 | 상태 |
| --- | --- |
| en→ko, ko→en 모두 동작, 샘플 20개 표 | 완료 (위 표, 20/20 성공) |
| 캐시 적중 시 모델 호출 0회를 로그로 확인 | 완료 (로컬: 10개 재전송 모두 `HIT`, `model_call` 로그 34 → 34. 배포 사이트: `wrangler tail`에서 캐시 적중 요청에 `model_call` 없이 `decode cache:hit`와 `count counted:true`만 기록. 테스트로도 검사) |
| Workers AI 무료 쿼터로 하루 처리 가능 횟수 실측 | 완료 (약 440건/일) |
| 인기 목록이 실제 카운트로 갱신 | 완료. 배포 사이트에서 문장별로 횟수를 정해 디코드한 뒤, 11시 Cron이 만든 목록이 예상과 순서·횟수까지 일치. 전화번호·욕설 문장 제외, 3회 미만 제외도 확인 (2026-10-19) |
| Lighthouse 모바일 성능·접근성·SEO 90 이상 | 완료. 배포된 사이트에서 100 / 100 / 100(권장사항 100), 두 번 측정 (로컬은 99) |

## 알려진 한계

- 번역 품질은 무료 모델의 한계를 그대로 따른다. 특히 한국어 밈 어휘가 약하고, `exact_match`가 후하게 나올 때가 있다.
- 느린 회선의 첫 방문에서는 시스템 글꼴로 보인다. Pretendard를 `font-display: optional`로 불러서, 늦게 도착하면 그 방문에는 쓰지 않는다. `swap`으로 두면 한글 서브셋(약 300KB)이 LCP를 늦춰 모바일 성능 점수가 85까지 떨어졌다.
- 인기 목록은 노출 전에 사람이 검수하지 않는다. 자동 필터(`caution`, 연락처, 최소 횟수)만 있고, 문제 입력은 D1에서 `UPDATE term_counts SET listable = 0 WHERE key = ...`로 내린다.

## 2단계 메모 (지금 안 함)

- 인기 상위 표현 → 검수 → `/term/<slug>/` 정적 페이지 생성 스크립트(캐시된 변환 결과 재사용)
- 일/주/월 인기 탭(`daily_counts`를 90일 보관 중), 결과 공유 카드
- 일본어·스페인어·러시아어 켜기
