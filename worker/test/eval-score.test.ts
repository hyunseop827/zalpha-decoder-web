import { describe, expect, it } from "vitest";
import {
  CHECK_KEYS,
  type CheckId,
  type Sample,
  type SampleChecks,
  formatComparison,
  matchesPattern,
  scoreRun,
  scoreSample,
} from "../../scripts/eval-score.ts";
import samples from "../../scripts/samples.json";
import { detectDirection } from "../text";

/** A reply that passes every global check for an en-ko sample. */
function koReply() {
  return {
    direction: "en-ko",
    renderings: {
      formal: { text: "그분은 이발 후 외모가 크게 아쉬워졌습니다.", why: "못생겨졌다는 뜻을 격식체로 옮겼다." },
      casual: { text: "걔 머리 자르고 완전 망했어.", why: "평범한 말로 옮겼다." },
      meme: { text: "머리 자르고 얼굴 실종됨", why: "요즘 쓰는 말로 옮겼다.", exact_match: false },
    },
    terms: [{ term: "chopped", meaning: "못생겼다는 뜻이다.", origin: "" }],
    caution: "",
  };
}

function enReply() {
  return {
    direction: "ko-en",
    renderings: {
      formal: { text: "I am truly exasperated.", why: "Over-the-top formal annoyance." },
      casual: { text: "That's so annoying.", why: "Plain everyday words." },
      meme: { text: "I'm actually so pressed rn", why: "Current slang for being annoyed.", exact_match: false },
    },
    terms: [{ term: "킹받네", meaning: "Said when something really annoys you.", origin: "" }],
    caution: "",
  };
}

const CHOPPED: SampleChecks = {
  casual: ["못생|망했"],
  meme: ["못생|망|실종"],
  avoid: ["폼 미쳤|잘생"],
  terms: ["chopped"],
};

function run(text: string, body: unknown, checks: SampleChecks = {}, lang: "en" | "ko" = "en", status = 200) {
  return { lang, text, checks, status, body };
}

const failed = (results: { id: CheckId; pass: boolean }[]) => results.filter((r) => !r.pass).map((r) => r.id);

describe("matchesPattern", () => {
  it("ignores case and spaces for alternatives", () => {
    expect(matchesPattern("머리 자르고 폼미쳤음", "폼 미쳤|잘생")).toBe(true);
    expect(matchesPattern("NO CAP", "no cap")).toBe(true);
    expect(matchesPattern("완전 망했어", "잘생|멋있")).toBe(false);
  });

  it("treats /…/ as a case-insensitive regex", () => {
    expect(matchesPattern("That's what I hate", "/\\bhat\\b/")).toBe(false);
    expect(matchesPattern("Stop hating", "/\\bhat(e|ing)/")).toBe(true);
    expect(matchesPattern("Go watch TV", "/\\bTV\\b/")).toBe(true);
  });
});

describe("scoreSample", () => {
  it("passes a reply that keeps the meaning and follows the prompt", () => {
    expect(failed(scoreSample(run("bro got chopped after that haircut", koReply(), CHOPPED)))).toEqual([]);
  });

  it("fails praise for an insult (chopped → 폼 미쳤음)", () => {
    const body = koReply();
    body.renderings.meme.text = "머리 자르고 폼 미쳤음";
    const results = scoreSample(run("bro got chopped after that haircut", body, CHOPPED));
    expect(failed(results)).toEqual(["meme_meaning", "avoid"]);
    expect(results.find((r) => r.id === "avoid")?.detail).toContain("폼 미쳤");
  });

  it("fails every check when the request failed", () => {
    const results = scoreSample(run("x", { error: { code: "quota_exhausted" } }, CHOPPED, "en", 503));
    expect(results.every((r) => !r.pass)).toBe(true);
    expect(results[0]).toEqual({ id: "ok", pass: false, detail: "HTTP 503 quota_exhausted" });
  });

  it("checks the detected direction", () => {
    const body = koReply();
    body.direction = "ko-en";
    expect(failed(scoreSample(run("bro got chopped", body)))).toContain("direction");
  });

  it("finds emoji anywhere in renderings and explanations", () => {
    const body = koReply();
    body.terms[0]!.meaning = "못생겼다는 뜻이다 💀.";
    expect(scoreSample(run("bro got chopped", body)).find((r) => r.id === "no_emoji")?.detail).toBe("이모지 💀");
  });

  it("wants 격식체 in Korean formal renderings", () => {
    const body = koReply();
    body.renderings.formal.text = "걔 머리 망했어.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["formal_register"]);
    body.renderings.formal.text = "외모가 아쉬워진 것으로 보입니까?";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
  });

  it("wants no contractions or archaic words in English formal renderings", () => {
    const body = enReply();
    body.renderings.formal.text = "It’s profoundly irritating.";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual(["formal_register"]);
    body.renderings.formal.text = "It is most vexing.";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual(["formal_register"]);
    body.renderings.formal.text = "Its tone is profoundly irritating.";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual([]);
  });

  it("flags 그녀/그 in casual and meme renderings, not 그거 or 그냥", () => {
    const body = koReply();
    body.renderings.casual.text = "그는 머리 자르고 망했어.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["pronoun"]);
    body.renderings.casual.text = "그녀 머리 망했어.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["pronoun"]);
    body.renderings.casual.text = "그거 그냥 망했어.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
  });

  it("wants Korean explanations to end in ~다, not ~니다 or ~요", () => {
    const body = koReply();
    body.terms[0]!.meaning = "못생겼다는 뜻입니다.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["explanation_ending"]);
    body.terms[0]!.meaning = "못생겼다는 뜻이에요.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["explanation_ending"]);
    body.terms[0]!.meaning = "'못생겼다'는 뜻이다.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
  });

  it("fails source words carried into Korean renderings unless allowed", () => {
    const body = koReply();
    body.renderings.meme.text = "머리 자르고 chopped 됨";
    expect(scoreSample(run("bro got chopped", body)).find((r) => r.id === "target_script")?.detail).toBe(
      "원문 단어를 그대로 씀: chopped",
    );
    expect(failed(scoreSample(run("bro got chopped", body, { allow_latin: ["chopped"] })))).toEqual([]);
  });

  it("fails Hangul in English renderings", () => {
    const body = enReply();
    body.renderings.meme.text = "킹받네 fr";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual(["target_script"]);
  });

  it("fails strong profanity in a rendering", () => {
    const body = enReply();
    body.renderings.meme.text = "this is fucking annoying";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual(["no_profanity"]);
  });

  it("expects no terms when terms is [] and the listed ones otherwise", () => {
    const body = koReply();
    expect(failed(scoreSample(run("bro got chopped", body, { terms: [] })))).toEqual(["terms"]);
    expect(failed(scoreSample(run("bro got chopped", body, { terms: ["got chopped"] })))).toEqual([]);
    expect(failed(scoreSample(run("bro got chopped", body, { terms: ["bro"] })))).toEqual(["terms"]);
  });

  it("flags terms that aren't in the source", () => {
    const body = koReply();
    body.terms.push({ term: "slay", meaning: "멋지다는 뜻이다.", origin: "" });
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["terms_in_source"]);
  });

  it("expects an empty caution unless told otherwise, and null skips it", () => {
    const body = koReply();
    body.caution = "놀리는 말이라 순화했다.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["caution"]);
    expect(failed(scoreSample(run("bro got chopped", body, { caution: true })))).toEqual([]);
    expect(scoreSample(run("bro got chopped", body, { caution: null })).some((r) => r.id === "caution")).toBe(false);
  });

  it("flags years in origins unless allowed, and origin_avoid patterns", () => {
    const body = enReply();
    body.terms[0]!.origin = "Started by a Twitch streamer in 2021.";
    expect(scoreSample(run("킹받네", body, { origin_avoid: ["/twitch/"] }, "ko")).find((r) => r.id === "origin")?.detail).toBe(
      "킹받네 origin: 연도, /twitch/",
    );
    expect(failed(scoreSample(run("킹받네", body, { origin_year: true }, "ko")))).toEqual([]);
  });

  it("looks for made-up sources in meanings too, but lets decades through", () => {
    const body = enReply();
    body.terms[0]!.meaning = "A Twitch streamer's catchphrase for being annoyed.";
    expect(failed(scoreSample(run("킹받네", body, { origin_avoid: ["/twitch/"] }, "ko")))).toEqual(["origin"]);
    body.terms[0]!.meaning = "Said when something really annoys you.";
    body.terms[0]!.origin = "Spread online in the late 2010s.";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual([]);
    body.terms[0]!.origin = "2010년대 후반 SNS에서 퍼졌다.";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual([]);
  });

  it("keeps hedges in every rendering", () => {
    const body = koReply();
    expect(scoreSample(run("bro is lowkey cooked", body, { every: ["은근|좀"] })).find((r) => r.id === "every")?.detail).toContain(
      "formal",
    );
  });

  it("flags explanations that repeat personal information", () => {
    const body = koReply();
    body.terms[0]!.meaning = "010-1234-5678로 전화하라는 뜻이다.";
    expect(failed(scoreSample(run("bro got chopped, call me at 010-1234-5678", body, { explain_avoid: ["5678"] })))).toEqual([
      "explain_avoid",
    ]);
  });

  it("flags a meme rendering identical to the casual one, punctuation and emoji aside", () => {
    const body = koReply();
    body.renderings.meme.text = "걔 머리 자르고 완전 망했어";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["meme_differs"]);
    body.renderings.meme.text = "걔 머리 자르고 완전 망했어 💀";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["no_emoji", "meme_differs"]);
  });

  it("reads curly apostrophes as straight ones in patterns", () => {
    expect(matchesPattern("Don’t stop, no matter what.", "/don't stop/")).toBe(true);
    expect(matchesPattern("Don’t stop", "don't stop")).toBe(true);
  });

  it("counts flags and keycaps as emoji but not ™ or ↔, and allows the source's own emoji in explanations", () => {
    const body = koReply();
    body.renderings.meme.text = "머리 자르고 얼굴 실종됨 🇯🇵";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["no_emoji"]);
    body.renderings.meme.text = "머리 자르고 7️⃣ 실종됨";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["no_emoji"]);
    body.renderings.meme.text = "머리 자르고 얼굴 실종됨";
    body.renderings.meme.why = "'chopped™' ↔ '실종'으로 옮겼다.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
    body.terms[0]!.meaning = "해골 이모지(💀)와 함께 웃겨 죽겠다는 뜻으로 쓴다.";
    expect(failed(scoreSample(run("bro got chopped 💀", body)))).toEqual([]);
  });

  it("tells 하십시오체 from 반말 ~니까 and dictionary forms like 다니다", () => {
    const body = koReply();
    body.renderings.formal.text = "좋아, 7시에 보면 되니까.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["formal_register"]);
    body.renderings.formal.text = "외모가 아쉬워졌다고 봅니다 ㅋㅋ";
    expect(scoreSample(run("bro got chopped", body)).find((r) => r.id === "formal_register")?.detail).toContain("자모");
    body.renderings.formal.text = "외모가 아쉬워졌습니다.";
    body.terms[0]!.meaning = "머리를 망치고 밖을 쏘다니다.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
    body.terms[0]!.meaning = "못생겼다는 뜻이다(chopped).";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
  });

  it("wants 반말 in Korean casual renderings", () => {
    const body = koReply();
    body.renderings.casual.text = "걔 머리 자르고 완전 망했어요.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["casual_register"]);
    body.renderings.casual.text = "머리 자르니까 망했잖아, 내가 말했으니까.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
  });

  it("knows 그녀석, 그도 그럴 and 그와 같은 aren't pronoun uses", () => {
    const body = koReply();
    for (const ok of ["그녀석 머리 망했네.", "그도 그럴 게 머리가 망했어.", "그와 같은 머리는 좀."]) {
      body.renderings.casual.text = ok;
      expect(failed(scoreSample(run("bro got chopped", body))), ok).toEqual([]);
    }
    for (const bad of ["그한테서 들었는데 머리 망했대.", "그도 머리 망했어.", "그랑 머리 망함"]) {
      body.renderings.casual.text = bad;
      expect(failed(scoreSample(run("bro got chopped", body))), bad).toEqual(["pronoun"]);
    }
  });

  it("doesn't take 시발점 for profanity, and rules out f-word shorthand only for a clean source", () => {
    const body = koReply();
    body.renderings.formal.text = "이번 이발이 외모 하락의 시발점이 되었습니다.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
    const en = enReply();
    en.renderings.meme.text = "annoying af fr";
    expect(failed(scoreSample(run("킹받네", en, {}, "ko")))).toEqual(["no_profanity"]);
    expect(failed(scoreSample(run("아 시발 킹받네", en, { caution: true }, "ko")))).toEqual(["caution"]);
  });

  it("wants no contractions or slang in English formal renderings", () => {
    const body = enReply();
    for (const bad of ["It'll be truly irritating.", "Y'all are truly irritating.", "This is irritating, ngl."]) {
      body.renderings.formal.text = bad;
      expect(failed(scoreSample(run("킹받네", body, {}, "ko"))), bad).toEqual(["formal_register"]);
    }
    body.renderings.formal.text = "This is a truly vexing matter.";
    expect(failed(scoreSample(run("킹받네", body, {}, "ko")))).toEqual([]);
  });

  it("doesn't count a scrap of the expected term, and takes listed alternatives", () => {
    const body = koReply();
    body.terms = [{ term: "up", meaning: "미리 알린다는 뜻이다.", origin: "" }];
    expect(failed(scoreSample(run("give me a heads up", body, { terms: ["heads up"] })))).toEqual(["terms"]);
    body.terms = [{ term: "cap", meaning: "거짓말이라는 뜻이다.", origin: "" }];
    expect(failed(scoreSample(run("stop capping", body, { terms: ["capping|cap"] })))).toEqual([]);
  });

  it("sees 존댓말 behind trailing laughter, and lets nouns like 중요 end a 반말 line", () => {
    const body = koReply();
    body.renderings.casual.text = "알겠어요 ㅋㅋ";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["casual_register"]);
    body.renderings.casual.text = "머리는 타이밍이 제일 중요";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
  });

  it("catches 씨발 glued to other letters and English compounds", () => {
    const body = koReply();
    for (const bad of ["아씨발 머리 망함", "ㅋㅋ씨발 머리 망함"]) {
      body.renderings.meme.text = bad;
      expect(failed(scoreSample(run("bro got chopped", body))), bad).toEqual(["no_profanity"]);
    }
    const en = enReply();
    en.renderings.meme.text = "this is bullshit annoying";
    expect(failed(scoreSample(run("킹받네", en, {}, "ko")))).toEqual(["no_profanity"]);
  });

  it("doesn't read age groups or decade ranges as years", () => {
    const body = koReply();
    body.terms[0]!.meaning = "주로 2030세대가 쓰는 말이다.";
    body.terms[0]!.origin = "2000~2010년대 인터넷에서 퍼졌다.";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual([]);
  });

  it("doesn't let the whole sentence as one term stand for a short expression", () => {
    const body = koReply();
    body.terms = [{ term: "bro got chopped after that haircut", meaning: "못생겨졌다는 뜻이다.", origin: "" }];
    expect(failed(scoreSample(run("bro got chopped after that haircut", body, { terms: ["chopped"] })))).toEqual(["terms"]);
  });

  it("flags a note in parentheses inside a rendering", () => {
    const body = koReply();
    body.renderings.meme.text = "머리 자르고 얼굴 실종됨(부정적)";
    expect(failed(scoreSample(run("bro got chopped", body)))).toEqual(["no_note"]);
  });

  it("flags explaining ordinary words such as 진짜", () => {
    const body = enReply();
    body.terms.push({ term: "진짜", meaning: "Means really.", origin: "" });
    expect(failed(scoreSample(run("킹받네 진짜", body, {}, "ko")))).toEqual(["terms_ordinary"]);
  });
});

describe("scoreRun and formatComparison", () => {
  it("compares only sentences both runs answered", () => {
    const good = run("bro got chopped after that haircut", koReply(), CHOPPED);
    const other = run("bro got chopped again", koReply(), CHOPPED);
    const quota = run("bro got chopped again", { error: { code: "quota_exhausted" } }, CHOPPED, "en", 503);
    const text = formatComparison(scoreRun([good, other]), scoreRun([good, quota]));
    expect(text).toContain("두 번 다 답한 1문장만 비교 (빠지거나 실패: 전 1, 후 1)");
    expect(text).not.toContain("새로 실패");
  });

  it("tallies checks and lists what changed between runs", () => {
    const good = run("bro got chopped after that haircut", koReply(), CHOPPED);
    const badBody = koReply();
    badBody.renderings.meme.text = "머리 자르고 폼 미쳤음";
    const bad = run("bro got chopped after that haircut", badBody, CHOPPED);

    const before = scoreRun([bad]);
    const after = scoreRun([good]);
    expect(before.byCheck.avoid).toEqual({ passed: 0, total: 1 });
    expect(after.passed).toBe(after.total);
    expect(before.meaning).toEqual({ passed: 1, total: 3 });
    const text = formatComparison(before, after);
    expect(text).toContain("| 뜻 뒤집힘·직역·금지 표현 없음 | 0/1 | 1/1 |");
    expect(text).toContain("| bro got chopped after that haircut | 뜻 유지(밈), 뜻 뒤집힘·직역·금지 표현 없음 |  |");
  });
});

describe("scripts/samples.json", () => {
  const set = samples as Sample[];

  it("has unique sentences with known check keys and valid patterns", () => {
    expect(new Set(set.map((s) => s.text)).size).toBe(set.length);
    for (const s of set) {
      expect(["en", "ko"]).toContain(s.lang);
      for (const [key, value] of Object.entries(s.checks ?? {})) {
        expect(CHECK_KEYS, `${s.text}: ${key}`).toContain(key);
        if (Array.isArray(value)) {
          for (const p of value) {
            expect(typeof p).toBe("string");
            expect(() => matchesPattern("", p), `${s.text}: ${p}`).not.toThrow();
          }
        }
      }
    }
  });

  it("is detected in the direction its checks expect", () => {
    for (const s of set) {
      expect(detectDirection(s.text), s.text).toBe(s.checks?.direction ?? (s.lang === "en" ? "en-ko" : "ko-en"));
    }
  });
});
