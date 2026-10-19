#!/usr/bin/env node
// Runs before the site build (npm run build). On Workers Builds (WORKERS_CI=1) the Turnstile site
// key must be the real one: without it the page falls back to Cloudflare's always-pass test key,
// whose dummy tokens the production secret rejects, so every new decode would fail with
// turnstile_failed. Local builds may use the test key and are only told which one they got.

const key = process.env.PUBLIC_TURNSTILE_SITE_KEY ?? "";
// Cloudflare's test site keys: 1x… always passes, 2x… always fails, 3x… forces a challenge.
const isTestKey = /^[123]x0+[A-Z]{2}$/.test(key);

if (process.env.WORKERS_CI === "1") {
  if (!key || isTestKey) {
    console.error(
      `빌드 중단: PUBLIC_TURNSTILE_SITE_KEY가 ${key ? "테스트 키예요" : "비어 있어요"}. ` +
        "Workers Builds의 Build variables에 실제 Turnstile 사이트 키를 넣어 주세요.",
    );
    process.exit(1);
  }
  console.log("PUBLIC_TURNSTILE_SITE_KEY: 실제 키 확인됨");
} else {
  console.log(`PUBLIC_TURNSTILE_SITE_KEY: ${key ? (isTestKey ? "테스트 키" : "설정됨") : "없음 (로컬 빌드는 테스트 키를 씀)"}`);
}
