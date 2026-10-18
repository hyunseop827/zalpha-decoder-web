import { describe, expect, it } from "vitest";
import { detectDirection, isMostlyLanguage, looksLikeContactInfo, normalizeInput } from "../src/text";

describe("normalizeInput", () => {
  it("merges case, punctuation, and apostrophe variants", () => {
    expect(normalizeInput("It's GIVING!!")).toBe("its giving");
    expect(normalizeInput("it’s giving")).toBe("its giving");
    expect(normalizeInput("  its   giving. ")).toBe("its giving");
  });

  it("collapses long character runs", () => {
    expect(normalizeInput("ㅋㅋㅋㅋㅋ 킹받네")).toBe("ㅋㅋ 킹받네");
    expect(normalizeInput("soooo mid")).toBe("soo mid");
  });

  it("keeps Korean compatibility jamo intact", () => {
    expect(normalizeInput("ㄹㅇ 개웃김")).toBe("ㄹㅇ 개웃김");
  });

  it("folds full-width ASCII and keeps emoji", () => {
    expect(normalizeInput("ＮＯ ＣＡＰ 💀")).toBe("no cap 💀");
  });

  it("turns other punctuation into spaces", () => {
    expect(normalizeInput("low-key... cooked?!")).toBe("low key cooked");
    expect(normalizeInput("가자~~")).toBe("가자");
  });
});

describe("detectDirection", () => {
  it.each([
    ["it's giving main character energy", "en-ko"],
    ["킹받네 진짜", "ko-en"],
    ["ㄹㅇ", "ko-en"],
    ["오늘 vibe 완전 미쳤다", "ko-en"],
    ["it's giving 느낌", "en-ko"],
    ["💀💀", "en-ko"],
  ])("%s → %s", (text, expected) => {
    expect(detectDirection(text)).toBe(expected);
  });
});

describe("isMostlyLanguage", () => {
  it("accepts Korean text with a few English words", () => {
    expect(isMostlyLanguage("폼 미쳤다 fr", "ko")).toBe(true);
    expect(isMostlyLanguage("Reality just hit me.", "ko")).toBe(false);
    expect(isMostlyLanguage("No English meme matches '현타' exactly", "en")).toBe(true);
  });
});

describe("looksLikeContactInfo", () => {
  it.each(["call me 010-1234-5678", "mail a@b.com", "see https://x.y", "go to example.com"])("flags %s", (t) => {
    expect(looksLikeContactInfo(t)).toBe(true);
  });
  it.each(["no cap", "6 7", "2024년 최고"])("allows %s", (t) => {
    expect(looksLikeContactInfo(t)).toBe(false);
  });
});
