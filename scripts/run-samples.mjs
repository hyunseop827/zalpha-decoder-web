#!/usr/bin/env node
// Sends scripts/samples.json (the translation eval set) to a running Worker, prints a Markdown table
// for docs/EVALUATION.md, and scores the replies against each sentence's `checks` (scripts/eval-score.ts).
//
//   npm run dev                                   # in another terminal (needs DEBUG_META=1 in .dev.vars for token usage)
//   npm run samples                               # all sentences
//   npm run samples -- --lang en --limit 5
//   npm run samples -- --per-lang 5               # first 5 English + first 5 Korean
//   npm run samples -- --out samples/v5.json      # save the replies somewhere other than samples/latest.json
//   npm run samples -- --score samples/v5.json    # score saved replies again (no model calls)
//   npm run samples -- --compare samples/v5.json --out samples/v6.json   # also print before → after
//   npm run samples -- --base https://<deployed-host> --token <turnstile token>
//
// Every new sentence is a model call. With the local default (.dev.vars.example:
// MODEL_PROVIDER=workers-ai) it draws on the account's free Workers AI allocation, the one the live
// site uses: one run takes about a tenth of a day's allocation. The local
// cap is GLOBAL_DAILY_LIMIT=50 calls a UTC day, so a full run (43 sentences, up to 86 calls with
// retries) needs `wrangler dev --var GLOBAL_DAILY_LIMIT:100`. A billed Claude run (~$0.02 with
// Haiku 5.5) needs ANTHROPIC_API_KEY in .dev.vars and `wrangler dev --var
// MODEL_PROVIDER:anthropic --var PAID_DAILY_LIMIT:200`. Results are cached under the prompt
// version, so after changing the prompt, bump PROMPT_VERSION (worker/prompt-version.ts) or a run
// just reads the old replies back (x-cache HIT). Comparing models needs a fresh local store per
// model (`wrangler dev --persist-to <dir>`), since the cache key doesn't name the model.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { formatComparison, formatScore, scoreRun } from "./eval-score.ts";

// Strict, so a slip like `--score=x` (fine), `--score` with no path, or `npm run samples --score x`
// (npm eats the flag) stops here instead of turning a free re-score into a full model run.
let args;
try {
  ({ values: args } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: Object.fromEntries(
      ["base", "token", "lang", "per-lang", "limit", "out", "score", "compare"].map((k) => [k, { type: "string" }]),
    ),
  }));
} catch (err) {
  console.error(`${err.message}\n옵션은 npm run samples -- --score <파일> 처럼 \`--\` 뒤에 써요.`);
  process.exit(1);
}
const base = args.base ?? "http://localhost:8787";
// Accepted by Turnstile's published always-pass test secret (see .dev.vars.example).
const token = args.token ?? "XXXX.DUMMY.TOKEN.XXXX";
// Answers that mean the next sentences would fail the same way, so the run stops there. They say
// nothing about the prompt, so they aren't scored either.
const STOP_CODES = new Set([
  "quota_exhausted",
  "daily_cap_reached",
  "new_decodes_paused",
  "daily_limit",
  "turnstile_failed",
  "model_unavailable",
  "storage_limit",
]);

const allSamples = JSON.parse(await readFile(new URL("./samples.json", import.meta.url), "utf8"));
const checksByText = new Map(allSamples.map((s) => [s.text, s.checks]));
/** Saved replies are scored with today's checks, so refining a check never needs a new run. */
function withChecks(rows, file) {
  const gone = rows.filter((r) => !checksByText.has(r.text));
  if (gone.length) {
    process.stderr.write(`${file}: samples.json에 없는 문장 ${gone.length}개는 채점하지 않아요 (${gone.map((r) => r.text).join(" / ")})\n`);
  }
  return rows.filter((r) => checksByText.has(r.text)).map((r) => ({ ...r, checks: checksByText.get(r.text) }));
}
const readRun = async (file) => withChecks(JSON.parse(await readFile(file, "utf8")), file);

// Read the "before" run first: a typo fails here, before any model call, and the new run can't
// overwrite it on the way.
const before = args.compare ? scoreRun(await readRun(args.compare)) : null;

let results;
if (args.score) {
  results = await readRun(args.score);
} else {
  const out = resolve(args.out ?? fileURLToPath(new URL("../samples/latest.json", import.meta.url)));
  // A saved run cost free quota and samples/ isn't in git, so a named --out never replaces one.
  if (args.out && (await stat(out).catch(() => null))) {
    console.error(`${args.out}이(가) 이미 있어요. 저장해 둔 실행을 덮어쓰지 않도록 다른 이름을 쓰세요.`);
    process.exit(1);
  }
  if (args.compare && out === resolve(args.compare)) {
    console.error(`--compare 파일(${args.compare})에 새 결과를 덮어쓰게 돼요. --out으로 다른 파일을 지정하세요.`);
    process.exit(1);
  }

  let samples = allSamples;
  if (args.lang) samples = samples.filter((s) => s.lang === args.lang);
  if (args["per-lang"]) {
    const n = Number(args["per-lang"]);
    samples = ["en", "ko"].flatMap((lang) => samples.filter((s) => s.lang === lang).slice(0, n));
  }
  if (args.limit) samples = samples.slice(0, Number(args.limit));
  // No sentence to send: `--lang jp`, a count of 0, or a count that isn't a number (slice then takes
  // none). Stop before the --out folder is made; the lines below would report a saved run and 0/0.
  if (!samples.length) {
    const given = ["lang", "per-lang", "limit"].filter((k) => args[k]);
    const show = (keys) => keys.map((k) => `--${k} ${args[k]}`).join(" ");
    const notNumbers = given.filter((k) => k !== "lang" && Number.isNaN(Number(args[k])));
    console.error(
      `고른 문장이 없어서 아무것도 보내지 않았어요${given.length ? ` (${show(given)})` : ""}.\n` +
        (notNumbers.length ? `${show(notNumbers)}: 숫자가 아니에요.\n` : "") +
        "--lang은 en 또는 ko, --per-lang(언어마다)과 --limit은 보낼 문장 수를 1 이상의 숫자로 쓰세요.",
    );
    process.exit(1);
  }
  await mkdir(dirname(out), { recursive: true });

  results = [];
  for (const sample of samples) {
    const started = Date.now();
    const res = await fetch(`${base}/api/decode`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: sample.text, direction: "auto", turnstileToken: token }),
    });
    const body = await res.json().catch(() => null);
    const row = { ...sample, status: res.status, cache: res.headers.get("x-cache"), ms: Date.now() - started, body };
    results.push(row);
    // Saved after every reply, so a crash part-way keeps what the quota already paid for.
    await writeFile(out, JSON.stringify(results, null, 2) + "\n");
    process.stderr.write(`${res.status} ${row.cache ?? "-"} ${row.ms}ms  ${sample.text}\n`);
    if (STOP_CODES.has(body?.error?.code)) {
      process.stderr.write(`\n${body.error.code}: 여기서 멈춰요. 남은 ${samples.length - results.length}문장은 보내지 않았어요.\n`);
      break;
    }
  }

  process.stderr.write(`\n응답을 ${out}에 저장했어요.\n`);
  const hits = results.filter((r) => r.cache === "HIT").length;
  if (hits) {
    process.stderr.write(
      `캐시 적중 ${hits}개: 이전 프롬프트로 만든 결과일 수 있어요. 프롬프트를 바꿨다면 PROMPT_VERSION을 올리세요.\n`,
    );
  }
  const answeredBy = new Map();
  for (const r of results) {
    const m = r.body?.meta;
    if (m?.provider) answeredBy.set(`${m.provider}/${m.model}`, (answeredBy.get(`${m.provider}/${m.model}`) ?? 0) + 1);
  }
  if (answeredBy.size) {
    const list = [...answeredBy].map(([model, n]) => `${model} ${n}개`).join(", ");
    process.stderr.write(`답한 모델: ${list}${answeredBy.size > 1 ? " (여러 모델이 섞여 있어요)" : ""}\n`);
  }
}

const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const lines = [
  "| # | 입력 | 방향 | 격식 | 캐주얼 | 밈 | 표현 설명 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
];
results.forEach((r, i) => {
  const b = r.body;
  if (r.status !== 200 || !b?.renderings) {
    lines.push(`| ${i + 1} | ${cell(r.text)} | – | 오류 ${r.status} ${cell(b?.error?.code)} | | | |`);
    return;
  }
  const meme = `${cell(b.renderings.meme.text)}${b.renderings.meme.exact_match ? "" : " ≈"}`;
  const terms = b.terms.map((t) => `**${cell(t.term)}**: ${cell(t.meaning)}`).join("<br>");
  const caution = b.caution ? `${terms ? "<br>" : ""}⚠️ ${cell(b.caution)}` : "";
  lines.push(
    `| ${i + 1} | ${cell(r.text)} | ${b.direction} | ${cell(b.renderings.formal.text)} | ${cell(b.renderings.casual.text)} | ${meme} | ${terms}${caution} |`,
  );
});
console.log(lines.join("\n"));

// Token usage per model call (only present on misses with DEBUG_META=1).
const usage = results.flatMap((r) => r.body?.meta?.usage ?? []).filter((u) => u.input_tokens != null);
if (usage.length) {
  const avg = (k) => Math.round(usage.reduce((s, u) => s + (u[k] ?? 0), 0) / usage.length);
  const retries = results.filter((r) => (r.body?.meta?.attempts ?? 1) > 1).length;
  const ok = results.filter((r) => r.status === 200).length;
  const neurons = usage.filter((u) => u.neurons != null);
  const totalNeurons = neurons.reduce((s, u) => s + u.neurons, 0);
  const avgNeurons = totalNeurons / (neurons.length || 1);
  const perDecode = totalNeurons / (results.filter((r) => r.cache === "MISS").length || 1);
  console.log(
    `\n${ok}/${results.length} ok · ${usage.length} model calls · ${retries} needed a retry · ` +
      `avg ${avg("input_tokens")} input / ${avg("output_tokens")} output tokens per call` +
      (neurons.length
        ? ` · avg ${avgNeurons.toFixed(1)} neurons per call, ${perDecode.toFixed(1)} per decoded miss` +
          ` → ~${Math.floor(10000 / perDecode)} misses/day on the free 10,000 neurons` +
          ` · this run ${totalNeurons.toFixed(0)} neurons (${(totalNeurons / 100).toFixed(1)}% of a day)`
        : ""),
  );
}

// Claude calls: estimated cost from the token counts ($ per million tokens, 2026-10 prices; cache
// writes bill 1.25x input, cache reads 0.1x).
const PRICES = { "claude-haiku-5-5": [0.1, 0.5], "claude-sonnet-5-5": [2, 10] };
// Includes the primary's billed attempts before the backup answered (meta.primary).
const claudeCalls = results.flatMap((r) => {
  const m = r.body?.meta;
  const calls = (who) => (who?.provider === "anthropic" ? (who.usage ?? []).map((u) => ({ u, model: who.model })) : []);
  return m ? [...calls(m.primary), ...calls(m)] : [];
});
if (claudeCalls.length) {
  let dollars = 0;
  let priced = 0;
  for (const { u, model } of claudeCalls) {
    const p = PRICES[model];
    if (!p) continue;
    priced++;
    const input = (u.input_tokens ?? 0) + 1.25 * (u.cache_creation_input_tokens ?? 0) + 0.1 * (u.cache_read_input_tokens ?? 0);
    dollars += (input * p[0] + (u.output_tokens ?? 0) * p[1]) / 1e6;
  }
  if (priced) {
    console.log(`Claude 호출 ${priced}회 예상 비용 약 $${dollars.toFixed(4)} (1회 평균 약 $${(dollars / priced).toFixed(5)})`);
  }
}

// A failed answer (decode_failed, model_unavailable, model_busy, …) may have spent up to four model
// calls (primary and backup, two each) but carries no usage.
const unmetered = results.filter((r) => r.status !== 200 && !STOP_CODES.has(r.body?.error?.code)).length;
if (unmetered) console.log(`실패한 응답 ${unmetered}개는 위 사용량과 비용에 안 들어가요 (각각 모델 호출 최대 4회: 기본 2회 + 보조 2회).`);

const stopped = results.filter((r) => STOP_CODES.has(r.body?.error?.code));
const score = scoreRun(results.filter((r) => !stopped.includes(r)));
const sent = results.length - stopped.length;
console.log(`\n${formatScore(score)}`);
if (stopped.length || (!args.score && sent < allSamples.length)) {
  console.log(`\n채점한 문장 ${sent}/${allSamples.length}개 (${stopped.map((r) => r.body.error.code).join(", ") || "옵션으로 고름"}).`);
}
if (before) console.log(`\n${formatComparison(before, score)}`);
