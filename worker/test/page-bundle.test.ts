import { describe, expect, it } from "vitest";
import { findLookbehinds } from "../../scripts/page-bundle.ts";

describe("findLookbehinds", () => {
  it("finds both lookbehinds in minified code", () => {
    const code = `x.replace(/(?<![\\p{L}\\p{N}])'/gu," ").replace(/(?<=\\p{L})-(?=\\p{L})/gu," ")`;
    const found = findLookbehinds(code);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain("(?<!");
    expect(found[1]).toContain("(?<=");
  });

  it("finds one built with new RegExp", () => {
    expect(findLookbehinds('new RegExp("(?<=@)\\\\w+","i")')).toHaveLength(1);
  });

  it.each([
    String.raw`/(?<year>\d{4})/`,
    String.raw`/foo(?=bar)|foo(?!baz)/`,
    // The contact patterns from worker/text.ts as they appear in today's bundle.
    "new RegExp(String.raw`[\\w.+-]+\\s*@\\s*[\\w-]+\\s+\\.\\s+(?:${n})\\b`,`i`)",
    "a<b&&c?.d",
  ])("passes %s", (code) => {
    expect(findLookbehinds(code)).toEqual([]);
  });
});
