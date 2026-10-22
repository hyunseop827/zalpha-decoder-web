// The check behind scripts/check-page-bundle.mjs, kept here so worker/test/page-bundle.test.ts runs
// the same code. Node runs this file with type stripping.

/** Regex lookbehind: "(?<=" or "(?<!". Named groups ("(?<name>") and lookahead are fine. */
const LOOKBEHIND = /\(\?<[=!]/g;

/** Each lookbehind in built page JS, with a little of the code around it for the error message. */
export function findLookbehinds(code: string): string[] {
  return [...code.matchAll(LOOKBEHIND)].map((m) => code.slice(Math.max(0, m.index - 30), m.index + 40));
}
