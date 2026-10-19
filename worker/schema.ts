import { z } from "zod";
import { type Direction, TARGET_LANGUAGE, isMostlyLanguage, normalizeInput } from "./text";

const Rendering = z.object({
  text: z.string().trim().min(1).max(300),
  why: z.string().trim().min(1).max(200),
});

const MemeRendering = Rendering.extend({
  exact_match: z.boolean(),
});

const Term = z.object({
  term: z.string().trim().min(1).max(60),
  meaning: z.string().trim().min(1).max(300),
  origin: z.string().trim().max(300),
});

/** What the model must return. `direction` is decided by the server, not the model. */
export const ModelOutputSchema = z.object({
  renderings: z.object({
    formal: Rendering,
    casual: Rendering,
    meme: MemeRendering,
  }),
  terms: z.array(Term).max(8),
  caution: z.string().trim().max(300),
});

export type ModelOutput = z.infer<typeof ModelOutputSchema>;
export type DecodeResult = { direction: Direction } & ModelOutput;

/** JSON Schema for providers that accept one (Workers AI response_format). */
export const MODEL_OUTPUT_JSON_SCHEMA = z.toJSONSchema(ModelOutputSchema, { target: "draft-7" });

export type ParseOutcome = { ok: true; output: ModelOutput } | { ok: false; issues: string[] };

/**
 * Validates a raw model reply: JSON shape, then language. Renderings and `why` must be in
 * the target language; a wrong-language reply is a failure (it gets one retry). Terms are
 * filtered rather than failed, as in the iOS app's note validation.
 */
export function parseModelOutput(raw: unknown, sourceText: string, direction: Direction): ParseOutcome {
  let value = raw;
  if (typeof raw === "string") {
    const json = extractJsonObject(raw);
    if (!json) return { ok: false, issues: ["reply did not contain a JSON object"] };
    try {
      value = JSON.parse(json);
    } catch {
      return { ok: false, issues: ["reply was not valid JSON"] };
    }
  }

  const parsed = ModelOutputSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.slice(0, 6).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }

  const output = parsed.data;
  const lang = TARGET_LANGUAGE[direction];
  const langName = lang === "ko" ? "Korean" : "English";
  const issues: string[] = [];
  for (const style of ["formal", "casual", "meme"] as const) {
    const r = output.renderings[style];
    if (!isMostlyLanguage(r.text, lang)) issues.push(`renderings.${style}.text must be written in ${langName}`);
    if (!isMostlyLanguage(r.why, lang)) issues.push(`renderings.${style}.why must be written in ${langName}`);
  }
  if (issues.length) return { ok: false, issues };

  output.terms = filterTerms(output.terms, sourceText, lang);
  return { ok: true, output };
}

const MAX_TERMS = 5;

function filterTerms(terms: ModelOutput["terms"], sourceText: string, lang: "ko" | "en"): ModelOutput["terms"] {
  const source = compact(sourceText);
  const seen = new Set<string>();
  const usable = terms.filter((t) => {
    const key = compact(t.term);
    if (!key || seen.has(key)) return false;
    if (t.term.split(/\s+/).length > 6) return false;
    if (!isMostlyLanguage(t.meaning, lang)) return false;
    seen.add(key);
    return true;
  });
  // Prefer terms that actually appear in the source; fall back to all if none match
  // (the model sometimes cites a base form, e.g. "cook" for "cooked" is fine, "cooking" isn't).
  const inSource = usable.filter((t) => source.includes(compact(t.term)));
  return (inSource.length ? inSource : usable).slice(0, MAX_TERMS);
}

/** Looser than the cache key: "it's giving" and "its giving" are the same term here. */
function compact(text: string): string {
  return normalizeInput(text).replace(/[\s']+/g, "");
}

/** First balanced {...} in the text, ignoring braces inside strings. Tolerates code fences and preambles. */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = inString;
    } else if (ch === '"') {
      inString = !inString;
    } else if (!inString) {
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
