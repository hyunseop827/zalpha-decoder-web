import { describe, expect, it } from "vitest";
import { detectDirection, isMostlyLanguage, looksLikeContactInfo, normalizeInput } from "../text";

describe("normalizeInput", () => {
  it("merges case, sentence punctuation, and curly apostrophes", () => {
    expect(normalizeInput("It's GIVING!!")).toBe("it's giving");
    expect(normalizeInput("it’s giving")).toBe("it's giving");
    expect(normalizeInput("itʼs giving…")).toBe("it's giving");
    expect(normalizeInput("  it's   giving. ")).toBe("it's giving");
  });

  it("drops quote marks but keeps apostrophes inside words", () => {
    expect(normalizeInput('"no cap"')).toBe("no cap");
    expect(normalizeInput("‘no cap’")).toBe("no cap");
    expect(normalizeInput("'no cap'")).toBe("no cap");
    expect(normalizeInput("「킹받네」")).toBe("킹받네");
    expect(normalizeInput("y'all")).toBe("y'all");
  });

  it("collapses long letter runs", () => {
    expect(normalizeInput("ㅋㅋㅋㅋㅋ 킹받네")).toBe("ㅋㅋ 킹받네");
    expect(normalizeInput("ㅠㅠㅠㅠ")).toBe("ㅠㅠ");
    expect(normalizeInput("soooo mid")).toBe("soo mid");
  });

  it("keeps Korean compatibility jamo intact", () => {
    expect(normalizeInput("ㄹㅇ 개웃김")).toBe("ㄹㅇ 개웃김");
  });

  it("folds full-width ASCII and keeps emoji", () => {
    expect(normalizeInput("ＮＯ ＣＡＰ 💀")).toBe("no cap 💀");
  });

  it("turns sentence punctuation and word hyphens into spaces", () => {
    expect(normalizeInput("low-key... cooked?!")).toBe("low key cooked");
    expect(normalizeInput("가자~~")).toBe("가자");
    expect(normalizeInput("가자～")).toBe("가자");
    expect(normalizeInput("no cap, fr.")).toBe("no cap fr");
  });

  it.each([
    ["1000 dollars", "100 dollars"],
    ["10000 won", "1000 won"],
    ["1.5k", "15k"],
    ["ok :)", "ok :("],
    ["i love you <3", "i love you </3"],
    ["he'll no", "hell no"],
    ["we're cooked", "were cooked"],
    ["-_-", "-.-"],
  ])("keeps %s and %s apart", (a, b) => {
    expect(normalizeInput(a)).not.toBe(normalizeInput(b));
  });

  it.each([
    ["NO CAP", "no cap"],
    ["no cap!!!", "no cap"],
    ["no    cap", "no cap"],
    ["noooo cap", "nooo cap"],
    ["“no cap”", '"no cap"'],
    ["He’ll no", "he'll no"],
    ["ㅋㅋㅋㅋㅋㅋ", "ㅋㅋㅋ"],
  ])("still merges %s and %s", (a, b) => {
    expect(normalizeInput(a)).toBe(normalizeInput(b));
  });

  it("does not collapse repeated digits or emoticon symbols", () => {
    expect(normalizeInput("1000")).toBe("1000");
    expect(normalizeInput("777")).toBe("777");
    expect(normalizeInput("<3 :)")).toBe("<3 :)");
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
  it.each([
    "call me 010-1234-5678",
    "010.1234.5678",
    "010_1234_5678",
    "010 1234 5678",
    "(010) 1234 5678",
    "010/1234/5678",
    "+82 10 1234 5678",
    "01012345678",
    "mail a@b.com",
    "foo(at)gmail(dot)com",
    "foo [at] gmail [dot] com",
    "foo at gmail dot com",
    "foo AT gmail DOT com",
    "foo at gmail.com",
    "foo 골뱅이 gmail 닷 com",
    "john@gmail dot com",
    "john@gmail (dot) com",
    "john@gmail [dot] com",
    "john@ gmail dot com",
    "john @ gmail . com",
    "john@gmail . com",
    "john@gmail .com",
    "연락은 john@gmail .com 으로 주세요",
    "john@gmail 닷 com",
    "john@gmail 점 com",
    "내 메일 john@gmail dot com 으로 보내줘",
    "dm @my_handle",
    "@my.handle",
    "see https://x.y",
    "go to example.com",
  ])("flags %s", (t) => {
    expect(looksLikeContactInfo(t)).toBe(true);
  });

  it.each([
    "no cap",
    "6 7",
    "2024년 최고",
    "24/7",
    "it's giving",
    "1000 dollars",
    "chat at the mall",
    "look at me",
    "@ me",
    "@me",
    "10시 30분",
    "i love you <3",
    "me@home. me too",
    "meet @ 7",
    "dot com bubble",
    "he@ the dot party",
    "look at this . me too",
    "good at it . me neither",
    "u @ school . me too",
    "studying @ library . me too lol",
    "where u @ rn . me im home",
    "chill@ home . ai is cool",
  ])("allows %s", (t) => {
    expect(looksLikeContactInfo(t)).toBe(false);
  });
});
