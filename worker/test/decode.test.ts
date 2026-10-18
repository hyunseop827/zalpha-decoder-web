import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type DecodeDeps, handleDecode } from "../handle-decode";
import { inputKeys } from "../keys";
import { ProviderError } from "../providers";
import { POPULAR_KEY, rebuildPopular } from "../popular";
import { normalizeInput } from "../text";
import { FakeAdapter, koOutput } from "./fixtures";

const NOW = new Date("2026-10-18T03:00:00Z");

function deps(adapter: FakeAdapter, human = true): DecodeDeps {
  return {
    createAdapter: () => adapter,
    verifyTurnstile: async () => ({ ok: human, reason: human ? "ok" : "missing" }),
    now: () => NOW,
  };
}

async function decode(body: unknown, d: DecodeDeps, headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const req = new Request("https://zalpha.test/api/decode", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await handleDecode(req, env, ctx, d);
  await waitOnExecutionContext(ctx);
  return res;
}

async function counts() {
  const total = await env.DB.prepare("SELECT key, total, listable FROM term_counts").all();
  const daily = await env.DB.prepare("SELECT day, key, n FROM daily_counts").all();
  return { total: total.results, daily: daily.results };
}

beforeEach(async () => {
  const { keys } = await env.CACHE.list();
  await Promise.all(keys.map((k) => env.CACHE.delete(k.name)));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM term_counts"),
    env.DB.prepare("DELETE FROM daily_counts"),
    env.DB.prepare("DELETE FROM rate_limits"),
  ]);
});

describe("POST /api/decode", () => {
  it("calls the model on a miss, then serves the cache with zero model calls", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    const first = await decode({ text: "It's giving main character energy", turnstileToken: "t" }, deps(adapter));
    expect(first.status).toBe(200);
    expect(first.headers.get("x-cache")).toBe("MISS");
    const body = (await first.json()) as Record<string, any>;
    expect(body.direction).toBe("en-ko");
    expect(body.renderings.meme.exact_match).toBe(true);
    expect(body.cached).toBe(false);

    // Different spelling, same normalized key.
    const second = await decode({ text: "its giving main character energy!!", turnstileToken: "t" }, deps(adapter));
    expect(second.headers.get("x-cache")).toBe("HIT");
    expect(((await second.json()) as Record<string, any>).cached).toBe(true);
    expect(adapter.calls).toBe(1);

    const c = await counts();
    expect(c.total).toEqual([expect.objectContaining({ total: 2, listable: 1 })]);
    expect(c.daily).toEqual([expect.objectContaining({ day: "2026-10-18", n: 2 })]);
  });

  it("serves a hit without a valid token but does not count it", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    await decode({ text: "no cap", turnstileToken: "t" }, deps(adapter));
    const hit = await decode({ text: "no cap" }, deps(adapter, false));
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-cache")).toBe("HIT");
    expect((await counts()).total).toEqual([expect.objectContaining({ total: 1 })]);
  });

  it("requires Turnstile on a miss", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    const res = await decode({ text: "no cap" }, deps(adapter, false));
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error.code).toBe("turnstile_failed");
    expect(adapter.calls).toBe(0);
  });

  it("enforces the daily limit per IP hash (DAILY_LIMIT=3 in tests)", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    for (const text of ["a one", "a two", "a three"]) {
      expect((await decode({ text, turnstileToken: "t" }, deps(adapter))).status).toBe(200);
    }
    const blocked = await decode({ text: "a four", turnstileToken: "t" }, deps(adapter));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe(String(21 * 3600));
    // Another IP is unaffected, and cache hits never count against the limit.
    expect((await decode({ text: "a four", turnstileToken: "t" }, deps(adapter), { "cf-connecting-ip": "198.51.100.1" })).status).toBe(200);
    expect((await decode({ text: "a one", turnstileToken: "t" }, deps(adapter))).status).toBe(200);
    const rows = await env.DB.prepare("SELECT ip_hash FROM rate_limits").all<{ ip_hash: string }>();
    expect(rows.results.every((r) => /^[0-9a-f]{32}$/.test(r.ip_hash))).toBe(true);
  });

  it("retries once on an invalid reply, then succeeds", async () => {
    const bad = koOutput();
    bad.renderings.formal.text = "This is English.";
    const adapter = new FakeAdapter([bad, koOutput()]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(200);
    expect(adapter.calls).toBe(2);
  });

  it("returns 502 after two invalid replies and caches nothing", async () => {
    const adapter = new FakeAdapter(["not json at all"]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(502);
    expect(adapter.calls).toBe(2);
    const { cacheKey } = await inputKeys("en-ko", normalizeInput("it's giving"));
    expect(await env.CACHE.get(cacheKey)).toBeNull();
    expect((await counts()).total).toEqual([]);
  });

  it("does not retry when the free quota is used up", async () => {
    const adapter = new FakeAdapter([new ProviderError("4006: daily free allocation", "quota")]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("quota_exhausted");
    expect(adapter.calls).toBe(1);
  });

  it("honors an explicit direction and keys the cache by it", async () => {
    const enOut = koOutput();
    enOut.renderings = {
      formal: { text: "I am most profoundly irritated.", why: "Over-formal take on the annoyance." },
      casual: { text: "This is so annoying.", why: "Plain everyday wording." },
      meme: { text: "I'm lowkey tilted", why: "Close slang for playful annoyance.", exact_match: false },
    };
    enOut.terms = [{ term: "킹받네", meaning: "A playful way to say something is super annoying.", origin: "" }];
    const adapter = new FakeAdapter([enOut]);
    const res = await decode({ text: "킹받네", direction: "ko-en", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).direction).toBe("ko-en");
  });

  it.each([
    [{ text: "" }, 400],
    [{ text: "x".repeat(201) }, 400],
    [{ text: "hi", direction: "ja-ko" }, 400],
    ["{not json", 400],
  ])("rejects bad input %#", async (body, status) => {
    expect((await decode(body, deps(new FakeAdapter([koOutput()])))).status).toBe(status);
  });

  it("rejects other origins when ALLOWED_ORIGINS is set", async () => {
    const ctx = createExecutionContext();
    const req = new Request("https://zalpha.test/api/decode", {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: JSON.stringify({ text: "hi" }),
    });
    const res = await handleDecode(req, { ...env, ALLOWED_ORIGINS: "https://zalphadecoder.com" }, ctx, deps(new FakeAdapter([])));
    expect(res.status).toBe(403);
  });

  it("marks inputs with caution or contact info as unlistable", async () => {
    const cautious = koOutput();
    cautious.caution = "원문의 욕설을 순화했다.";
    await decode({ text: "rude words", turnstileToken: "t" }, deps(new FakeAdapter([cautious])));
    await decode({ text: "text me 010-1234-5678", turnstileToken: "t" }, deps(new FakeAdapter([koOutput()])));
    const rows = (await counts()).total as { listable: number }[];
    expect(rows.map((r) => r.listable)).toEqual([0, 0]);
  });
});

describe("popular cron", () => {
  it("ranks the last 7 days, skips unlistable and rare entries, and clears old IP rows", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    let ip = 0;
    const hit = (text: string, n: number) =>
      Promise.all(
        Array.from({ length: n }, () =>
          decode({ text, turnstileToken: "t" }, deps(adapter), { "cf-connecting-ip": `10.0.0.${++ip}` }),
        ),
      );
    await hit("no cap", 1);
    await hit("no cap", 3); // 4 total
    await hit("it's giving", 2);
    await hit("only once", 1); // below POPULAR_MIN_COUNT=2
    await env.DB.prepare("UPDATE term_counts SET listable = 0 WHERE display = 'it''s giving'").run();
    await env.DB.prepare("INSERT INTO daily_counts (day, key, n) SELECT '2026-10-01', key, 99 FROM term_counts WHERE display = 'only once'").run();
    await env.DB.prepare("INSERT INTO rate_limits (day, ip_hash, n) VALUES ('2026-10-17', 'old', 5)").run();

    const payload = await rebuildPopular(env, NOW);
    expect(payload.items).toEqual([{ text: "no cap", direction: "en-ko", count: 4 }]);
    expect(JSON.parse((await env.CACHE.get(POPULAR_KEY))!)).toEqual(payload);

    const ipRows = await env.DB.prepare("SELECT DISTINCT day FROM rate_limits").all<{ day: string }>();
    expect(ipRows.results.map((r) => r.day)).toEqual(["2026-10-18"]);
  });
});
