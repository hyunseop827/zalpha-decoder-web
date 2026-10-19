#!/usr/bin/env node
// Runs before the site build (npm run build). For a production build, on Workers Builds
// (WORKERS_CI=1) or through `npm run deploy` (REQUIRE_REAL_SITE_KEY=1), the Turnstile site key must
// be the real one: without it the page falls back to Cloudflare's always-pass test key, whose dummy
// tokens the production secret rejects, so every new decode would fail with turnstile_failed.
// Other local builds may use the test key and are only told which one they got.

import { readFileSync } from "node:fs";

const NAME = "PUBLIC_TURNSTILE_SITE_KEY";

/**
 * The key as the Astro build sees it: the environment first, then the .env files Vite reads for
 * a production build (.env.production.local, .env.production, .env.local, .env, in that order).
 */
function siteKey() {
  if (process.env[NAME] !== undefined) return process.env[NAME];
  for (const file of [".env.production.local", ".env.production", ".env.local", ".env"]) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const line = text.split(/\r?\n/).find((l) => l.trim().startsWith(`${NAME}=`));
    if (line !== undefined) return line.slice(line.indexOf("=") + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return "";
}

const key = siteKey();
// Cloudflare's test site keys: 1x… always passes, 2x… always fails, 3x… forces a challenge.
const isTestKey = /^[123]x0+[A-Z]{2}$/.test(key);
const production = process.env.WORKERS_CI === "1" || process.env.REQUIRE_REAL_SITE_KEY === "1";

if (production) {
  if (!key || isTestKey) {
    console.error(
      `빌드 중단: ${NAME}가 ${key ? "테스트 키예요" : "비어 있어요"}. ` +
        "Workers Builds는 Build variables에, 직접 배포(npm run deploy)는 .env에 실제 Turnstile 사이트 키를 넣어 주세요.",
    );
    process.exit(1);
  }
  console.log(`${NAME}: 실제 키 확인됨`);
} else {
  console.log(`${NAME}: ${key ? (isTestKey ? "테스트 키" : "설정됨") : "없음 (로컬 빌드는 테스트 키를 씀)"}`);
}
