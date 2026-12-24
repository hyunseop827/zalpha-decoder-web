// Input limit, normalization (cache/count keys) and direction detection.
//
// The page script imports this file (detectDirection, MAX_INPUT_CHARS), so what it pulls in runs in
// visitors' browsers, every module-level constant included. Keep regex lookbehind out of all of it
// (normalizeInput has some, and is fine only because the page doesn't use it): Safari before 16.4
// can't parse lookbehind, and the whole page script would stop. `npm run build` fails when one
// reaches the bundle (scripts/check-page-bundle.mjs).

export type Direction = "en-ko" | "ko-en";

export const DIRECTIONS: readonly Direction[] = ["en-ko", "ko-en"];

/** Longest input the API takes, in code points; the page counts and warns with it too. */
export const MAX_INPUT_CHARS = 200;

/** Language each direction translates into; explanations are written in it too. */
export const TARGET_LANGUAGE: Record<Direction, "ko" | "en"> = {
  "en-ko": "ko",
  "ko-en": "en",
};

/**
 * Normalizes input so trivially different spellings share one cache entry, without
 * letting inputs that mean different things collide.
 *
 * Merged: case, full-width ASCII, curly apostrophes (’ -> '), sentence punctuation
 * (. , ! ? … ~ and quote marks) turned into spaces, hyphens between letters
 * ("low-key" -> "low key"), 3+ repeated letters collapsed to 2 ("ㅋㅋㅋㅋ" -> "ㅋㅋ",
 * "soooo" -> "soo"), whitespace collapsed.
 *
 * Kept: digits as typed ("1000" vs "100", "1.5" vs "15"), apostrophes inside words
 * ("he'll" vs "hell"), emoticon symbols (":)" vs ":(", "<3" vs "</3"), and emoji
 * ("💀" vs nothing).
 *
 * NFC rather than NFKC: NFKC turns compatibility jamo like "ㅋ" or "ㄹㅇ" into
 * conjoining jamo, which mangles common Korean slang.
 */
export function normalizeInput(text: string): string {
  return (
    text
      .normalize("NFC")
      .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/　/g, " ")
      .toLowerCase()
      .replace(/[‘’ʼ`´]/g, "'")
      // Apostrophes inside words stay ("it's"); quoting ones ('no cap') go.
      .replace(/(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/gu, " ")
      // A hyphen joining letters reads as a space; ":-)" and "-_-" keep theirs.
      .replace(/(?<=\p{L})-(?=\p{L})/gu, " ")
      // Periods and commas go unless they sit between digits ("1.5", "1,000").
      .replace(/(?<!\d)[.,]|[.,](?!\d)/g, " ")
      .replace(/[!?¡¿…‥~〜。、"“”„‟«»「」『』—–]+/g, " ")
      .replace(/(\p{L})\1{2,}/gu, "$1$1")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** Looser than the cache key, for matching terms: "it's giving" and "its giving" are the same here. */
export function compact(text: string): string {
  return normalizeInput(text).replace(/[\s']+/g, "");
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

const TLD = "com|net|org|io|kr|co|me|ly|gg|dev|app|xyz|ai|tv|link|info";
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/;
const URL_LIKE = /(https?:\/\/|www\.)\S+/i;
const DOMAIN = new RegExp(String.raw`\b[\w-]+\.(?:${TLD})\b`, "i");
// "foo(at)gmail(dot)com", "foo [at] gmail [dot] com", "foo at gmail dot com", "foo 골뱅이 gmail 닷 com",
// and a real "@" with only the dot spelled out: "foo@gmail dot com", "foo@ gmail (dot) com".
// The spelled-out words need spaces or brackets around them, so "chat" or "dotted" don't count.
const AT = String.raw`(?:\s*[([{<]\s*(?:at|@)\s*[)\]}>]\s*|\s*@\s*|\s+(?:at|골뱅이)\s+)`;
const DOT = String.raw`(?:\s*[([{<]\s*(?:dot|\.)\s*[)\]}>]\s*|\s+(?:dot|닷|점)\s+|\.)`;
const OBFUSCATED_EMAIL = new RegExp(String.raw`[\w.+-]+${AT}[\w-]+${DOT}(?:${TLD})\b`, "i");
// A "." with a space before it counts only after a real "@" ("foo @ gmail . com", "foo@gmail .com"):
// after "at" it is usually a sentence break ("look at this . me too"), and "me@home. me too" has no
// space before it. Only endings that aren't everyday words count here, since chat uses "@" for "at"
// too ("u @ school . me too", "chill@ home . ai is cool").
const MAIL_TLD = "com|net|org|kr|io|edu|gov";
const SPACED_DOT_EMAIL = new RegExp(String.raw`[\w.+-]+\s*@\s*[\w-]+\s+\.\s*(?:${MAIL_TLD})\b`, "i");
// "@my_handle" (3+ characters). An "@" inside an email is left to the email patterns.
const HANDLE = /(?:^|[^\w@.])@[a-z0-9_.]{3,}/i;
// Digit groups split by spaces or - . _ / ( ): "010.1234.5678", "(010) 1234_5678", "+82 10 1234 5678".
const DIGIT_RUN = /\+?\d(?:[\s.\-_/()]{0,3}\d)+/g;
const MIN_CONTACT_DIGITS = 8;

/**
 * Emails (plain, spelled out, or with only the dot spelled out), URLs, domains, @handles and
 * phone-like digit runs keep an input or expression out of the public popular list. Short
 * numbers in slang ("6 7", "24/7", "2024년") stay under the 8-digit bar.
 */
export function looksLikeContactInfo(text: string): boolean {
  return (
    EMAIL.test(text) ||
    URL_LIKE.test(text) ||
    DOMAIN.test(text) ||
    OBFUSCATED_EMAIL.test(text) ||
    SPACED_DOT_EMAIL.test(text) ||
    HANDLE.test(text) ||
    (text.match(DIGIT_RUN) ?? []).some((run) => run.replace(/\D/g, "").length >= MIN_CONTACT_DIGITS)
  );
}
