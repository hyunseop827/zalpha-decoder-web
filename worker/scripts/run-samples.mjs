#!/usr/bin/env node
// Sends scripts/samples.json to a running Worker and prints a Markdown table for the README.
//
//   npm run dev                                   # in another terminal (needs DEBUG_META=1 in .dev.vars for token usage)
//   node scripts/run-samples.mjs                  # all 20
//   node scripts/run-samples.mjs --lang en --limit 5
//   node scripts/run-samples.mjs --per-lang 5     # first 5 English + first 5 Korean
//   node scripts/run-samples.mjs --base https://<deployed-host> --token <turnstile token>
//
// Writes the raw responses to samples/latest.json.

import { mkdir, readFile, writeFile } from "node:fs/promises";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const base = args.base ?? "http://localhost:8787";
// Accepted by Turnstile's published always-pass test secret (see .dev.vars.example).
const token = args.token ?? "XXXX.DUMMY.TOKEN.XXXX";

let samples = JSON.parse(await readFile(new URL("./samples.json", import.meta.url), "utf8"));
if (args.lang) samples = samples.filter((s) => s.lang === args.lang);
if (args["per-lang"]) {
  const n = Number(args["per-lang"]);
  samples = ["en", "ko"].flatMap((lang) => samples.filter((s) => s.lang === lang).slice(0, n));
}
if (args.limit) samples = samples.slice(0, Number(args.limit));

const results = [];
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
  process.stderr.write(`${res.status} ${row.cache ?? "-"} ${row.ms}ms  ${sample.text}\n`);
}

await mkdir(new URL("../samples/", import.meta.url), { recursive: true });
await writeFile(new URL("../samples/latest.json", import.meta.url), JSON.stringify(results, null, 2) + "\n");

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
  const caution = b.caution ? `<br>⚠️ ${cell(b.caution)}` : "";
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
  const avgNeurons = neurons.reduce((s, u) => s + u.neurons, 0) / (neurons.length || 1);
  const perDecode = (neurons.reduce((s, u) => s + u.neurons, 0) / (results.filter((r) => r.cache === "MISS").length || 1));
  console.log(
    `\n${ok}/${results.length} ok · ${usage.length} model calls · ${retries} needed a retry · ` +
      `avg ${avg("input_tokens")} input / ${avg("output_tokens")} output tokens per call` +
      (neurons.length
        ? ` · avg ${avgNeurons.toFixed(1)} neurons per call, ${perDecode.toFixed(1)} per decoded miss` +
          ` → ~${Math.floor(10000 / perDecode)} misses/day on the free 10,000 neurons`
        : ""),
  );
}
