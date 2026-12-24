import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { uncacheTarget } from "../../scripts/uncache-key.ts";
import { type DecodeDeps, handleDecode } from "../handle-decode";
import { inputKeys } from "../keys";
import { PROMPT_VERSION } from "../prompt-version";
import { type Direction, detectDirection, normalizeInput } from "../text";
import { FakeAdapter, koOutput } from "./fixtures";

/** A request to the Worker with a fake model that fails every call and counts them. */
async function decode(text: string, direction: Direction | undefined, model = new FakeAdapter([new Error("model down")])) {
  const deps: DecodeDeps = {
    createAdapter: () => model,
    createFallbackAdapter: () => {
      throw new Error("unexpected backup call");
    },
    verifyTurnstile: async () => ({ ok: true, reason: "ok" }),
    now: () => new Date("2026-10-18T03:00:00Z"),
  };
  const ctx = createExecutionContext();
  const req = new Request("https://zalpha.test/api/decode", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify({ text, turnstileToken: "t", ...(direction && { direction }) }),
  });
  const res = await handleDecode(req, env, ctx, deps);
  await waitOnExecutionContext(ctx);
  return res;
}

beforeEach(async () => {
  const { keys } = await env.CACHE.list();
  await Promise.all(keys.map((k) => env.CACHE.delete(k.name)));
});

describe("uncacheTarget", () => {
  it("builds the Worker's key: r:<prompt version>:<direction>:<hash of the normalized text>", async () => {
    const t = await uncacheTarget("It's giving main character");
    const expected = await inputKeys("en-ko", normalizeInput("It's giving main character"));
    expect(t).toEqual({ text: "It's giving main character", direction: "en-ko", detected: true, ...expected });
    expect(t!.cacheKey).toMatch(new RegExp(`^r:${PROMPT_VERSION}:en-ko:[0-9a-f]{32}$`));
  });

  it("picks the direction the way the site does when none is given", async () => {
    for (const text of ["오늘 vibe 미쳤다", "it's giving 느낌", "ㅋㅋㅋ 레전드", "no cap fr", "💀💀"]) {
      const t = await uncacheTarget(text);
      expect(t!.direction).toBe(detectDirection(text));
      expect(t!.detected).toBe(true);
    }
    expect((await uncacheTarget("오늘 vibe 미쳤다"))!.direction).toBe("ko-en");
    expect((await uncacheTarget("it's giving 느낌"))!.direction).toBe("en-ko");
  });

  it("uses a given direction instead", async () => {
    const t = await uncacheTarget("no cap", "ko-en");
    expect(t).toMatchObject({ direction: "ko-en", detected: false });
    expect(t!.cacheKey).toBe((await inputKeys("ko-en", "no cap")).cacheKey);
    expect(t!.cacheKey).not.toBe((await uncacheTarget("no cap"))!.cacheKey);
  });

  it("shares one key across spellings the Worker merges", async () => {
    const key = (await uncacheTarget("no cap"))!.cacheKey;
    for (const text of ["  no   cap \n", "NO CAP!!!", "'no cap'", "ｎｏ　ｃａｐ", "no cap..."]) {
      expect((await uncacheTarget(text))!.cacheKey).toBe(key);
    }
    expect((await uncacheTarget("ㅋㅋㅋㅋ 미쳤다"))!.cacheKey).toBe((await uncacheTarget("ㅋㅋ 미쳤다"))!.cacheKey);
    expect((await uncacheTarget("  ㅋㅋ\t미쳤다  "))!.text).toBe("ㅋㅋ 미쳤다");
    // Kept apart, as in the Worker: digits and emoticons.
    expect((await uncacheTarget("1000"))!.cacheKey).not.toBe((await uncacheTarget("100"))!.cacheKey);
    expect((await uncacheTarget(":)"))!.cacheKey).not.toBe((await uncacheTarget(":("))!.cacheKey);
  });

  it("refuses text that normalizes to nothing", async () => {
    for (const text of ["", "   ", "\n\t", "!!!", "... ?", "~~~"]) {
      expect(await uncacheTarget(text)).toBeNull();
    }
  });
});

describe("uncacheTarget against the Worker", () => {
  const entry = (casual: string) => {
    const result = koOutput();
    result.renderings.casual.text = casual;
    return { v: 1, result: { direction: "en-ko", ...result }, provider: "anthropic", model: "fake", created_at: "2026-10-18T03:00:00Z" };
  };

  it.each<[string, string, Direction | undefined]>([
    ["auto-detected English", "  It's   GIVING main character!!  ", undefined],
    ["auto-detected Korean", "오늘   vibe 미쳤다ㅋㅋㅋㅋ", undefined],
    ["a flipped toggle", "no cap", "ko-en"],
  ])("finds the entry the Worker serves (%s)", async (_, sentence, direction) => {
    const t = (await uncacheTarget(sentence, direction))!;
    await env.CACHE.put(t.cacheKey, JSON.stringify(entry("지울 번역")));

    const unused = new FakeAdapter([new Error("model down")]);
    const hit = await decode(sentence, direction, unused);
    expect(hit.headers.get("x-cache")).toBe("HIT");
    expect(((await hit.json()) as any).renderings.casual.text).toBe("지울 번역");
    expect(unused.calls).toBe(0);

    // What scripts/uncache.mjs does with wrangler: after the delete the Worker asks the model again.
    await env.CACHE.delete(t.cacheKey);
    const asked = new FakeAdapter([new Error("model down")]);
    const miss = await decode(sentence, direction, asked);
    expect(miss.headers.get("x-cache")).not.toBe("HIT");
    expect(asked.calls).toBeGreaterThan(0);
  });
});
