#!/usr/bin/env node
// Runs after the site build (npm run build). The page script imports worker/text.ts (detectDirection,
// MAX_INPUT_CHARS), so everything it pulls in from there runs in visitors' browsers, including the
// module-level contact patterns, which are built on every page load. Safari before 16.4 (iPhone 7
// and older stay on iOS 15) can't parse regex lookbehind ("(?<=", "(?<!"): one anywhere in
// the bundle is a syntax error that stops the whole page script, so the decode button never works.
// normalizeInput has lookbehind and is fine only because the page doesn't import it. This check
// fails the build when any built JS in dist/ (the _astro page bundle, and public/ scripts copied
// there) has one. The search itself is scripts/page-bundle.ts (tested in worker/test/page-bundle.test.ts).

import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findLookbehinds } from "./page-bundle.ts";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

let files;
try {
  files = readdirSync(DIST, { recursive: true })
    .filter((p) => /\.m?js$/.test(p))
    .map((p) => p.split(sep).join("/"));
} catch {
  console.error("빌드 중단: dist/가 없어요. astro build 다음에 돌려 주세요.");
  process.exit(1);
}
// No page bundle at all means Astro moved it, and passing on zero files would hide that.
if (!files.some((p) => p.startsWith("_astro/"))) {
  console.error("빌드 중단: dist/_astro에서 화면 스크립트를 찾지 못했어요. 검사할 위치를 고쳐 주세요.");
  process.exit(1);
}

const found = files.flatMap((p) =>
  findLookbehinds(readFileSync(join(DIST, p), "utf8")).map((snippet) => `  dist/${p}: …${snippet}…`),
);
if (found.length) {
  console.error(
    "빌드 중단: 화면 스크립트에 정규식 lookbehind((?<= 또는 (?<!)가 있어요. " +
      "iOS 16.4보다 오래된 Safari는 이 문법을 읽지 못해서 화면 스크립트 전체가 멈춰요. " +
      "화면이 가져오는 코드(worker/text.ts 등)에서는 lookbehind 없이 써 주세요.",
  );
  console.error(found.join("\n"));
  process.exit(1);
}
console.log(`화면 스크립트 lookbehind 검사: 통과 (${files.length}개 파일)`);
