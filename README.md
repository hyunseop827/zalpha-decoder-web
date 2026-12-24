# Zalpha Decoder (웹)

**사이트 바로 가기: [zalpha-decoder-web.hs827.workers.dev](https://zalpha-decoder-web.hs827.workers.dev)**

[![Zalpha Decoder 홈페이지 화면](docs/images/home.png)](https://zalpha-decoder-web.hs827.workers.dev)

위 그림을 눌러도 사이트가 열린다.

영어 밈·슬랭·일상 문장을 한국어로, 한국어 유행어를 영어로 옮기는 웹 사이트다. 밈이나 유행어의 뜻이 궁금한 사람, 그 말을 다른 언어로 옮기고 싶은 사람을 위해 만들었다.

iOS 앱 [zalpha-decoder](https://github.com/hyunseop827/zalpha-decoder)의 웹 버전이다.

## 하는 일

- 영어 ↔ 한국어. 방향은 입력을 보고 자동으로 정하고, 토글로 바꿀 수 있다.
- 문장 하나(200자까지)를 넣으면 격식·캐주얼·밈 세 가지 표현이 한 번에 나오고, 문장에 든 표현의 뜻과 유래를 함께 보여 준다.
- 이번 달에 많이 찾은 표현을 영어·한국어 "인기 단어" 목록으로 보여 준다.
- 로그인·히스토리·단어장은 없다. 이 사이트의 서버는 입력 문장 원문과 IP 원문을 저장하지 않는다. 방문자의 요청에서 서버가 남기는 것은 번역 결과 캐시(30일), 표현별 횟수와 하루 호출 수 같은 집계, 하루가 지나면 지우는 IP 해시(HMAC)다. Cloudflare가 Worker 요청마다 남기는 기록(IP 포함, 최대 7일 보관)은 이와 따로 있다([개인정보와 남용 방지](docs/ARCHITECTURE.md#개인정보와-남용-방지)).
- 새 문장은 Cloudflare Workers AI의 `@cf/google/gemma-4-26b-a4b-it`가 Workers Free 플랜의 무료 일일 할당 안에서 번역한다. 그날 몫을 다 쓰면 새 번역은 멈추고 이미 번역된 문장만 보여 주며, 한국 시간 오전 9시에 다시 열린다.
- 주소를 아는 사람은 누구나 쓸 수 있다. 검색 엔진에는 일부러 노출하지 않는다(`noindex`).

## 기술 스택

- 화면: Astro 7 정적 사이트, TypeScript
- 서버: Cloudflare Workers (`/api/*`와 매시 Cron), 정적 파일은 Workers Static Assets
- 모델: Cloudflare Workers AI (`@cf/google/gemma-4-26b-a4b-it`)
- 저장: KV(번역 캐시, 인기 목록), D1(표현 횟수, 하루 제한과 상한)
- 남용 방지: Turnstile, 1인 하루 제한, 전체 하루 상한
- 테스트: Vitest, `@cloudflare/vitest-plugin`
- 배포: Workers Builds (`main`에 push하면 배포)

## 로컬에서 돌리기

Node.js 22.22 이상과 Cloudflare 계정이 필요하다. 유료 API 키는 필요 없다. 로컬에서도 Workers AI를 원격으로 부르므로 그 계정의 무료 할당을 쓴다. Workers Paid 계정에서는 할당(하루 10,000 neurons)을 넘는 호출이 과금된다.

```bash
npm ci
cp .dev.vars.example .dev.vars   # Turnstile 테스트 키, 로컬 제한, Workers AI 설정
npx wrangler login
npm run db:migrate:local
npm run dev                      # http://localhost:8787 에서 사이트 + API
npm run check                    # 타입 검사 → 테스트 → 사이트 빌드
```

환경 변수와 그 밖의 명령은 [docs/OPERATIONS.md](docs/OPERATIONS.md#로컬-개발)에 있다.

## 문서

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): 구조, API, 화면 동작, 개인정보와 남용 방지, 알려진 한계
- [docs/OPERATIONS.md](docs/OPERATIONS.md): 로컬 개발, 환경 변수, 운영 명령, 로그, 검색 노출, 배포와 되돌리기
- [docs/MODELS.md](docs/MODELS.md): 지금 모델 설정과 하루 상한, 프롬프트, 무료 할당 실측, 꺼 둔 유료 모델 순서
- [docs/EVALUATION.md](docs/EVALUATION.md): 번역 품질 평가 세트(43문장)와 결과
- [docs/FOLLOW-UP.md](docs/FOLLOW-UP.md): 남은 일과 결정 사항

## 글꼴

화면 글꼴은 [Pretendard](https://github.com/orioncactus/pretendard)다. SIL Open Font License 1.1로 배포되는 글꼴이고, 빌드할 때 `pretendard` 패키지에서 가져온다.

## 라이선스

비상업 라이선스다. 무료로 쓰고 고치고 나눌 수 있다. 나눌 때는 라이선스와 저작권 표시를 함께 두어야 하고, 상업적으로 이용하려면 허락이 필요하다. 자세한 내용은 [LICENSE](LICENSE)에 있다.
