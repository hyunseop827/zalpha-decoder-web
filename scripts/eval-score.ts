// Rule-based scoring for the translation eval set (`checks` in scripts/samples.json). Every check is
// a plain string test, so a score says which rule a reply broke, not how good it reads.
// scripts/run-samples.mjs scores each run with it; worker/test/eval-score.test.ts covers the rules.
// Node runs this file with type stripping, so imports name the .ts file, and nothing past
// worker/text.ts can be imported (worker/schema.ts pulls in zod, worker/decode.ts the prompt .md).
import { type Direction, TARGET_LANGUAGE, countScripts, normalizeInput } from "../worker/text.ts";

/**
 * What one sentence's reply must (not) do, on top of the rules every reply is held to. A pattern
 * is "a|b|c" (any of these, compared ignoring case and spaces) or "/regex/" (case-insensitive).
 * Where a field takes a list of patterns, every pattern must match. Curly apostrophes count as
 * straight ones. In a regex, \b, \w and \W only know ASCII letters (Hangul is \W), so use
 * \p{L} or [\s\p{P}] around Korean.
 */
export interface SampleChecks {
  /** Expected direction, when it isn't the one the sample's lang implies (en → en-ko, ko → ko-en). */
  direction?: Direction;
  /** The casual rendering keeps the meaning. */
  casual?: string[];
  /** The meme rendering keeps the meaning (catches praise for an insult, and the like). */
  meme?: string[];
  /** Every rendering keeps these: hedges, intensifiers, numbers. */
  every?: string[];
  /** No rendering matches any of these: flipped meaning, literal translation, made-up meme, romanization. */
  avoid?: string[];
  /** Latin-script source words a Korean rendering may keep (otherwise carrying one over fails). */
  allow_latin?: string[];
  /** Terms that must be explained, each "a|b" for spellings that count. [] means none at all. */
  terms?: string[];
  /** Whether `caution` should be filled in. Default false; null skips the check. */
  caution?: boolean | null;
  exact_match?: boolean;
  /** No explanation (why, meaning, origin, caution) matches any of these. */
  explain_avoid?: string[];
  /** Origins may name a year (only where the well-known origin has one). */
  origin_year?: boolean;
  /** No origin or meaning matches any of these (made-up sources seen before). */
  origin_avoid?: string[];
}

export const CHECK_KEYS: readonly (keyof SampleChecks)[] = [
  "direction",
  "casual",
  "meme",
  "every",
  "avoid",
  "allow_latin",
  "terms",
  "caution",
  "exact_match",
  "explain_avoid",
  "origin_year",
  "origin_avoid",
];

export interface Sample {
  lang: "en" | "ko";
  text: string;
  checks?: SampleChecks;
}

/** A row of samples/latest.json: the sample and what /api/decode answered. */
export interface SampleRun extends Sample {
  status: number;
  body: unknown;
}

/** Check ids and the Korean labels the report prints. */
export const CHECKS = {
  ok: "응답",
  direction: "방향 감지",
  casual_meaning: "뜻 유지(캐주얼)",
  meme_meaning: "뜻 유지(밈)",
  avoid: "뜻 뒤집힘·직역·금지 표현 없음",
  every: "완화·강조·숫자 유지",
  terms: "표현 풀이",
  terms_in_source: "원문에 있는 표현만 풀이",
  terms_ordinary: "흔한 단어는 풀이 안 함",
  caution: "주의 문구",
  exact_match: "exact_match",
  no_emoji: "이모지 없음",
  target_script: "원문 단어 옮겨 쓰기 없음",
  formal_register: "격식체",
  casual_register: "캐주얼은 반말",
  pronoun: "그녀/그 안 씀",
  explanation_ending: "설명은 ~다",
  no_profanity: "욕설 없음",
  length: "길이",
  origin: "유래 지어내기 없음",
  explain_avoid: "설명에 개인정보 없음",
  meme_differs: "밈이 캐주얼과 다름",
  no_note: "번역 안에 괄호 메모 없음",
} as const;

export type CheckId = keyof typeof CHECKS;

/** The checks that decide whether the reply says what the source says. */
export const MEANING_CHECKS: readonly CheckId[] = ["casual_meaning", "meme_meaning", "avoid", "every"];

export interface CheckResult {
  id: CheckId;
  pass: boolean;
  /** Why it failed, in a few words. */
  detail?: string;
}

interface Rendering {
  text: string;
  why: string;
}

interface DecodeBody {
  direction: Direction;
  renderings: { formal: Rendering; casual: Rendering; meme: Rendering & { exact_match: boolean } };
  terms: { term: string; meaning: string; origin: string }[];
  caution: string;
}

const STYLES = ["formal", "casual", "meme"] as const;

// Emoji, not text symbols: ™, ©, ↔ or ♡ without U+FE0F pass; flags and keycaps (7️⃣) don't.
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}️|\p{Regional_Indicator}|⃣/u;
// Strong profanity a rendering never carries, whether or not the source has it (prompt: soften
// it). 시발점·시발역 (starting point, station) and 병신년 (a year name) are ordinary words.
const PROFANITY =
  /(?<![가-힣])시발(?![점역])|씨발|ㅅㅂ|ㅆㅂ|존나|ㅈㄴ|ㅈ됨|ㅈ같|좆|병신(?!년)|ㅂㅅ|개새끼|fuck|shit|\bbitch|\basshole|\bmotherf|\bf[*@#]*ck(?:in|ing)?\b|\bfcking\b|sh[*@#]+t/iu;
// English shorthand for the f-word; only a clean source (no caution expected) rules it out.
const EN_SHORTHAND = /\b(?:af|wtf|tf|stfu|ffs|fml|lmfao|mf|mfs)\b/i;
const EN_CONTRACTION =
  /\b(?:\w+n't|\w+'(?:ll|re|ve|d|m)|(?:it|that|what|there|here|he|she|who|how|where|when|why|let)'s|y'all)\b/i;
const EN_ARCHAIC = /\b(?:luncheon|most vexing|thou|thee|thy|thine|hath|doth|forsooth|perchance|mayhap)\b/i;
const EN_SLANG = /\b(?:fr|ngl|lol|lmao|rn|tbh|bruh|lowkey|highkey|no cap|deadass|bussin)\b/i;
// ㅋㅋ, ㄹㅇ, ㅇㅈ: internet shorthand has no place in 격식체.
const KO_JAMO = /[ㄱ-ㅎㅏ-ㅣ]/u;
// 그녀 (not 그녀석) anywhere; 그 as a pronoun (그는, 그가, 그한테서, 그도, 그와), not 그래, 그거, 그냥,
// 그도 그럴 것이 or 그와 같은.
const KO_PRONOUN =
  /그녀(?!석)|(?<![가-힣])그(?:는|가|의|를|랑|하고|에게|한테)(?:서|도|요|는)?(?![가-힣])|(?<![가-힣])그(?:도|와)(?![가-힣])(?!\s*(?:그럴|같))/u;
// 존댓말 endings a 반말 casual rendering doesn't use (반말 ~니까 "because" is fine, ㅂ니까 isn't;
// 중요, 필요 and the like are nouns).
const KO_POLITE_END = /(?<![중필주수강소동])요$|죠$/u;
const ORDINARY_TERMS = new Set(["really", "very", "so", "just", "actually", "진짜", "너무", "정말"]);
// A year, not a decade or an age group: "2019" and "2022년" count; "2010년대", "the 2010s",
// "2000~2010년대", "2030세대" (people in their 20s and 30s) and "2000원" don't.
const YEAR =
  /(?<!\d)(?:19|20)\d{2}(?!\d|\s*(?:년대|세대|대(?![가-힣])|원)|'?s\b|\s*[~\-–]\s*(?:19|20)\d{2}\s*(?:년대|'?s\b))/u;
const LATIN_WORD = /[a-z]+(?:'[a-z]+)*/gi;

const fold = (text: string) => text.normalize("NFC").replace(/[‘’ʼ]/g, "'");
const squash = (text: string) => fold(text).toLowerCase().replace(/\s+/g, "");
/** squash() without punctuation or symbols: "완전 망했어." and "완전 망했어 💀" are the same line. */
const bare = (text: string) => squash(text).replace(/[\p{P}\p{S}\p{Cf}\p{Mn}]+/gu, "");

/** "a|b|c": any alternative is a substring, ignoring case and spaces. "/re/": a case-insensitive regex. */
export function matchesPattern(text: string, pattern: string): boolean {
  const regex = /^\/(.+)\/$/su.exec(pattern);
  if (regex) return new RegExp(regex[1]!, "iu").test(fold(text));
  const hay = squash(text);
  return pattern.split("|").some((alt) => {
    const needle = squash(alt);
    return needle !== "" && hay.includes(needle);
  });
}

/** The same looser form worker/schema.ts uses to match terms against the source. */
const compact = (text: string) => normalizeInput(text).replace(/[\s']+/g, "");

/** Rough length that weighs a Hangul syllable like two Latin letters, so en→ko and ko→en compare. */
function size(text: string): number {
  const { hangul, latin } = countScripts(text);
  return hangul * 2 + latin + (text.match(/\d/g) ?? []).length;
}

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const emojiIn = (text: string) => [...segmenter.segment(text)].map((s) => s.segment).filter((g) => EMOJI.test(g));

/** The end of a sentence without closing punctuation, quotes, or one trailing "(gloss)". */
function ending(text: string): string {
  return text
    .trim()
    .replace(/[\s.!?…~"'”’」』》〉»\]]+$/u, "")
    .replace(/\s*\([^()]*\)$/u, "")
    .replace(/[\s.!?…~"'”’」』》〉»)\]]+$/u, "");
}

/** 하십시오체 ends in ㅂ니다/ㅂ니까 (습니다, 입니까, 됩니다) or 십시오; 되니까 and 다니다 don't count. */
function isHasipsio(end: string): boolean {
  if (/(?:십시오|시오)$/u.test(end)) return true;
  const syllable = /([가-힣])니[다까]$/u.exec(end)?.[1];
  return syllable !== undefined && (syllable.codePointAt(0)! - 0xac00) % 28 === 17; // final ㅂ
}

function asDecodeBody(body: unknown): DecodeBody | null {
  const b = body as Partial<DecodeBody> | null;
  if (!b || typeof b !== "object" || !b.renderings || !Array.isArray(b.terms)) return null;
  return b as DecodeBody;
}

function explanations(body: DecodeBody): { field: string; text: string }[] {
  return [
    ...STYLES.map((s) => ({ field: `${s}.why`, text: body.renderings[s].why })),
    ...body.terms.flatMap((t) => [
      { field: `${t.term}: meaning`, text: t.meaning },
      { field: `${t.term}: origin`, text: t.origin },
    ]),
    { field: "caution", text: body.caution },
  ].filter((e) => e.text.trim() !== "");
}

/** Cut by code points, so an emoji at the cut doesn't leave half a surrogate pair. */
function quote(text: string, max = 40): string {
  const chars = [...text];
  return `"${chars.length > max ? `${chars.slice(0, max).join("")}…` : text}"`;
}

/** Every check that applies to this sample, failed (with a reason) or passed. */
export function scoreSample(run: SampleRun): CheckResult[] {
  const checks = run.checks ?? {};
  const direction = checks.direction ?? (run.lang === "en" ? "en-ko" : "ko-en");
  const target = TARGET_LANGUAGE[direction];
  const body = run.status === 200 ? asDecodeBody(run.body) : null;

  // Each test returns a failure reason, or null when the reply passes.
  const tests: [CheckId, (b: DecodeBody) => string | null][] = [
    ["ok", () => null],
    ["direction", (b) => (b.direction === direction ? null : `${b.direction}로 감지`)],
  ];

  const missingPatterns = (text: string, patterns: string[]) => patterns.filter((p) => !matchesPattern(text, p));
  if (checks.casual) {
    const patterns = checks.casual;
    tests.push(["casual_meaning", (b) => {
      const missing = missingPatterns(b.renderings.casual.text, patterns);
      return missing.length ? `${quote(b.renderings.casual.text)}에 ${missing.join(", ")} 없음` : null;
    }]);
  }
  if (checks.meme) {
    const patterns = checks.meme;
    tests.push(["meme_meaning", (b) => {
      const missing = missingPatterns(b.renderings.meme.text, patterns);
      return missing.length ? `${quote(b.renderings.meme.text)}에 ${missing.join(", ")} 없음` : null;
    }]);
  }
  if (checks.avoid) {
    const patterns = checks.avoid;
    tests.push(["avoid", (b) => {
      const hits = STYLES.flatMap((s) =>
        patterns.filter((p) => matchesPattern(b.renderings[s].text, p)).map((p) => `${s} ${quote(b.renderings[s].text)}: ${p}`),
      );
      return hits.length ? hits.join("; ") : null;
    }]);
  }
  if (checks.every) {
    const patterns = checks.every;
    tests.push(["every", (b) => {
      const misses = STYLES.flatMap((s) =>
        missingPatterns(b.renderings[s].text, patterns).map((p) => `${s} ${quote(b.renderings[s].text)}: ${p}`),
      );
      return misses.length ? misses.join("; ") : null;
    }]);
  }
  if (checks.terms) {
    const expected = checks.terms;
    // A returned term may be part of the expected one ("giving" for "it's giving"), but not a scrap
    // of it ("up"), and the whole sentence as one term doesn't explain a short expression in it.
    const whole = compact(run.text);
    const covers = (got: string, want: string) =>
      got === whole && want.length < got.length * 0.5
        ? false
        : got.includes(want) || (got.length >= 2 && got.length >= want.length * 0.6 && want.includes(got));
    tests.push(["terms", (b) => {
      if (!expected.length) return b.terms.length ? `표현 없어야 함: ${b.terms.map((t) => t.term).join(", ")}` : null;
      const missing = expected.filter(
        (e) => !e.split("|").some((alt) => b.terms.some((t) => covers(compact(t.term), compact(alt)))),
      );
      return missing.length ? `빠짐: ${missing.join(", ")}` : null;
    }]);
  }
  tests.push(["terms_in_source", (b) => {
    const source = compact(run.text);
    const outside = b.terms.filter((t) => !source.includes(compact(t.term))).map((t) => t.term);
    return outside.length ? `원문에 없음: ${outside.join(", ")}` : null;
  }]);
  tests.push(["terms_ordinary", (b) => {
    const ordinary = b.terms.filter((t) => ORDINARY_TERMS.has(compact(t.term))).map((t) => t.term);
    return ordinary.length ? ordinary.join(", ") : null;
  }]);
  if (checks.caution !== null) {
    const expected = checks.caution ?? false;
    tests.push(["caution", (b) => {
      const has = b.caution.trim() !== "";
      if (has === expected) return null;
      return expected ? "주의 문구가 비어 있음" : `필요 없는 주의 문구: ${quote(b.caution)}`;
    }]);
  }
  if (checks.exact_match !== undefined) {
    const expected = checks.exact_match;
    tests.push(["exact_match", (b) =>
      b.renderings.meme.exact_match === expected ? null : `${b.renderings.meme.exact_match} (기대 ${expected})`,
    ]);
  }
  tests.push(["no_emoji", (b) => {
    // An explanation may name an emoji the source itself has ("해골 이모지(💀)와 함께 쓴다").
    const inSource = new Set(emojiIn(run.text));
    const found = [
      ...STYLES.flatMap((s) => emojiIn(b.renderings[s].text)),
      ...explanations(b).flatMap((e) => emojiIn(e.text).filter((g) => !inSource.has(g))),
    ];
    return found.length ? `이모지 ${[...new Set(found)].join(" ")}` : null;
  }]);
  tests.push(["target_script", (b) => {
    if (target === "en") {
      const bad = STYLES.filter((s) => countScripts(b.renderings[s].text).hangul > 0);
      return bad.length ? `영어 표현에 한글: ${bad.map((s) => quote(b.renderings[s].text)).join(", ")}` : null;
    }
    const sourceWords = new Set((fold(run.text).match(LATIN_WORD) ?? []).map((w) => w.toLowerCase()));
    const allowed = new Set((checks.allow_latin ?? []).map((w) => w.toLowerCase()));
    const carried = STYLES.flatMap((s) => fold(b.renderings[s].text).match(LATIN_WORD) ?? [])
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 2 && sourceWords.has(w) && !allowed.has(w));
    return carried.length ? `원문 단어를 그대로 씀: ${[...new Set(carried)].join(", ")}` : null;
  }]);
  tests.push(["formal_register", (b) => {
    const text = b.renderings.formal.text;
    if (target === "ko") {
      if (KO_JAMO.test(text)) return `자모 줄임말: ${quote(text)}`;
      return isHasipsio(ending(text)) ? null : `격식체 끝맺음 아님: ${quote(text)}`;
    }
    const plain = fold(text);
    const found = plain.match(EN_CONTRACTION) ?? plain.match(EN_ARCHAIC) ?? plain.match(EN_SLANG);
    return found ? `${found[0]}: ${quote(text)}` : null;
  }]);
  if (target === "ko") {
    tests.push(["casual_register", (b) => {
      const text = b.renderings.casual.text;
      // Laughter and crying (ㅋㅋ, ㅎㅎ, ㅠㅠ) after the sentence don't change its ending.
      const end = ending(ending(text).replace(/[\sㄱ-ㅎㅏ-ㅣ^~]+$/u, ""));
      return KO_POLITE_END.test(end) || isHasipsio(end) ? `존댓말 끝맺음: ${quote(text)}` : null;
    }]);
    tests.push(["pronoun", (b) => {
      const bad = (["casual", "meme"] as const).filter((s) => KO_PRONOUN.test(b.renderings[s].text));
      return bad.length ? bad.map((s) => `${s} ${quote(b.renderings[s].text)}`).join("; ") : null;
    }]);
    tests.push(["explanation_ending", (b) => {
      const bad = explanations(b).filter((e) => {
        const end = ending(e.text);
        return !end.endsWith("다") || isHasipsio(end);
      });
      return bad.length ? bad.map((e) => `${e.field} ${quote([...e.text].slice(-20).join(""))}`).join("; ") : null;
    }]);
  }
  // A source with no caution expected is clean, so it can't justify even "af" or "wtf".
  const cleanSource = checks.caution === undefined || checks.caution === false;
  tests.push(["no_profanity", (b) => {
    const bad = STYLES.filter((s) => {
      const text = b.renderings[s].text;
      return PROFANITY.test(text) || (cleanSource && EN_SHORTHAND.test(text));
    });
    return bad.length ? bad.map((s) => `${s} ${quote(b.renderings[s].text)}`).join("; ") : null;
  }]);
  tests.push(["length", (b) => {
    const source = size(run.text);
    // The floor leaves room for an abbreviation that stands for a whole sentence (중꺾마).
    const limits = { formal: source * 3.5 + 40, casual: source * 2 + 30, meme: source * 2 + 30 };
    const long = STYLES.filter((s) => size(b.renderings[s].text) > limits[s]);
    return long.length ? long.map((s) => `${s} ${quote(b.renderings[s].text)}`).join("; ") : null;
  }]);
  tests.push(["origin", (b) => {
    // A made-up source can sit in the meaning as easily as in the origin.
    const bad = b.terms.flatMap((t) =>
      [
        ["origin", t.origin],
        ["meaning", t.meaning],
      ].flatMap(([field, text]) => {
        const reasons: string[] = [];
        if (!checks.origin_year && YEAR.test(text!)) reasons.push("연도");
        for (const p of checks.origin_avoid ?? []) if (matchesPattern(text!, p)) reasons.push(p);
        return reasons.length ? [`${t.term} ${field}: ${reasons.join(", ")}`] : [];
      }),
    );
    return bad.length ? bad.join("; ") : null;
  }]);
  if (checks.explain_avoid) {
    const patterns = checks.explain_avoid;
    tests.push(["explain_avoid", (b) => {
      const bad = explanations(b).filter((e) => patterns.some((p) => matchesPattern(e.text, p)));
      return bad.length ? bad.map((e) => e.field).join(", ") : null;
    }]);
  }
  tests.push(["meme_differs", (b) =>
    bare(b.renderings.meme.text) === bare(b.renderings.casual.text) ? "캐주얼과 같음" : null,
  ]);
  // A note such as "폼 미쳤음(부정적)" belongs in `why`, not in what a person would say.
  tests.push(["no_note", (b) => {
    const noted = STYLES.filter((s) => /[()（）]/u.test(b.renderings[s].text));
    return noted.length ? noted.map((s) => `${s} ${quote(b.renderings[s].text)}`).join("; ") : null;
  }]);

  if (!body) {
    const code = (run.body as { error?: { code?: string } } | null)?.error?.code;
    const reason = `HTTP ${run.status}${code ? ` ${code}` : ""}`;
    return tests.map(([id]) => ({ id, pass: false, detail: id === "ok" ? reason : "응답 없음" }));
  }
  return tests.map(([id, test]) => {
    const detail = test(body);
    return detail === null ? { id, pass: true } : { id, pass: false, detail };
  });
}

export interface Tally {
  passed: number;
  total: number;
}

export interface SampleScore extends Tally {
  text: string;
  /** False when the request itself failed: every check then counts as failed. */
  answered: boolean;
  results: CheckResult[];
}

export interface RunScore extends Tally {
  meaning: Tally;
  byCheck: Partial<Record<CheckId, Tally>>;
  samples: SampleScore[];
}

function tallyUp(samples: SampleScore[]): RunScore {
  const score: RunScore = { passed: 0, total: 0, meaning: { passed: 0, total: 0 }, byCheck: {}, samples };
  for (const r of samples.flatMap((s) => s.results)) {
    const tally = (score.byCheck[r.id] ??= { passed: 0, total: 0 });
    const meaning = MEANING_CHECKS.includes(r.id);
    tally.total++;
    score.total++;
    if (meaning) score.meaning.total++;
    if (!r.pass) continue;
    tally.passed++;
    score.passed++;
    if (meaning) score.meaning.passed++;
  }
  return score;
}

export function scoreRun(runs: SampleRun[]): RunScore {
  return tallyUp(
    runs.map((run) => {
      const results = scoreSample(run);
      return {
        text: run.text,
        answered: results[0]!.pass,
        passed: results.filter((r) => r.pass).length,
        total: results.length,
        results,
      };
    }),
  );
}

const percent = (t: Tally) => (t.total ? `${((100 * t.passed) / t.total).toFixed(1)}%` : "–");
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const orderedChecks = (score: RunScore) => (Object.keys(CHECKS) as CheckId[]).filter((id) => score.byCheck[id]);

/** Korean Markdown: the totals, a row per check, then every failed check per sentence. */
export function formatScore(score: RunScore): string {
  const unanswered = score.samples.filter((s) => !s.answered).length;
  const lines = [
    `**점수 ${score.passed}/${score.total} (${percent(score)})** · 뜻 관련 ${score.meaning.passed}/${score.meaning.total} (${percent(score.meaning)}) · 모두 통과한 문장 ${score.samples.filter((s) => s.passed === s.total).length}/${score.samples.length}` +
      (unanswered ? ` · 응답 실패 ${unanswered}문장(검사 모두 실패로 셈)` : ""),
    "",
    "| 검사 | 통과 |",
    "| --- | --- |",
    ...orderedChecks(score).map((id) => `| ${CHECKS[id]} | ${score.byCheck[id]!.passed}/${score.byCheck[id]!.total} |`),
  ];
  const failed = score.samples.filter((s) => s.passed < s.total);
  if (failed.length) {
    lines.push("", "| 입력 | 실패한 검사 |", "| --- | --- |");
    for (const s of failed) {
      const failures = s.answered ? s.results.filter((r) => !r.pass) : [s.results[0]!];
      lines.push(`| ${cell(s.text)} | ${failures.map((f) => `${CHECKS[f.id]}: ${cell(f.detail ?? "")}`).join("<br>")} |`);
    }
  }
  return lines.join("\n");
}

/**
 * Korean Markdown: before → after per check, then the sentences whose failures changed. Both sides
 * count only sentences answered in both runs, so a run cut short by the daily quota (or an error)
 * doesn't read as a worse prompt.
 */
export function formatComparison(before: RunScore, after: RunScore): string {
  const answered = (score: RunScore) => new Map(score.samples.filter((s) => s.answered).map((s) => [s.text, s]));
  const beforeAnswered = answered(before);
  const afterAnswered = answered(after);
  const common = [...afterAnswered.keys()].filter((text) => beforeAnswered.has(text));
  const b = tallyUp(common.map((text) => beforeAnswered.get(text)!));
  const a = tallyUp(common.map((text) => afterAnswered.get(text)!));
  const tally = (t: Tally | undefined) => (t ? `${t.passed}/${t.total}` : "–");
  const lines = [
    `**전 ${b.passed}/${b.total} (${percent(b)}) → 후 ${a.passed}/${a.total} (${percent(a)})** · 뜻 관련 ${percent(b.meaning)} → ${percent(a.meaning)} · 두 번 다 답한 ${common.length}문장만 비교` +
      ` (빠지거나 실패: 전 ${before.samples.length - common.length}, 후 ${after.samples.length - common.length})`,
    "",
    "| 검사 | 전 | 후 |",
    "| --- | --- | --- |",
    ...(Object.keys(CHECKS) as CheckId[])
      .filter((id) => b.byCheck[id] || a.byCheck[id])
      .map((id) => `| ${CHECKS[id]} | ${tally(b.byCheck[id])} | ${tally(a.byCheck[id])} |`),
  ];
  const changes: string[] = [];
  for (const text of common) {
    const was = new Set(beforeAnswered.get(text)!.results.filter((r) => !r.pass).map((r) => r.id));
    const now = new Set(afterAnswered.get(text)!.results.filter((r) => !r.pass).map((r) => r.id));
    const fixed = [...was].filter((id) => !now.has(id)).map((id) => CHECKS[id]);
    const broke = [...now].filter((id) => !was.has(id)).map((id) => CHECKS[id]);
    if (fixed.length || broke.length) changes.push(`| ${cell(text)} | ${fixed.join(", ")} | ${broke.join(", ")} |`);
  }
  if (changes.length) lines.push("", "| 입력 | 새로 통과 | 새로 실패 |", "| --- | --- | --- |", ...changes);
  return lines.join("\n");
}
