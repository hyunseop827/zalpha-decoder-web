// Input normalization (cache/count keys) and direction detection.

export type Direction = "en-ko" | "ko-en";

export const DIRECTIONS: readonly Direction[] = ["en-ko", "ko-en"];

/** Language each direction translates into; explanations are written in it too. */
export const TARGET_LANGUAGE: Record<Direction, "ko" | "en"> = {
  "en-ko": "ko",
  "ko-en": "en",
};

/**
 * Normalizes input so trivially different spellings share one cache entry:
 * lowercase, full-width ASCII folded, apostrophes dropped ("it's" -> "its"),
 * other punctuation turned into spaces, 3+ repeated characters collapsed to 2
 * ("ㅋㅋㅋㅋ" -> "ㅋㅋ", "soooo" -> "soo"), whitespace collapsed.
 * Emoji are kept because they change meaning ("💀" vs nothing).
 *
 * NFC rather than NFKC: NFKC turns compatibility jamo like "ㅋ" or "ㄹㅇ" into
 * conjoining jamo, which mangles common Korean slang.
 */
export function normalizeInput(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, " ")
    .toLowerCase()
    .replace(/['‘’ʼ`]/g, "")
    .replace(/[\p{P}\p{Sm}\p{Sk}]+/gu, " ")
    .replace(/(.)\1{2,}/gu, "$1$1")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ScriptCounts {
  hangul: number;
  latin: number;
}

export function countScripts(text: string): ScriptCounts {
  let hangul = 0;
  let latin = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (
      (cp >= 0xac00 && cp <= 0xd7af) || // syllables
      (cp >= 0x1100 && cp <= 0x11ff) || // conjoining jamo
      (cp >= 0x3130 && cp <= 0x318f) || // compatibility jamo (ㅋ, ㄹㅇ)
      (cp >= 0xa960 && cp <= 0xa97f) ||
      (cp >= 0xd7b0 && cp <= 0xd7ff)
    ) {
      hangul++;
    } else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f)) {
      latin++;
    }
  }
  return { hangul, latin };
}

/**
 * Picks a direction from the script mix. A Hangul syllable carries roughly as much
 * as 2-3 Latin letters, so mixed input like "오늘 vibe 미쳤다" reads as Korean while
 * "it's giving 느낌" reads as English. Input with no letters (emoji only) defaults
 * to en-ko; the UI toggle can override any of this.
 */
export function detectDirection(text: string): Direction {
  const { hangul, latin } = countScripts(text);
  if (hangul === 0) return "en-ko";
  return hangul * 2.5 >= latin ? "ko-en" : "en-ko";
}

/** True when the text is mostly in the given language's script. */
export function isMostlyLanguage(text: string, lang: "ko" | "en"): boolean {
  const { hangul, latin } = countScripts(text);
  if (lang === "ko") return hangul > 0 && hangul * 2.5 >= latin;
  return latin > 0 && hangul * 2.5 < latin;
}

/** Emails, URLs, and phone-like digit runs keep an input out of the public popular list. */
export function looksLikeContactInfo(text: string): boolean {
  return (
    /[\w.+-]+@[\w-]+\.[\w.]+/.test(text) ||
    /(https?:\/\/|www\.)\S+/i.test(text) ||
    /\b[\w-]+\.(com|net|org|io|kr|co|me|ly|gg)\b/i.test(text) ||
    /\d[\d\s-]{6,}\d/.test(text)
  );
}

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}
