#!/usr/bin/env node
// Owner command: delete one cached translation, so the next visitor who sends that sentence gets a
// fresh answer (one new model call: a billed Claude call with Anthropic first), instead of bumping
// PROMPT_VERSION, which drops every cached sentence. Runs against the deployed KV through wrangler
// (logged in with `npx wrangler login`).
//
//   npm run uncache -- "문장"                      # the direction the site picks on its own
//   npm run uncache -- "문장" --direction ko-en    # a visitor who flipped the toggle
//   npm run uncache -- "문장" --local              # the local `npm run dev` store instead (after the
//                                                  # `--`: npm keeps a --local before it for itself)
//
// The key is worked out in scripts/uncache-key.ts (tested in worker/test/uncache.test.ts).

import { spawnSync } from "node:child_process";
import { uncacheTarget } from "./uncache-key.ts";

const DIRECTIONS = ["en-ko", "ko-en"];
const DIRECTION_NAME = { "en-ko": "영어→한국어", "ko-en": "한국어→영어" };
const USAGE = '사용법: npm run uncache -- "문장" [--direction en-ko|ko-en] [--local]  (옵션은 -- 뒤에)';

function fail(message) {
  console.error(message);
  process.exit(1);
}

// `npm run uncache --direction ko-en -- "문장"`: npm takes the option for itself and hands it over
// only as an environment variable, so the sentence would be looked up in the wrong direction.
if (process.env.npm_config_direction !== undefined) {
  fail(`--direction은 -- 뒤에 써 주세요. 예: npm run uncache -- "문장" --direction ko-en\n${USAGE}`);
}

const places = new Set();
let direction;
const words = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--local" || arg === "--remote") {
    places.add(arg);
  } else if (arg === "--direction" || arg.startsWith("--direction=")) {
    const value = arg === "--direction" ? argv[++i] : arg.slice("--direction=".length);
    if (!DIRECTIONS.includes(value)) fail(`--direction은 en-ko(영어→한국어) 또는 ko-en(한국어→영어)만 돼요.\n${USAGE}`);
    direction = value;
  } else if (arg.startsWith("--")) {
    fail(`모르는 옵션이에요: ${arg}\n${USAGE}`);
  } else {
    words.push(arg);
  }
}
if (places.size > 1) fail(`--local과 --remote는 함께 못 써요.\n${USAGE}`);
const where = places.has("--local") ? "--local" : "--remote";
const place = where === "--local" ? "로컬 KV" : "배포된 KV";

const sentence = words.join(" ");
if (!sentence.trim()) fail(`지울 문장을 적어 주세요. 예: npm run uncache -- "no cap"\n${USAGE}`);
const target = await uncacheTarget(sentence, direction);
if (!target) fail(`'${sentence.trim()}'은(는) 글자 없이 문장부호뿐이라 사이트가 번역하지 않는 입력이에요. 저장된 번역도 없어요.`);

function wrangler(args) {
  const run = spawnSync("npx", ["wrangler", ...args], { encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${(run.stdout + run.stderr).trim().slice(-1500)}`);
  }
  return run.stdout;
}

/** The cached entry as text, or null when there is none. */
function getCached(key) {
  let raw;
  try {
    raw = wrangler(["kv", "key", "get", key, "--binding", "CACHE", where, "--text"]);
  } catch (err) {
    // --remote fails with a 404 for a missing key; --local prints "Value not found".
    if (/\b404\b|not found/i.test(String(err))) return null;
    throw err;
  }
  return raw.trim() === "Value not found" ? null : raw;
}

/** A copy-pasteable command: the sentence in single quotes, so zsh doesn't expand ! or $. */
function hint(d) {
  return `npm run uncache -- '${target.text.replaceAll("'", "'\\''")}' --direction ${d}${where === "--local" ? " --local" : ""}`;
}

function kstTime(iso) {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

/** "캐주얼 번역 '…' (model, saved at …)" for the owner to check it was the bad one, if the entry reads. */
function describe(raw) {
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return null;
  }
  const casual = entry?.result?.renderings?.casual?.text;
  if (typeof casual !== "string") return null;
  const saved = typeof entry.created_at === "string" ? kstTime(entry.created_at) : null;
  const about = [entry.model, saved && `한국 시간 ${saved} 저장`].filter(Boolean).join(", ");
  return `지운 번역의 캐주얼 문장: '${casual}'${about ? ` (${about})` : ""}`;
}

const how = `${DIRECTION_NAME[target.direction]}${target.detected ? ", 사이트처럼 자동으로 고른 방향" : ""}`;
const raw = getCached(target.cacheKey);
if (raw === null) {
  console.log(`'${target.text}'은(는) 저장된 번역이 없어요. 지운 것도 없어요. (${place}, ${how})`);
  console.log(`찾아본 키: ${target.cacheKey}`);
  const other = DIRECTIONS.find((d) => d !== target.direction);
  console.log(`방문자가 방향을 바꿔서 번역했다면 이렇게 지워요: ${hint(other)}`);
  process.exit(0);
}

wrangler(["kv", "key", "delete", target.cacheKey, "--binding", "CACHE", where]);
console.log(`'${target.text}'의 저장된 번역을 지웠어요. (${place}, ${how})`);
console.log(`지운 키: ${target.cacheKey}`);
const about = describe(raw);
if (about) console.log(about);
if (where === "--remote") console.log("사이트에는 1분쯤 안에 반영돼요. 그동안은 지운 번역이 나올 수 있어요.");
console.log("다음 방문자가 이 문장을 넣으면 Claude를 한 번 새로 불러요. 유료 호출 1번이에요(약 $0.001).");
