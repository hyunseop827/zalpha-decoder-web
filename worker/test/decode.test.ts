import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type DecodeDeps, handleDecode } from "../handle-decode";
import { inputKeys } from "../keys";
import { parseLimit } from "../limits";
import { type ModelAdapter, ProviderError, primaryProvider } from "../providers";
import { POPULAR_KEY, cleanupExpired, handlePopular, logUsage, rebuildPopular, runCron } from "../popular";
import { normalizeInput } from "../text";
import { verifyTurnstile } from "../turnstile";
import { FakeAdapter, code, koOutput, koOutputWithTerms, logged } from "./fixtures";

const NOW = new Date("2026-10-18T03:00:00Z"); // KST 2026-10-18 12:00
const IP = "203.0.113.7";

/** Fake models only: `primary` stands in for MODEL_PROVIDER. Without `backup`, creating the backup model fails the test. */
function deps(primary: ModelAdapter, human = true, at = NOW, backup?: ModelAdapter): DecodeDeps {
  return {
    createAdapter: (vars, provider) => {
      if (provider === primaryProvider(vars)) return primary;
      if (!backup) throw new Error("unexpected backup model");
      return backup;
    },
    verifyTurnstile: async () => ({ ok: human, reason: human ? "ok" : "missing" }),
    now: () => at,
  };
}

async function decode(body: unknown, d: DecodeDeps, headers: Record<string, string> = {}, vars: Partial<Env> = {}) {
  const ctx = createExecutionContext();
  const req = new Request("https://zalpha.test/api/decode", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": IP, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await handleDecode(req, { ...env, ...vars }, ctx, d);
  await waitOnExecutionContext(ctx);
  return res;
}

/** A miss from `ip` whose model reply lists `terms`. */
function say(text: string, terms: string[], ip = IP, at = NOW, vars: Partial<Env> = {}) {
  const adapter = new FakeAdapter([koOutputWithTerms(...terms)]);
  return decode({ text, turnstileToken: "t" }, deps(adapter, true, at), { "cf-connecting-ip": ip }, vars);
}

/** A request for already-cached text from `ip` (the adapter must never run). */
function again(text: string, ip = IP, at = NOW) {
  return decode({ text, turnstileToken: "t" }, deps(new FakeAdapter([new Error("unexpected model call")]), true, at), {
    "cf-connecting-ip": ip,
  });
}

async function expressions() {
  const counts = await env.DB.prepare(
    "SELECT display, direction, total, listable FROM expression_counts ORDER BY first_seen, display",
  ).all();
  const monthly = await env.DB.prepare(
    "SELECT m.month, e.display, m.n FROM expression_monthly m JOIN expression_counts e ON e.key = m.key ORDER BY m.month, e.display",
  ).all();
  return { counts: counts.results, monthly: monthly.results };
}

async function rows(table: string) {
  return (await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()).results;
}

beforeEach(async () => {
  const { keys } = await env.CACHE.list();
  await Promise.all(keys.map((k) => env.CACHE.delete(k.name)));
  await env.DB.batch(
    [
      "rate_limits",
      "expression_counts",
      "expression_daily",
      "expression_monthly",
      "expression_seen",
      "ai_daily",
      "paid_daily",
      "blocked_expressions",
    ].map(
      (t) => env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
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
    const second = await decode({ text: "IT’S GIVING main character energy!!", turnstileToken: "t" }, deps(adapter));
    expect(second.headers.get("x-cache")).toBe("HIT");
    expect(((await second.json()) as Record<string, any>).cached).toBe(true);
    expect(adapter.calls).toBe(1);

    // The expression is counted, once: same person, same Korean day.
    const e = await expressions();
    expect(e.counts).toEqual([{ display: "it's giving", direction: "en-ko", total: 1, listable: 1 }]);
    expect(e.monthly).toEqual([{ month: "2026-10", display: "it's giving", n: 1 }]);
  });

  it("counts a hit from another person only with a valid token", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    const hit = await decode({ text: "it's giving" }, deps(adapter, false), { "cf-connecting-ip": "198.51.100.1" });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-cache")).toBe("HIT");
    expect((await expressions()).counts).toEqual([expect.objectContaining({ total: 1 })]);

    await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter), { "cf-connecting-ip": "198.51.100.1" });
    expect((await expressions()).counts).toEqual([expect.objectContaining({ total: 2 })]);
  });

  it("requires Turnstile on a miss", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    const res = await decode({ text: "no cap" }, deps(adapter, false));
    expect(res.status).toBe(403);
    expect(await code(res)).toBe("turnstile_failed");
    expect(adapter.calls).toBe(0);
  });

  it("tells the owner when the Turnstile secret is missing, on misses and on uncounted hits", async () => {
    await say("no cap fr", ["no cap"]);
    const adapter = new FakeAdapter([new Error("unexpected model call")]);
    const real: DecodeDeps = { ...deps(adapter), verifyTurnstile };
    const noSecret = { TURNSTILE_SECRET_KEY: "" };
    const { value: miss, events } = await logged(() => decode({ text: "something new", turnstileToken: "t" }, real, {}, noSecret));
    expect(miss.status).toBe(403);
    expect(events.find((e) => e.event === "decode")).toMatchObject({
      rejected: "turnstile",
      turnstile: "no_secret",
      msg: expect.stringContaining("TURNSTILE_SECRET_KEY가 없어요"),
    });
    const hit = await logged(() => decode({ text: "no cap fr", turnstileToken: "t" }, real, {}, noSecret));
    expect(hit.value.headers.get("x-cache")).toBe("HIT");
    expect(hit.events.find((e) => e.event === "count")).toMatchObject({
      cache: "hit",
      counted: 0,
      turnstile: "no_secret",
      msg: expect.stringContaining("집계되지 않아요"),
    });
    expect(adapter.calls).toBe(0);
  });

  it("enforces the daily limit per person (DAILY_LIMIT=3 in tests), resetting at Korean midnight", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    for (const text of ["a one", "a two", "a three"]) {
      expect((await decode({ text, turnstileToken: "t" }, deps(adapter))).status).toBe(200);
    }
    const blocked = await decode({ text: "a four", turnstileToken: "t" }, deps(adapter));
    expect(blocked.status).toBe(429);
    expect(await code(blocked)).toBe("daily_limit");
    expect(blocked.headers.get("retry-after")).toBe(String(12 * 3600)); // KST 12:00 → midnight
    // Another IP is unaffected, and cache hits never count against the limit.
    expect((await decode({ text: "a four", turnstileToken: "t" }, deps(adapter), { "cf-connecting-ip": "198.51.100.1" })).status).toBe(200);
    expect((await decode({ text: "a one", turnstileToken: "t" }, deps(adapter))).status).toBe(200);
    const limits = await env.DB.prepare("SELECT day, ip_hash FROM rate_limits").all<{ day: string; ip_hash: string }>();
    expect(limits.results.every((r) => /^[0-9a-f]{32}$/.test(r.ip_hash) && r.day === "2026-10-18")).toBe(true);

    // 23:59 KST is still the same day; 00:00 KST (15:00 UTC) is a new one.
    const late = await decode({ text: "a five", turnstileToken: "t" }, deps(adapter, true, new Date("2026-10-18T14:59:00Z")));
    expect(late.status).toBe(429);
    expect(late.headers.get("retry-after")).toBe("60");
    const nextDay = await decode({ text: "a five", turnstileToken: "t" }, deps(adapter, true, new Date("2026-10-18T15:00:00Z")));
    expect(nextDay.status).toBe(200);
  });

  it("treats an IPv6 /64 as one person", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    const from = (text: string, ip: string) => decode({ text, turnstileToken: "t" }, deps(adapter), { "cf-connecting-ip": ip });
    expect((await from("v6 one", "2001:db8:1:2::a")).status).toBe(200);
    expect((await from("v6 two", "2001:db8:1:2::b")).status).toBe(200);
    expect((await from("v6 three", "2001:0db8:0001:0002:ffff::1")).status).toBe(200);
    expect((await from("v6 four", "2001:db8:1:2:3:4:5:6")).status).toBe(429);
    expect((await from("v6 four", "2001:db8:1:3::1")).status).toBe(200);
  });

  it("pauses new decodes with DAILY_LIMIT=0 but still serves and counts hits", async () => {
    await say("no cap fr", ["no cap"]);
    let turnstileCalls = 0;
    const adapter = new FakeAdapter([koOutput()]);
    const spy: DecodeDeps = {
      ...deps(adapter),
      verifyTurnstile: async () => {
        turnstileCalls++;
        return { ok: true, reason: "ok" };
      },
    };
    const paused = { DAILY_LIMIT: "0" };

    const miss = await decode({ text: "something new", turnstileToken: "t" }, spy, {}, paused);
    expect(miss.status).toBe(503);
    expect(await code(miss)).toBe("new_decodes_paused");
    expect(adapter.calls).toBe(0);
    expect(turnstileCalls).toBe(0);

    const hit = await decode({ text: "no cap fr", turnstileToken: "t" }, spy, { "cf-connecting-ip": "198.51.100.1" }, paused);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-cache")).toBe("HIT");
    expect((await expressions()).counts).toEqual([expect.objectContaining({ display: "no cap", total: 2 })]);
  });

  it("also pauses with GLOBAL_DAILY_LIMIT=0", async () => {
    const adapter = new FakeAdapter([koOutput()]);
    const res = await decode({ text: "no cap", turnstileToken: "t" }, deps(adapter), {}, { GLOBAL_DAILY_LIMIT: "0" });
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("new_decodes_paused");
    expect(adapter.calls).toBe(0);
  });

  it("stops at the global daily model-call cap and resets at UTC midnight", async () => {
    const cap = { GLOBAL_DAILY_LIMIT: "2" };
    const adapter = new FakeAdapter([koOutput()]);
    const run = (text: string, ip: string, at = NOW) =>
      decode({ text, turnstileToken: "t" }, deps(adapter, true, at), { "cf-connecting-ip": ip }, cap);

    expect((await run("g one", IP)).status).toBe(200);
    expect((await run("g two", IP)).status).toBe(200);
    const capped = await run("g three", "198.51.100.1");
    expect(capped.status).toBe(503);
    expect(await code(capped)).toBe("daily_cap_reached");
    expect(capped.headers.get("retry-after")).toBe(String(21 * 3600)); // 03:00 UTC → midnight UTC
    expect(adapter.calls).toBe(2);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 2 }]);
    // The capped request gave its per-person slot back.
    const limits = await env.DB.prepare("SELECT n FROM rate_limits ORDER BY n").all<{ n: number }>();
    expect(limits.results.map((r) => r.n)).toEqual([0, 2]);

    // Cache hits are still served.
    expect((await run("g one", "198.51.100.1")).status).toBe(200);
    expect(adapter.calls).toBe(2);

    // 00:30 UTC next day (09:30 KST): a fresh allocation.
    expect((await run("g three", "198.51.100.1", new Date("2026-10-19T00:30:00Z"))).status).toBe(200);
    expect(adapter.calls).toBe(3);
  });

  it("counts a retry against the cap and skips it when the cap is full", async () => {
    const bad = koOutput();
    bad.renderings.formal.text = "This is English.";
    const adapter = new FakeAdapter([bad, koOutput()]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter), {}, { GLOBAL_DAILY_LIMIT: "1" });
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("daily_cap_reached");
    expect(res.headers.get("retry-after")).toBe(String(21 * 3600));
    expect(adapter.calls).toBe(1);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
  });

  it("retries once on an invalid reply, then succeeds", async () => {
    const bad = koOutput();
    bad.renderings.formal.text = "This is English.";
    const adapter = new FakeAdapter([bad, koOutput()]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(200);
    expect(adapter.calls).toBe(2);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 2 }]);
  });

  it.each(["text me at 010-1234-5678 no cap", "email john@gmail dot com no cap"])(
    "shows contact-like input but never caches or counts it: %s",
    async (text) => {
      const res = await say(text, ["no cap"]);
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).renderings).toBeTruthy();
      const { cacheKey } = await inputKeys("en-ko", normalizeInput(text));
      expect(await env.CACHE.get(cacheKey)).toBeNull();
      expect((await expressions()).counts).toEqual([]);
    },
  );

  it("returns 502 after two invalid replies and caches nothing", async () => {
    const adapter = new FakeAdapter(["not json at all"]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(502);
    expect(adapter.calls).toBe(2);
    const { cacheKey } = await inputKeys("en-ko", normalizeInput("it's giving"));
    expect(await env.CACHE.get(cacheKey)).toBeNull();
    expect((await expressions()).counts).toEqual([]);
  });

  it("returns model_unavailable and gives the slot back when the model is down twice", async () => {
    const adapter = new FakeAdapter([new ProviderError("upstream 500", "unavailable")]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("model_unavailable");
    expect(adapter.calls).toBe(2);
    expect(await personSlots()).toEqual([{ n: 0 }]);
  });

  it("refuses an unknown MODEL_PROVIDER before using anyone's daily slot", async () => {
    await expect(
      decode({ text: "it's giving", turnstileToken: "t" }, deps(unused()), {}, { MODEL_PROVIDER: "openai" }),
    ).rejects.toThrow("Unknown MODEL_PROVIDER");
    expect(await rows("rate_limits")).toEqual([]);
  });

  it("does not retry when the free quota is used up", async () => {
    const adapter = new FakeAdapter([new ProviderError("4006: daily free allocation", "quota")]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter));
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("quota_exhausted");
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
    expect((await expressions()).counts).toEqual([expect.objectContaining({ display: "킹받네", direction: "ko-en" })]);
  });

  it.each([
    [{ text: "" }, 400],
    [{ text: "x".repeat(201) }, 400],
    [{ text: "hi", direction: "ja-ko" }, 400],
    [{ text: "?!..." }, 400],
    ["{not json", 400],
  ])("rejects bad input %#", async (body, status) => {
    expect((await decode(body, deps(new FakeAdapter([koOutput()])))).status).toBe(status);
  });

  it("lets D1's daily limit, hit while reserving a retry, through as a storage limit", async () => {
    const limited = failingReservation("ai_daily", "D1_ERROR: Your account has exceeded D1's free tier daily row write limit.");
    const adapter = new FakeAdapter(["not json", koOutput()]); // the first reply fails, so a retry is reserved
    await expect(
      decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter), {}, { DB: limited } as Partial<Env>),
    ).rejects.toThrow("exceeded D1's free tier daily");
    expect(adapter.calls).toBe(1);
  });

  it("logs another D1 error hit while reserving a retry, and keeps the slot used after a billed reply", async () => {
    const flaky = failingReservation("ai_daily", "D1_ERROR: Network connection lost.");
    const adapter = new FakeAdapter(["not json", koOutput()]);
    const { value: res, events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter), {}, { DB: flaky } as Partial<Env>),
    );
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("model_unavailable");
    expect(adapter.calls).toBe(1);
    expect(events.filter((e) => e.event === "reserve_error")).toEqual([
      expect.objectContaining({
        provider: "workers-ai",
        attempt: 2,
        message: expect.stringContaining("Network connection lost"),
        msg: expect.stringContaining("D1 오류"),
      }),
    ]);
    expect(events.filter((e) => e.event === "decode")).toEqual([expect.objectContaining({ failed: "unavailable" })]);
    expect(await personSlots()).toEqual([{ n: 1 }]); // the first reply was billed
  });

  it("gives the slot back when a D1 error stops the retry after an outage", async () => {
    const flaky = failingReservation("ai_daily", "D1_ERROR: Network connection lost.");
    const adapter = new FakeAdapter([new ProviderError("upstream 500", "unavailable"), koOutput()]);
    const { value: res, events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter), {}, { DB: flaky } as Partial<Env>),
    );
    expect(await code(res)).toBe("model_unavailable");
    expect(adapter.calls).toBe(1);
    expect(events.filter((e) => e.event === "reserve_error")).toHaveLength(1);
    expect(await personSlots()).toEqual([{ n: 0 }]);
  });

  it.each([
    ["a D1 error", "D1_ERROR: Network connection lost."],
    ["D1's daily limit", "D1_ERROR: Your account has exceeded D1's free tier daily row write limit."],
  ])("gives the slot back and lets the error through when %s stops the model's first reservation", async (_, message) => {
    const broken = failingStatements({ "INSERT INTO ai_daily": message });
    const adapter = new FakeAdapter([koOutput()]);
    const { events } = await logged(() =>
      expect(
        decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter), {}, { DB: broken } as Partial<Env>),
      ).rejects.toThrow(message),
    );
    expect(events).toEqual([]); // index.ts logs the error: unhandled, or storage_limit for D1's daily limit
    expect(adapter.calls).toBe(0);
    expect(await rows("ai_daily")).toEqual([]);
    expect(await personSlots()).toEqual([{ n: 0 }]);
  });

  it("throws the reservation's error and logs nothing when giving the slot back fails too", async () => {
    const thrown: string[] = [];
    const broken = failingStatements(
      { "INSERT INTO ai_daily": "D1_ERROR: Network connection lost.", "UPDATE rate_limits": "D1_ERROR: internal error" },
      thrown,
    );
    const adapter = new FakeAdapter([koOutput()]);
    const { events } = await logged(() =>
      expect(
        decode({ text: "it's giving", turnstileToken: "t" }, deps(adapter), {}, { DB: broken } as Partial<Env>),
      ).rejects.toThrow("Network connection lost"),
    );
    expect(thrown).toEqual(["D1_ERROR: Network connection lost.", "D1_ERROR: internal error"]);
    expect(events).toEqual([]);
    expect(adapter.calls).toBe(0);
    expect(await personSlots()).toEqual([{ n: 1 }]);
  });

  it("refuses a body over 8KB before parsing it", async () => {
    const adapter = new FakeAdapter([new Error("unexpected model call")]);
    const res = await decode(JSON.stringify({ text: "x", pad: "가".repeat(3000), turnstileToken: "t" }), deps(adapter));
    expect(res.status).toBe(413);
    expect(await code(res)).toBe("payload_too_large");
    expect(adapter.calls).toBe(0);
  });

  it("rejects other origins when ALLOWED_ORIGINS is set, with a line for the owner", async () => {
    const ctx = createExecutionContext();
    const req = new Request("https://zalpha.test/api/decode", {
      method: "POST",
      headers: { origin: "https://evil.example:8443" },
      body: JSON.stringify({ text: "hi" }),
    });
    const { value: res, events } = await logged(() =>
      handleDecode(req, { ...env, ALLOWED_ORIGINS: "https://example.com" }, ctx, deps(new FakeAdapter([]))),
    );
    expect(res.status).toBe(403);
    expect(await code(res)).toBe("forbidden_origin");
    expect(events).toEqual([
      {
        event: "decode",
        rejected: "forbidden_origin",
        origin: "evil.example",
        msg: expect.stringContaining("ALLOWED_ORIGINS에 넣고 배포하세요"),
      },
    ]);
  });
});

const unused = () => new FakeAdapter([new Error("unexpected model call")]);
const fill = (table: "ai_daily" | "paid_daily", day: string, n: number) =>
  env.DB.prepare(`INSERT INTO ${table} (day, n) VALUES (?1, ?2)`).bind(day, n).run();
const fillFreeCap = () => fill("ai_daily", "2026-10-18", 100); // GLOBAL_DAILY_LIMIT=100 in tests
const cachedEntry = async (text: string) =>
  env.CACHE.get<Record<string, unknown>>((await inputKeys("en-ko", normalizeInput(text))).cacheKey, "json");
const personSlots = async () => (await env.DB.prepare("SELECT n FROM rate_limits").all<{ n: number }>()).results;

/** env.DB, except that every reservation in `table` after the first (the retry's) throws `message`. */
function failingReservation(table: "ai_daily" | "paid_daily", message: string): D1Database {
  let reservations = 0;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop !== "prepare") return Reflect.get(target, prop);
      return (sql: string) => {
        if (sql.includes(`INSERT INTO ${table}`) && ++reservations > 1) throw new Error(message);
        return target.prepare(sql);
      };
    },
  });
}

/** env.DB, except that a statement containing one of the keys of `failures` throws that key's message, noted in `thrown`. */
function failingStatements(failures: Record<string, string>, thrown: string[] = []): D1Database {
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop !== "prepare") return Reflect.get(target, prop);
      return (sql: string) => {
        const message = Object.entries(failures).find(([part]) => sql.includes(part))?.[1];
        if (message) {
          thrown.push(message);
          throw new Error(message);
        }
        return target.prepare(sql);
      };
    },
  });
}

describe("paid overflow", () => {
  // Fake key: the fallback adapter is always a FakeAdapter, never the real Anthropic client.
  const PAID = { MODEL_FALLBACK: "anthropic", ANTHROPIC_API_KEY: "test-key-not-real", PAID_DAILY_LIMIT: "5" } as Partial<Env>;
  const IP2 = "198.51.100.1";
  const haiku = (replies: unknown[]) => new FakeAdapter(replies, "anthropic", "fake-haiku");

  it("answers with the paid model when the free cap is full, caches it as paid, and serves hits with no model", async () => {
    await fillFreeCap();
    const free = unused();
    const paid = haiku([koOutput()]);
    const { value: res, events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(free, true, NOW, paid), {}, PAID),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-cache")).toBe("MISS");
    expect(free.calls).toBe(0);
    expect(paid.calls).toBe(1);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 100 }]);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(await cachedEntry("it's giving")).toEqual(
      expect.objectContaining({ provider: "anthropic", model: "fake-haiku", result: expect.objectContaining(koOutput()) }),
    );
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ cache: "miss", provider: "anthropic", model: "fake-haiku", fallback: "free_cap" }),
    ]);
    expect(events.filter((e) => e.event === "model_call")).toEqual([
      expect.objectContaining({ provider: "anthropic", fallback: "free_cap", ok: true }),
    ]);
    // Counted like any other miss.
    expect((await expressions()).counts).toEqual([expect.objectContaining({ display: "it's giving", total: 1 })]);

    // Both caps full now: a hit still never calls either model.
    await env.DB.prepare("UPDATE paid_daily SET n = 5").run();
    const free2 = unused();
    const paid2 = haiku([new Error("unexpected model call")]);
    const hit = await decode({ text: "it's giving", turnstileToken: "t" }, deps(free2, true, NOW, paid2), {}, PAID);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-cache")).toBe("HIT");
    expect(free2.calls + paid2.calls).toBe(0);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 5 }]);
  });

  it.each([
    ["free_quota", "the free quota is used up", [new ProviderError("4006: daily free allocation", "quota")], {}, 1],
    ["free_failed", "two free replies are invalid", ["not json at all"], {}, 2],
    ["free_failed", "the free model is down twice", [new ProviderError("upstream 500", "unavailable")], {}, 2],
    ["free_failed", "the free model is busy twice", [new ProviderError("3040: capacity", "rate_limited")], {}, 2],
    ["free_cap", "the free cap blocks the retry", ["not json at all"], { GLOBAL_DAILY_LIMIT: "1" }, 1],
  ] as const)("falls back (%s) when %s", async (reason, _, freeReplies, vars, freeCalls) => {
    const free = new FakeAdapter([...freeReplies]);
    const paid = haiku([koOutput()]);
    const { value: res, events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(free, true, NOW, paid), {}, { ...PAID, ...vars }),
    );
    expect(res.status).toBe(200);
    expect(free.calls).toBe(freeCalls);
    expect(paid.calls).toBe(1);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: freeCalls }]);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(await cachedEntry("it's giving")).toEqual(expect.objectContaining({ provider: "anthropic", model: "fake-haiku" }));
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ provider: "anthropic", model: "fake-haiku", fallback: reason }),
    ]);
  });

  it("caches the free model's answer with no paid call when it succeeds", async () => {
    const free = new FakeAdapter([koOutput()]);
    const paid = haiku([koOutput()]);
    const { value: res, events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(free, true, NOW, paid), {}, PAID),
    );
    expect(res.status).toBe(200);
    expect(paid.calls).toBe(0);
    expect(await rows("paid_daily")).toEqual([]);
    expect(await cachedEntry("it's giving")).toEqual(expect.objectContaining({ provider: "workers-ai", model: "fake-model" }));
    const [line] = events.filter((e) => e.event === "decode");
    expect(line).toEqual(expect.objectContaining({ provider: "workers-ai" }));
    expect(line).not.toHaveProperty("fallback");
  });

  it.each([
    ["off", { MODEL_FALLBACK: "" }],
    ["off", { MODEL_FALLBACK: "openai" }],
    ["no_key", { ANTHROPIC_API_KEY: "" }],
    ["limit_0", { PAID_DAILY_LIMIT: "0" }],
    ["limit_0", { PAID_DAILY_LIMIT: "" }], // empty or invalid reads as 0: paid calls cost money
  ] as const)("never calls the paid model when it is %s (%o)", async (why, off) => {
    const vars = { ...PAID, ...off } as Partial<Env>;
    const paid = haiku([koOutput()]);

    await fillFreeCap();
    const { value: capped, events } = await logged(() =>
      decode({ text: "g one", turnstileToken: "t" }, deps(unused(), true, NOW, paid), {}, vars),
    );
    expect(capped.status).toBe(503);
    expect(await code(capped)).toBe("daily_cap_reached");
    expect(capped.headers.get("retry-after")).toBe(String(21 * 3600)); // only the free cap, UTC midnight
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ rejected: "daily_cap", paid: why }),
    ]);

    await env.DB.prepare("DELETE FROM ai_daily").run();
    const quota = new FakeAdapter([new ProviderError("4006: daily free allocation", "quota")]);
    const res = await decode({ text: "g two", turnstileToken: "t" }, deps(quota, true, NOW, paid), {}, vars);
    expect(await code(res)).toBe("quota_exhausted");

    const invalid = new FakeAdapter(["not json"]);
    const failing = await decode({ text: "g three", turnstileToken: "t" }, deps(invalid, true, NOW, paid), {}, vars);
    expect(failing.status).toBe(502);
    expect(paid.calls).toBe(0);
    expect(await rows("paid_daily")).toEqual([]);
  });

  // The order in docs/MODELS.md: off, not_limit, no_key, limit_0, daily_cap.
  it.each([
    ["off", { MODEL_FALLBACK: "", MODEL_FALLBACK_ON: "limits", ANTHROPIC_API_KEY: "", PAID_DAILY_LIMIT: "0" }],
    ["not_limit", { MODEL_FALLBACK_ON: "limits", ANTHROPIC_API_KEY: "", PAID_DAILY_LIMIT: "0" }],
    ["no_key", { ANTHROPIC_API_KEY: "", PAID_DAILY_LIMIT: "0" }],
  ] as const)("logs %s first when more than one reason keeps the paid model away", async (why, off) => {
    const free = new FakeAdapter([new ProviderError("upstream 500", "unavailable")]);
    const { events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(free), {}, { ...PAID, ...off } as Partial<Env>),
    );
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ failed: "unavailable", paid: why }),
    ]);
  });

  it("returns daily_cap_reached once the paid cap is full too, with retry-after at the first reset", async () => {
    await fillFreeCap();
    await fill("paid_daily", "2026-10-18", 5);
    const paid = haiku([koOutput()]);
    const { value: res, events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(unused(), true, NOW, paid), {}, PAID),
    );
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("daily_cap_reached");
    // KST 12:00: the paid cap reopens at Korean midnight (12h), before the free one (UTC midnight, 21h).
    expect(res.headers.get("retry-after")).toBe(String(12 * 3600));
    expect(paid.calls).toBe(0);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ rejected: "daily_cap", paid: "daily_cap" }),
    ]);
    // No model was called, so the person's slot is given back.
    expect(await personSlots()).toEqual([{ n: 0 }]);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 5 }]);

    // 05:00 KST: today's paid cap is full, and the free cap reopens first (09:00 KST, in 4h).
    const early = new Date("2026-10-18T20:00:00Z");
    await fill("paid_daily", "2026-10-19", 5);
    const res2 = await decode({ text: "no cap", turnstileToken: "t" }, deps(unused(), true, early, paid), {}, PAID);
    expect(await code(res2)).toBe("daily_cap_reached");
    expect(res2.headers.get("retry-after")).toBe(String(4 * 3600));

    // Free quota used up + paid cap full: also daily_cap_reached.
    await env.DB.prepare("DELETE FROM ai_daily").run();
    const quota = new FakeAdapter([new ProviderError("4006: daily free allocation", "quota")]);
    const res3 = await decode({ text: "lowkey", turnstileToken: "t" }, deps(quota, true, NOW, paid), {}, PAID);
    expect(await code(res3)).toBe("daily_cap_reached");
    expect(res3.headers.get("retry-after")).toBe(String(12 * 3600));

    // The free model failing on this input isn't a cap problem: it is still open, so decode_failed.
    const invalid = new FakeAdapter(["not json"]);
    const other = { "cf-connecting-ip": IP2 };
    const res4 = await decode({ text: "bet", turnstileToken: "t" }, deps(invalid, true, NOW, paid), other, PAID);
    expect(res4.status).toBe(502);
    expect(await code(res4)).toBe("decode_failed");
    expect(paid.calls).toBe(0);
  });

  it("retries the paid model only when a second paid slot is left", async () => {
    await fillFreeCap();
    const bad = koOutput();
    bad.renderings.formal.text = "This is English.";

    const paid = haiku([bad, koOutput()]);
    const ok = await decode({ text: "it's giving", turnstileToken: "t" }, deps(unused(), true, NOW, paid), {}, {
      ...PAID,
      PAID_DAILY_LIMIT: "2",
    });
    expect(ok.status).toBe(200);
    expect(paid.calls).toBe(2);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 2 }]);

    const paid2 = haiku([bad, koOutput()]);
    const capped = await decode({ text: "no cap", turnstileToken: "t" }, deps(unused(), true, NOW, paid2), {}, {
      ...PAID,
      PAID_DAILY_LIMIT: "3",
    });
    expect(await code(capped)).toBe("daily_cap_reached");
    expect(capped.headers.get("retry-after")).toBe(String(12 * 3600));
    expect(paid2.calls).toBe(1);
    // The paid model's one reply was billed and unusable, so neither request gave the slot back.
    expect(await personSlots()).toEqual([{ n: 2 }]);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 3 }]);
    expect(await cachedEntry("no cap")).toBeNull();
  });

  it("returns decode_failed when the paid model fails on this input too", async () => {
    await fillFreeCap();
    const invalid = haiku(["not json"]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(unused(), true, NOW, invalid), {}, PAID);
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("decode_failed");
    expect(invalid.calls).toBe(2);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 2 }]);
    // The paid model replied to this input, so the person's slot is used.
    expect(await personSlots()).toEqual([{ n: 1 }]);
    expect(await cachedEntry("it's giving")).toBeNull();
  });

  // A rejected key, an outage or a 429 says nothing about the input: the answer is the one the
  // free side alone gives (as before the overflow), not "rephrase it". The person's slot is given
  // back unless a model replied to this input and the reply was unusable.
  // A rejected key or a Claude 429 isn't retried: it would fail the same way and use a second paid slot.
  const keyRejected = new ProviderError("401 invalid x-api-key", "config");
  const paidBusy = new ProviderError("429 rate limited", "rate_limited", { noRetry: true, retryAfter: 20 });
  const paidDown = new ProviderError("529 overloaded", "unavailable");
  it.each([
    ["free cap full", "paid key rejected", [], keyRejected, 1, "daily_cap_reached", true],
    ["free cap full", "paid model busy", [], paidBusy, 1, "daily_cap_reached", true],
    ["free quota used up", "paid model down", [new ProviderError("4006: daily free allocation", "quota")], paidDown, 2, "quota_exhausted", true],
    ["free quota used up", "paid key rejected", [new ProviderError("4006: daily free allocation", "quota")], keyRejected, 1, "quota_exhausted", true],
    ["free model busy twice", "paid model down", [new ProviderError("3040: capacity", "rate_limited")], paidDown, 2, "model_busy", true],
    ["free model down twice", "paid key rejected", [new ProviderError("upstream 500", "unavailable")], keyRejected, 1, "model_unavailable", true],
    ["free replies invalid twice", "paid model down", ["not json"], paidDown, 2, "decode_failed", false],
  ] as const)("returns the free side's answer when %s and the %s", async (_, __, freeReplies, paidError, paidCalls, expected, refunded) => {
    if (!freeReplies.length) await fillFreeCap();
    const free = freeReplies.length ? new FakeAdapter([...freeReplies]) : unused();
    const paid = haiku([paidError]);
    const { value: res, events } = await logged(() =>
      decode({ text: "it's giving", turnstileToken: "t" }, deps(free, true, NOW, paid), {}, PAID),
    );
    expect(await code(res)).toBe(expected);
    if (expected === "daily_cap_reached") {
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe(String(21 * 3600)); // the free cap, UTC midnight
    }
    // Workers AI says nothing about when to come back.
    if (expected === "model_busy") expect(res.headers.get("retry-after")).toBeNull();
    expect(paid.calls).toBe(paidCalls); // the paid cap still had room for a retry
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: paidCalls }]);
    expect(await personSlots()).toEqual([{ n: refunded ? 0 : 1 }]);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ cache: "miss", fallback_failed: paidError.kind }),
    ]);
    expect(await cachedEntry("it's giving")).toBeNull();
  });

  // A D1 error at the paid model's first reservation goes up as it is (500 internal: how a missing
  // paid_daily table shows). The person's slot follows the same rule as above.
  it.each([
    ["gives the slot back", "the free cap is full", [], 0],
    ["gives the slot back", "the free model is down twice", [new ProviderError("upstream 500", "unavailable")], 0],
    ["keeps the slot used", "two free replies are invalid", ["not json at all"], 1],
  ] as const)("%s when %s and a D1 error stops the paid model's first reservation", async (_, __, freeReplies, slot) => {
    if (!freeReplies.length) await fillFreeCap();
    const broken = failingStatements({ "INSERT INTO paid_daily": "D1_ERROR: no such table: paid_daily: SQLITE_ERROR" });
    const free = freeReplies.length ? new FakeAdapter([...freeReplies]) : unused();
    const paid = haiku([koOutput()]);
    await expect(
      decode({ text: "it's giving", turnstileToken: "t" }, deps(free, true, NOW, paid), {}, { ...PAID, DB: broken } as Partial<Env>),
    ).rejects.toThrow("no such table: paid_daily");
    expect(paid.calls).toBe(0);
    expect(await rows("paid_daily")).toEqual([]);
    expect(await personSlots()).toEqual([{ n: slot }]);
  });

  it("answers refused when the paid model declines this input twice", async () => {
    await fillFreeCap();
    const paid = haiku([new ProviderError("refusal", "bad_reply", { refusal: true, feedback: "context" })]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(unused(), true, NOW, paid), {}, PAID);
    expect(res.status).toBe(422);
    expect(await code(res)).toBe("refused");
    expect(paid.calls).toBe(2);
  });

  it("counts paid calls per Korean day", async () => {
    await fillFreeCap(); // UTC 2026-10-18 stays full until 09:00 KST on 10-19
    const vars = { ...PAID, PAID_DAILY_LIMIT: "1" } as Partial<Env>;
    const at = (iso: string, text: string, paid: FakeAdapter) =>
      decode({ text, turnstileToken: "t" }, deps(unused(), true, new Date(iso), paid), {}, vars);

    const paid = haiku([koOutput()]);
    expect((await at("2026-10-18T14:00:00Z", "p one", paid)).status).toBe(200); // 23:00 KST
    const late = await at("2026-10-18T14:30:00Z", "p two", paid); // 23:30 KST
    expect(await code(late)).toBe("daily_cap_reached");
    expect(late.headers.get("retry-after")).toBe(String(30 * 60)); // Korean midnight comes first
    expect((await at("2026-10-18T15:00:00Z", "p two", paid)).status).toBe(200); // 00:00 KST, same UTC day
    expect(paid.calls).toBe(2);
    expect(await rows("paid_daily")).toEqual([
      { day: "2026-10-18", n: 1 },
      { day: "2026-10-19", n: 1 },
    ]);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 100 }]);
  });

});

// MODEL_PROVIDER=anthropic: Claude calls count against PAID_DAILY_LIMIT (paid_daily, KST day) and
// the free model's against GLOBAL_DAILY_LIMIT (ai_daily, UTC day), whichever answers first.
const FIRST = {
  MODEL_PROVIDER: "anthropic",
  MODEL_FALLBACK: "workers-ai",
  ANTHROPIC_API_KEY: "test-key-not-real",
  PAID_DAILY_LIMIT: "5",
} as Partial<Env>;
const claude = (replies: unknown[]) => new FakeAdapter(replies, "anthropic", "fake-claude");
/** A `send` that decodes a new sentence under `settings` and catches the log lines. */
const sender =
  (settings: Partial<Env>) =>
  (text: string, primary: ModelAdapter, backup: FakeAdapter, vars: Partial<Env> = {}) =>
    logged(() => decode({ text, turnstileToken: "t" }, deps(primary, true, NOW, backup), {}, { ...settings, ...vars }));

describe("Anthropic first, Workers AI as the backup", () => {
  // What the Anthropic adapter throws on a refusal: billed, and retried once with the site's context.
  const refusal = (usage?: { input_tokens: number; output_tokens: number }) =>
    new ProviderError("refusal", "bad_reply", { refusal: true, feedback: "context", usage });
  const NO_KEY = { ANTHROPIC_API_KEY: "" } as Partial<Env>;
  const send = sender(FIRST);

  it("answers with Claude, counts it per Korean day under the paid cap, and leaves the free cap alone", async () => {
    const primary = claude([koOutput()]);
    const { value: res, events } = await send("it's giving", primary, unused());
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(1);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(await rows("ai_daily")).toEqual([]);
    expect(await cachedEntry("it's giving")).toEqual(expect.objectContaining({ provider: "anthropic", model: "fake-claude" }));
    const [line] = events.filter((e) => e.event === "decode");
    expect(line).toEqual(expect.objectContaining({ provider: "anthropic", model: "fake-claude" }));
    expect(line).not.toHaveProperty("fallback");
  });

  it("lets the free model answer (paid_cap) once the Claude cap is full, without storing its answer", async () => {
    await fill("paid_daily", "2026-10-18", 5);
    const backup = new FakeAdapter([koOutput()]);
    const { value: res, events } = await send("it's giving", unused(), backup);
    expect(res.status).toBe(200);
    expect(backup.calls).toBe(1);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 5 }]);
    // Not cached: once the cap reopens, the same sentence gets Claude.
    expect(await cachedEntry("it's giving")).toBeNull();
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ provider: "workers-ai", fallback: "paid_cap", stored: false }),
    ]);
    // Counted like any other miss.
    expect((await expressions()).counts).toEqual([expect.objectContaining({ display: "it's giving", total: 1 })]);
  });

  it("shows Claude's billed attempts in debug meta when the free model answers", async () => {
    const { value: res } = await send("it's giving", claude(["not json"]), new FakeAdapter([koOutput()]), {
      DEBUG_META: "1",
    });
    const meta = ((await res.json()) as any).meta;
    expect(meta).toEqual(
      expect.objectContaining({
        provider: "workers-ai",
        fallback: "paid_failed",
        primary: { provider: "anthropic", model: "fake-claude", usage: [expect.anything(), expect.anything()] },
      }),
    );
  });

  it.each([
    ["Claude is down twice", [new ProviderError("529 overloaded", "unavailable")], 2],
    ["Claude's key is rejected (no retry)", [new ProviderError("401 invalid x-api-key", "config")], 1],
    ["Claude's replies are invalid twice", ["not json"], 2],
    ["Claude refuses twice", [refusal()], 2],
  ] as const)("lets the free model answer (paid_failed) when %s (MODEL_FALLBACK_ON any)", async (_, replies, calls) => {
    const primary = claude([...replies]);
    const backup = new FakeAdapter([koOutput()]);
    const { value: res, events } = await send("it's giving", primary, backup);
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(calls);
    expect(backup.calls).toBe(1);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: calls }]);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ provider: "workers-ai", fallback: "paid_failed" }),
    ]);
  });

  it("keeps the slot used after refusals, and shows their billed tokens in debug meta", async () => {
    const billed = { input_tokens: 1200, output_tokens: 5 };
    const primary = claude([refusal(billed)]);
    const { value: res } = await send("it's giving", primary, new FakeAdapter([koOutput()]), { DEBUG_META: "1" });
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(2);
    expect(((await res.json()) as any).meta.primary).toEqual({ provider: "anthropic", model: "fake-claude", usage: [billed, billed] });
    expect(await personSlots()).toEqual([{ n: 1 }]); // the refusals were billed

    // No backup: declined twice is final, and the page says so.
    const { value: alone, events } = await send("no cap", claude([refusal()]), unused(), { MODEL_FALLBACK: "" });
    expect(alone.status).toBe(422);
    expect(await code(alone)).toBe("refused");
    expect(events.filter((e) => e.event === "decode")).toEqual([expect.objectContaining({ failed: "bad_reply", refused: true })]);
  });

  it("answers when Claude's retry with context works after a refusal", async () => {
    const primary = claude([refusal(), koOutput()]);
    const { value: res } = await send("it's giving", primary, unused(), { MODEL_FALLBACK: "" });
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(2);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 2 }]);
  });

  // Claude's 429: no second call right away (it would get another 429), the free model answers.
  const claudeBusy = (retryAfter?: number) =>
    new ProviderError("429 rate limited", "rate_limited", { noRetry: true, retryAfter });

  it("goes straight to the free model on a Claude 429, using one paid slot", async () => {
    const primary = claude([claudeBusy(20), koOutput()]);
    const backup = new FakeAdapter([koOutput()]);
    const { value: res, events } = await send("it's giving", primary, backup);
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(1);
    expect(backup.calls).toBe(1);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(events.filter((e) => e.event === "model_call")).toEqual([
      expect.objectContaining({ provider: "anthropic", attempt: 1, error: "rate_limited", retry_after: 20 }),
      expect.objectContaining({ provider: "workers-ai", attempt: 1, ok: true, fallback: "paid_failed" }),
    ]);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ provider: "workers-ai", fallback: "paid_failed", stored: false }),
    ]);
  });

  it("returns model_busy with Claude's retry-after when the free model is down too", async () => {
    const backup = new FakeAdapter([new ProviderError("upstream 500", "unavailable")]);
    const { value: res, events } = await send("it's giving", claude([claudeBusy(20)]), backup);
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("model_busy");
    expect(res.headers.get("retry-after")).toBe("20");
    expect(backup.calls).toBe(2);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 2 }]);
    expect(await personSlots()).toEqual([{ n: 0 }]); // no model replied to this input
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ failed: "rate_limited", fallback: "paid_failed", fallback_failed: "unavailable" }),
    ]);
  });

  it("returns model_busy without retry-after when Claude's 429 didn't say how long", async () => {
    const primary = claude([claudeBusy()]);
    const { value: res } = await send("it's giving", primary, unused(), { MODEL_FALLBACK: "" });
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("model_busy");
    expect(res.headers.get("retry-after")).toBeNull();
    expect(primary.calls).toBe(1);
    expect(await rows("paid_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
  });

  it("lets the free model answer when a D1 error stops Claude's retry, and logs it", async () => {
    const flaky = failingReservation("paid_daily", "D1_ERROR: Network connection lost.");
    const primary = claude(["not json", koOutput()]);
    const backup = new FakeAdapter([koOutput()]);
    const { value: res, events } = await send("it's giving", primary, backup, { DB: flaky } as Partial<Env>);
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(1);
    expect(backup.calls).toBe(1);
    expect(events.filter((e) => e.event === "reserve_error")).toEqual([
      expect.objectContaining({ provider: "anthropic", attempt: 2, msg: expect.stringContaining("D1 오류") }),
    ]);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ provider: "workers-ai", fallback: "paid_failed" }),
    ]);
  });

  it("logs an unexpected error from a model's turn as decode_error, then lets the free model answer", async () => {
    // Stands in for a bug: runDecode can't turn a thrown value with no prototype into a message,
    // so the error escapes it.
    const broken: ModelAdapter = {
      provider: "anthropic",
      model: "fake-claude",
      generate: async () => {
        throw Object.create(null);
      },
    };
    const backup = new FakeAdapter([koOutput()]);
    const { value: res, events } = await send("it's giving", broken, backup);
    expect(res.status).toBe(200);
    expect(backup.calls).toBe(1);
    expect(events.filter((e) => e.event === "decode_error")).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        model: "fake-claude",
        message: expect.stringContaining("TypeError"),
        msg: expect.stringContaining("예상하지 못한 오류"),
      }),
    ]);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ provider: "workers-ai", fallback: "paid_failed" }),
    ]);
  });

  it("skips Claude without a key, tells the owner, and lets the free model answer", async () => {
    const primary = claude([new Error("unexpected model call")]);
    const backup = new FakeAdapter([koOutput()]);
    const { value: res, events } = await send("it's giving", primary, backup, NO_KEY);
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(0);
    expect(await rows("paid_daily")).toEqual([]);
    expect(await rows("ai_daily")).toEqual([{ day: "2026-10-18", n: 1 }]);
    expect(events.filter((e) => e.event === "model_skipped")).toEqual([
      expect.objectContaining({ provider: "anthropic", reason: "no_key", msg: expect.stringContaining("ANTHROPIC_API_KEY") }),
    ]);
    expect(events.filter((e) => e.event === "decode")).toEqual([expect.objectContaining({ fallback: "paid_failed" })]);
  });

  it.each([
    ["Claude is down twice", [new ProviderError("529 overloaded", "unavailable")], {}, 2, { failed: "unavailable" }],
    ["Claude's key is rejected", [new ProviderError("401 invalid x-api-key", "config")], {}, 1, { failed: "config" }],
    ["there is no key", [new Error("unexpected model call")], NO_KEY, 0, { rejected: "config" }],
  ] as const)(
    "returns model_unavailable and gives the slot back when %s and there is no backup",
    async (_, replies, vars, calls, line) => {
      const primary = claude([...replies]);
      const { value: res, events } = await send("it's giving", primary, unused(), { MODEL_FALLBACK: "", ...vars });
      expect(res.status).toBe(503);
      expect(await code(res)).toBe("model_unavailable");
      expect(primary.calls).toBe(calls);
      expect(await personSlots()).toEqual([{ n: 0 }]);
      expect(events.filter((e) => e.event === "decode")).toEqual([expect.objectContaining({ ...line, free: "off" })]);
      expect(await cachedEntry("it's giving")).toBeNull();
    },
  );

  it("keeps the slot used when Claude's first reply was unusable, even if the retry then hit an outage", async () => {
    const primary = claude(["not json", new ProviderError("529 overloaded", "unavailable")]);
    const { value: res } = await send("it's giving", primary, unused(), { MODEL_FALLBACK: "" });
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("model_unavailable");
    expect(primary.calls).toBe(2);
    expect(await personSlots()).toEqual([{ n: 1 }]); // the first reply was billed
  });

  it("returns daily_cap_reached with retry-after at the free reset when the Claude cap is full and the free quota is used up", async () => {
    const early = new Date("2026-10-17T22:00:00Z"); // KST 2026-10-18 07:00: UTC midnight in 2h, Korean midnight in 17h
    await fill("paid_daily", "2026-10-18", 5);
    const backup = new FakeAdapter([new ProviderError("4006: daily free allocation", "quota")]);
    const res = await decode({ text: "it's giving", turnstileToken: "t" }, deps(unused(), true, early, backup), {}, FIRST);
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("daily_cap_reached");
    expect(res.headers.get("retry-after")).toBe(String(2 * 3600));
    expect(await personSlots()).toEqual([{ n: 0 }]);
  });

  it("returns decode_failed and keeps the slot used when both models fail on this input", async () => {
    const { value: res } = await send("it's giving", claude(["not json"]), new FakeAdapter(["not json"]));
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("decode_failed");
    expect(await personSlots()).toEqual([{ n: 1 }]);
  });

  it("pauses new decodes with PAID_DAILY_LIMIT=0 (the primary's cap) but still serves hits", async () => {
    expect((await send("it's giving", claude([koOutput()]), unused())).value.status).toBe(200);
    const primary = claude([koOutput()]);
    const { value: paused } = await send("no cap", primary, unused(), { PAID_DAILY_LIMIT: "0" });
    expect(paused.status).toBe(503);
    expect(await code(paused)).toBe("new_decodes_paused");
    expect(primary.calls).toBe(0);
    const { value: hit } = await send("it's giving", unused(), unused(), { PAID_DAILY_LIMIT: "0" });
    expect(hit.headers.get("x-cache")).toBe("HIT");
  });

  it("returns daily_cap_reached once both caps are full, with retry-after at the first reset", async () => {
    await fill("paid_daily", "2026-10-18", 5);
    await fillFreeCap();
    const { value: res, events } = await send("it's giving", unused(), unused());
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("daily_cap_reached");
    // KST 12:00: the Claude cap reopens at Korean midnight (12h), before the free one (UTC midnight, 21h).
    expect(res.headers.get("retry-after")).toBe(String(12 * 3600));
    expect(await personSlots()).toEqual([{ n: 0 }]);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ rejected: "daily_cap", free: "daily_cap" }),
    ]);
  });
});

describe("Claude first, Workers AI only for limits (MODEL_FALLBACK_ON limits)", () => {
  // The production setting from 2026-10-22 to 2026-12-24: Gemma answered only when Claude ran out.
  const send = sender({ ...FIRST, MODEL_FALLBACK_ON: "limits" });

  it.each([
    ["the Claude cap is full", [], "paid_cap", 0],
    ["the credit is used up", [new ProviderError("402 billing_error", "credit")], "paid_credit", 1],
    ["Claude hits a 429", [new ProviderError("429 rate limited", "rate_limited", { noRetry: true })], "paid_failed", 1],
  ] as const)("lets the free model answer when %s", async (why, replies, reason, calls) => {
    if (why === "the Claude cap is full") await fill("paid_daily", "2026-10-18", 5);
    const primary = replies.length ? claude([...replies]) : unused();
    const backup = new FakeAdapter([koOutput()]);
    const { value: res, events } = await send("it's giving", primary, backup);
    expect(res.status).toBe(200);
    expect(primary.calls).toBe(calls);
    expect(backup.calls).toBe(1);
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ provider: "workers-ai", fallback: reason }),
    ]);
  });

  it.each([
    ["Claude is down twice", [new ProviderError("529 overloaded", "unavailable")], 2, "model_unavailable", 503, 0],
    ["Claude's key is rejected", [new ProviderError("401 invalid x-api-key", "config")], 1, "model_unavailable", 503, 0],
    ["Claude's replies are invalid twice", ["not json"], 2, "decode_failed", 502, 1],
    ["Claude declines twice", [new ProviderError("refusal", "bad_reply", { refusal: true, feedback: "context" })], 2, "refused", 422, 1],
  ] as const)("keeps Claude's answer (no Gemma) when %s", async (_, replies, calls, expected, status, slot) => {
    const primary = claude([...replies]);
    const { value: res, events } = await send("it's giving", primary, unused());
    expect(res.status).toBe(status);
    expect(await code(res)).toBe(expected);
    expect(primary.calls).toBe(calls);
    expect(await rows("ai_daily")).toEqual([]);
    expect(await personSlots()).toEqual([{ n: slot }]);
    expect(events.filter((e) => e.event === "decode")).toEqual([expect.objectContaining({ free: "not_limit" })]);
  });

  it("skips Gemma without a key too: only running out counts", async () => {
    const { value: res, events } = await send("it's giving", unused(), unused(), { ANTHROPIC_API_KEY: "" } as Partial<Env>);
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("model_unavailable");
    expect(events.filter((e) => e.event === "decode")).toEqual([
      expect.objectContaining({ rejected: "config", free: "not_limit" }),
    ]);
  });

  it("answers model_unavailable when the credit is used up and Gemma is off", async () => {
    const { value: res } = await send("it's giving", claude([new ProviderError("402 billing_error", "credit")]), unused(), {
      MODEL_FALLBACK: "",
    });
    expect(res.status).toBe(503);
    expect(await code(res)).toBe("model_unavailable");
    expect(await personSlots()).toEqual([{ n: 0 }]);
  });
});

describe("parseLimit", () => {
  it.each([
    ["30", 30],
    [" 12 ", 12],
    ["0", 0],
    ["", 30],
    [undefined, 30],
    ["abc", 30],
    ["-1", 30],
    ["1.5", 30],
  ])("%s → %s", (value, expected) => {
    expect(parseLimit(value, 30)).toBe(expected);
  });
});

describe("expression counts", () => {
  it("counts each expression at most once per person per Korean day", async () => {
    await say("it's giving main character energy", ["it's giving"]);
    await say("this fit? it's giving", ["it's giving"]); // same person, another sentence
    expect((await expressions()).counts).toEqual([expect.objectContaining({ total: 1 })]);

    await say("it's giving rich auntie", ["it's giving"], "198.51.100.1"); // another person
    expect((await expressions()).counts).toEqual([expect.objectContaining({ total: 2 })]);

    await again("it's giving main character energy", IP, new Date("2026-10-18T14:30:00Z")); // 23:30 KST
    expect((await expressions()).counts).toEqual([expect.objectContaining({ total: 2 })]);

    await again("it's giving main character energy", IP, new Date("2026-10-18T15:30:00Z")); // 00:30 KST, next day
    const e = await expressions();
    expect(e.counts).toEqual([{ display: "it's giving", direction: "en-ko", total: 3, listable: 1 }]);
    expect(e.monthly).toEqual([{ month: "2026-10", display: "it's giving", n: 3 }]);
  });

  it("counts by Korean month: 23:30 on Oct 31 is October, 00:30 on Nov 1 is November", async () => {
    await say("it's giving main character energy", ["it's giving"], IP, new Date("2026-10-31T14:30:00Z"));
    await again("it's giving main character energy", IP, new Date("2026-10-31T15:30:00Z"));
    expect((await expressions()).monthly).toEqual([
      { month: "2026-10", display: "it's giving", n: 1 },
      { month: "2026-11", display: "it's giving", n: 1 },
    ]);
  });

  it("carries what an older Worker writes to expression_daily over to expression_monthly (0006 triggers)", async () => {
    // The upsert the code before 0006 ran: once as an insert, then as an update, then a new day.
    const oldWrite = (day: string) =>
      env.DB.prepare(
        `INSERT INTO expression_daily (day, key, n) VALUES (?1, 'en-ko:old', 1)
         ON CONFLICT(day, key) DO UPDATE SET n = n + 1`,
      )
        .bind(day)
        .run();
    await oldWrite("2026-10-30");
    await oldWrite("2026-10-30");
    await oldWrite("2026-11-01");
    await env.DB.prepare("DELETE FROM expression_daily WHERE day < '2026-11-01'").run(); // the cron's cleanup
    expect(await rows("expression_monthly")).toEqual([
      { month: "2026-10", key: "en-ko:old", direction: "en-ko", n: 2 },
      { month: "2026-11", key: "en-ko:old", direction: "en-ko", n: 1 },
    ]);
  });

  it("adds up one expression across different sentences and keeps the first-seen spelling", async () => {
    await say("no cap that was fire", ["No cap"], "10.0.0.1");
    await say("this is no cap", ["no cap"], "10.0.0.2");
    await say("NO CAP bro", ["NO CAP"], "10.0.0.3");
    expect((await expressions()).counts).toEqual([{ display: "No cap", direction: "en-ko", total: 3, listable: 1 }]);
  });

  it("counts every distinct expression in a sentence once", async () => {
    await say("no cap fr fr", ["no cap", "fr"]);
    expect((await expressions()).counts).toEqual([
      expect.objectContaining({ display: "fr", total: 1 }),
      expect.objectContaining({ display: "no cap", total: 1 }),
    ]);
  });

  it("counts nothing for a sentence without expressions", async () => {
    await say("hello there", []);
    expect((await expressions()).counts).toEqual([]);
    expect(await rows("expression_seen")).toEqual([]);
  });

  it("skips a sentence with a caution or contact info without hiding its expressions", async () => {
    const cautious = koOutputWithTerms("no cap", "rude words");
    cautious.caution = "원문의 욕설을 순화했다.";
    await decode({ text: "no cap rude words", turnstileToken: "t" }, deps(new FakeAdapter([cautious])));
    await say("text me 010-1234-5678 lowkey", ["lowkey"], "10.0.0.1"); // contact info in the sentence
    await say("slay 2025-12-25 was fire", ["slay"], "10.0.0.2"); // a date reads as a phone number
    expect((await expressions()).counts).toEqual([]);
    expect(await rows("expression_seen")).toEqual([]);

    // Clean sentences still count them, listable, and the same person isn't "already seen".
    await say("no cap fr", ["no cap"]);
    await say("lowkey tired", ["lowkey"], "10.0.0.1");
    await say("you slay", ["slay"], "10.0.0.2");
    // A flagged sentence after that adds nothing and takes nothing away.
    await say("no cap 010-1234-5678", ["no cap"], "10.0.0.3");
    await again("no cap rude words", "10.0.0.4"); // the cached cautioned result, replayed on a hit
    expect((await expressions()).counts).toEqual([
      { display: "lowkey", direction: "en-ko", total: 1, listable: 1 },
      { display: "no cap", direction: "en-ko", total: 1, listable: 1 },
      { display: "slay", direction: "en-ko", total: 1, listable: 1 },
    ]);
  });

  it("marks an expression unlistable for good when the term itself looks like contact info", async () => {
    await say("slide into my dms", ["@my_handle"], "10.0.0.1");
    await say("hmu", ["@my_handle"], "10.0.0.2");
    expect((await expressions()).counts).toEqual([
      { display: "@my_handle", direction: "en-ko", total: 2, listable: 0 },
    ]);
  });

  it("logs how many expressions were counted vs already seen, and why a hit wasn't counted", async () => {
    const { events } = await logged(async () => {
      await say("no cap fr fr", ["no cap", "fr"]);
      await say("no cap bro", ["no cap", "bro"]);
      await decode({ text: "no cap bro" }, deps(new FakeAdapter([]), false), { "cf-connecting-ip": "198.51.100.1" });
      await say("no cap 010-1234-5678", ["no cap"], "198.51.100.2");
    });
    const counts = events.filter((e) => e.event === "count");
    expect(counts).toEqual([
      expect.objectContaining({ cache: "miss", expressions: 2, counted: 2, already_seen: 0, turnstile: "ok" }),
      expect.objectContaining({ cache: "miss", expressions: 2, counted: 1, already_seen: 1, turnstile: "ok" }),
      expect.objectContaining({ cache: "hit", counted: 0, turnstile: "missing" }),
      expect.objectContaining({ cache: "miss", expressions: 1, counted: 0, already_seen: 0, skipped: "contact_info" }),
    ]);
    expect(JSON.stringify(counts)).not.toContain(IP);
    expect(JSON.stringify(counts)).not.toContain("no cap");
  });

  it("stores only the per-day seen hash, never the IP or the input sentence", async () => {
    await say("it's giving main character energy", ["it's giving"], "2001:db8:1:2::a");
    const seen = await rows("expression_seen");
    expect(seen).toEqual([{ day: "2026-10-18", seen: expect.stringMatching(/^[0-9a-f]{32}$/) }]);

    const tables = ["expression_counts", "expression_monthly", "expression_seen", "ai_daily", "rate_limits"];
    const dump = JSON.stringify(await Promise.all(tables.map(rows)));
    expect(dump).not.toContain("2001:db8");
    expect(dump).not.toContain("main character");
  });
});

describe("popular cron", () => {
  /** An expression with these per-KST-month counts, without going through a decode. */
  async function seed(direction: "en-ko" | "ko-en", display: string, months: Record<string, number>) {
    const key = `${direction}:${display}`;
    const total = Object.values(months).reduce((a, b) => a + b, 0);
    const at = Math.floor(NOW.getTime() / 1000);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO expression_counts (key, direction, display, total, listable, first_seen, last_seen) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)",
      ).bind(key, direction, display, total, at),
      ...Object.entries(months).map(([month, n]) =>
        env.DB.prepare("INSERT INTO expression_monthly (month, key, direction, n) VALUES (?1, ?2, ?3, ?4)").bind(
          month,
          key,
          direction,
          n,
        ),
      ),
    ]);
  }

  it("ranks this KST month's expressions per language, skips unlistable and rare ones, and clears old rows", async () => {
    let ip = 0;
    const from = (sentences: string[], term: string, at = NOW) =>
      Promise.all(sentences.map((s) => say(s, [term], `10.0.0.${++ip}`, at)));

    await from(["no cap that was fire", "no cap fr", "this is no cap", "no cap bro"], "no cap");
    await from(["slay queen", "you slay"], "slay", new Date("2026-10-18T00:00:00Z"));
    await from(["bet see you", "ok bet"], "bet", new Date("2026-10-18T01:00:00Z")); // ties with slay, seen later
    await from(["it's giving rich", "it's giving cozy"], "it's giving");
    await from(["only once"], "only once");
    await env.DB.prepare("UPDATE expression_counts SET listable = 0 WHERE display = 'it''s giving'").run();
    // Last month: not in October's list.
    await env.DB.prepare(
      "INSERT INTO expression_monthly (month, key, direction, n) SELECT '2026-09', key, direction, 99 FROM expression_counts WHERE display = 'only once'",
    ).run();
    await seed("ko-en", "킹받네", { "2026-10": 3 });
    // Rows the cleanup should drop (and keep).
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rate_limits (day, ip_hash, n) VALUES ('2026-10-17', 'old', 5)"),
      env.DB.prepare("INSERT INTO expression_seen (day, seen) VALUES ('2026-10-17', 'old')"),
      // No longer written or cleaned (dropped by a later migration). Monthly counts are kept for good.
      env.DB.prepare("INSERT INTO expression_daily (day, key, n) VALUES ('2026-07-01', 'en-ko:old', 1), ('2026-10-01', 'en-ko:old', 1)"),
      env.DB.prepare("INSERT INTO expression_monthly (month, key, direction, n) VALUES ('2025-01', 'en-ko:old', 'en-ko', 4)"),
      env.DB.prepare("INSERT INTO ai_daily (day, n) VALUES ('2026-10-10', 5), ('2026-10-12', 5)"),
      // 90 KST days back from 2026-10-18 is 2026-07-20: kept; the day before it: deleted.
      env.DB.prepare("INSERT INTO paid_daily (day, n) VALUES ('2026-07-19', 5), ('2026-07-20', 5), ('2026-10-18', 5)"),
      // All-time counts are kept however long nobody has counted them.
      env.DB.prepare(
        "INSERT INTO expression_counts (key, direction, display, total, listable, first_seen, last_seen) VALUES ('en-ko:stale', 'en-ko', 'stale', 9, 1, ?1, ?1), ('en-ko:quiet', 'en-ko', 'quiet', 9, 1, ?2, ?2)",
      ).bind(Math.floor(NOW.getTime() / 1000) - 91 * 86400, Math.floor(NOW.getTime() / 1000) - 89 * 86400),
    ]);

    const payload = await runCron(env, NOW);
    expect(payload).toEqual({
      generated_at: NOW.toISOString(),
      lists: [
        {
          direction: "en-ko",
          month: "2026-10",
          items: [
            { text: "no cap", count: 4 },
            { text: "bet", count: 2 },
            { text: "slay", count: 2 },
          ],
        },
        { direction: "ko-en", month: "2026-10", items: [{ text: "킹받네", count: 3 }] },
      ],
    });
    expect(JSON.parse((await env.CACHE.get(POPULAR_KEY))!)).toEqual(payload);
    expect(await (await handlePopular(env)).json()).toEqual(payload);

    const days = async (table: string) =>
      (await env.DB.prepare(`SELECT DISTINCT day FROM ${table} ORDER BY day`).all<{ day: string }>()).results.map((r) => r.day);
    expect(await days("rate_limits")).toEqual(["2026-10-18"]);
    expect(await days("expression_seen")).toEqual(["2026-10-18"]);
    expect(await days("expression_daily")).toEqual(["2026-07-01", "2026-10-01"]);
    const months = (await env.DB.prepare("SELECT DISTINCT month FROM expression_monthly ORDER BY month").all()).results;
    // 2026-07 came over from the old expression_daily row through the 0006 trigger, and stays.
    expect(months).toEqual([{ month: "2025-01" }, { month: "2026-07" }, { month: "2026-09" }, { month: "2026-10" }]);
    expect(await days("ai_daily")).toEqual(["2026-10-12", "2026-10-18"]);
    expect(await days("paid_daily")).toEqual(["2026-07-20", "2026-10-18"]);
    const kept = (
      await env.DB.prepare("SELECT display FROM expression_counts WHERE display IN ('stale', 'quiet') ORDER BY display").all()
    ).results;
    expect(kept).toEqual([{ display: "quiet" }, { display: "stale" }]);
  });

  it("logs yesterday's and today's free (UTC) and paid (KST) model calls", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ai_daily (day, n) VALUES ('2026-10-16', 7), ('2026-10-17', 398), ('2026-10-18', 12)"),
      env.DB.prepare("INSERT INTO paid_daily (day, n) VALUES ('2026-10-18', 3)"),
    ]);
    const broken = {
      prepare: () => {
        throw new Error("boom");
      },
    } as unknown as D1Database;
    const { events } = await logged(async () => {
      await runCron(env, new Date("2026-10-18T16:00:00Z")); // UTC 10-18, already KST 10-19
      await logUsage({ ...env, DB: broken }, NOW);
    });
    expect(events.filter((e) => String(e.event).startsWith("usage"))).toEqual([
      { event: "usage", free: { "2026-10-17": 398, "2026-10-18": 12 }, paid: { "2026-10-18": 3, "2026-10-19": 0 } },
      { event: "usage_error", message: "boom", msg: "모델 호출 수를 읽지 못했어요." },
    ]);
  });

  it("warns once a cap is 80% used today, with a Korean line for the owner", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ai_daily (day, n) VALUES ('2026-10-17', 100), ('2026-10-18', 80)"),
      env.DB.prepare("INSERT INTO paid_daily (day, n) VALUES ('2026-10-18', 3)"),
    ]);
    const warnings = async (vars: Partial<Env>) => {
      const { events } = await logged(() => logUsage({ ...env, ...vars }, NOW));
      return events.filter((e) => e.event === "usage_warning");
    };
    // GLOBAL_DAILY_LIMIT is 100 in the tests: 80 is 80%. Yesterday's 100 doesn't count.
    expect(await warnings({})).toEqual([
      {
        event: "usage_warning",
        kind: "free",
        n: 80,
        cap: 100,
        msg: "오늘(UTC 날짜) 무료 모델 호출이 하루 상한의 80% 이상이에요 (80/100). 한국 시간 09:00에 초기화돼요.",
      },
    ]);
    expect(await warnings({ GLOBAL_DAILY_LIMIT: "101", PAID_DAILY_LIMIT: "3" })).toEqual([
      expect.objectContaining({ kind: "paid", n: 3, cap: 3 }),
    ]);
    expect(await warnings({ GLOBAL_DAILY_LIMIT: "0", PAID_DAILY_LIMIT: "0" })).toEqual([]); // paused: no cap to warn about
  });

  it("warns when the backup keeps answering while Claude is the primary", async () => {
    const CLAUDE_FIRST = { MODEL_PROVIDER: "anthropic", PAID_DAILY_LIMIT: "400" };
    const warnings = async (free: number, paid: number, vars: Partial<Env> = CLAUDE_FIRST) => {
      await env.DB.batch([env.DB.prepare("DELETE FROM ai_daily"), env.DB.prepare("DELETE FROM paid_daily")]);
      await env.DB.batch([
        // Yesterday's backup calls (UTC) never count.
        env.DB.prepare("INSERT INTO ai_daily (day, n) VALUES ('2026-10-17', 50), ('2026-10-18', ?1)").bind(free),
        env.DB.prepare("INSERT INTO paid_daily (day, n) VALUES ('2026-10-18', ?1)").bind(paid),
      ]);
      const { events } = await logged(() => logUsage({ ...env, ...vars }, NOW));
      return events.filter((e) => e.event === "fallback_warning");
    };
    expect(await warnings(3, 10)).toEqual([
      {
        event: "fallback_warning",
        n: 3,
        paid: 10,
        cap: 400,
        msg: expect.stringContaining("Claude가 답하지 못해 보조 모델(Gemma)을 3번 불렀어요"),
      },
    ]);
    expect(await warnings(2, 10)).toEqual([]);
    // The cap is full: the msg says so instead of pointing at a failing Claude.
    expect(await warnings(40, 400)).toEqual([
      expect.objectContaining({ n: 40, paid: 400, cap: 400, msg: expect.stringContaining("Claude 하루 상한이 차서(400/400)") }),
    ]);
    // Workers AI first: those calls are the primary's own.
    expect(await warnings(30, 0, { MODEL_PROVIDER: "workers-ai" })).toEqual([]);
    // 01:00 KST on 10-19 (still UTC 10-18): the Claude cap filled last night (KST 10-18).
    const night = new Date("2026-10-18T16:00:00Z");
    await env.DB.batch([env.DB.prepare("DELETE FROM ai_daily"), env.DB.prepare("DELETE FROM paid_daily")]);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ai_daily (day, n) VALUES ('2026-10-18', 30)"),
      env.DB.prepare("INSERT INTO paid_daily (day, n) VALUES ('2026-10-18', 400), ('2026-10-19', 2)"),
    ]);
    const { events } = await logged(() => logUsage({ ...env, ...CLAUDE_FIRST }, night));
    expect(events.filter((e) => e.event === "fallback_warning")).toEqual([
      expect.objectContaining({ n: 30, paid: 2, paid_yesterday: 400, msg: expect.stringContaining("어제(한국 날짜)") }),
    ]);
  });

  it("logs a typo in MODEL_PROVIDER as a usage error after the usage line", async () => {
    await env.DB.prepare("INSERT INTO ai_daily (day, n) VALUES ('2026-10-18', 5)").run();
    const { events } = await logged(() => logUsage({ ...env, MODEL_PROVIDER: "antropic" }, NOW));
    expect(events.map((e) => e.event)).toEqual(["usage", "usage_error"]);
    expect(events[1]).toMatchObject({ message: "Unknown MODEL_PROVIDER: antropic" });
  });

  it("shows last month's list for a language with nothing yet this month", async () => {
    await seed("en-ko", "no cap", { "2026-10": 3 });
    await seed("en-ko", "rizz", { "2026-11": 2 });
    await seed("ko-en", "킹받네", { "2026-10": 2 });
    const first = new Date("2026-10-31T15:30:00Z"); // 00:30 KST on 2026-11-01
    expect((await rebuildPopular(env, first)).lists).toEqual([
      { direction: "en-ko", month: "2026-11", items: [{ text: "rizz", count: 2 }] },
      { direction: "ko-en", month: "2026-10", items: [{ text: "킹받네", count: 2 }] },
    ]);
    // Neither month has anything: an empty list for this month.
    expect((await rebuildPopular(env, new Date("2027-01-10T00:00:00Z"))).lists).toEqual([
      { direction: "en-ko", month: "2027-01", items: [] },
      { direction: "ko-en", month: "2027-01", items: [] },
    ]);
  });

  it("leaves out blocked and unlisted expressions and those under the minimum, in any month", async () => {
    await seed("en-ko", "no cap", { "2026-09": 5, "2026-10": 3 });
    await seed("en-ko", "rare", { "2026-10": 1 });
    await seed("en-ko", "gone", { "2026-10": 9 });
    await seed("en-ko", "hidden", { "2026-10": 9 });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO blocked_expressions (key, direction, display, total, listable, first_seen, last_seen, blocked_at) VALUES ('en-ko:gone', 'en-ko', 'gone', 9, 1, 0, 0, 0)",
      ),
      env.DB.prepare("UPDATE expression_counts SET listable = 0 WHERE display = 'hidden'"),
    ]);
    expect((await rebuildPopular(env, NOW)).lists[0]).toEqual({
      direction: "en-ko",
      month: "2026-10",
      items: [{ text: "no cap", count: 3 }],
    });
  });

  it("returns an empty list before the first rebuild, and for a list from before monthly lists", async () => {
    expect(await (await handlePopular(env)).json()).toEqual({ generated_at: null, lists: [] });
    await env.CACHE.put(POPULAR_KEY, JSON.stringify({ generated_at: NOW.toISOString(), window_days: 7, items: [] }));
    expect(await (await handlePopular(env)).json()).toEqual({ generated_at: null, lists: [] });
  });

  it("keeps cleaning up when one statement fails", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rate_limits (day, ip_hash, n) VALUES ('2026-10-17', 'old', 5)"),
      env.DB.prepare("INSERT INTO expression_seen (day, seen) VALUES ('2026-10-17', 'old')"),
      env.DB.prepare("INSERT INTO ai_daily (day, n) VALUES ('2026-10-01', 5)"),
    ]);
    const failing = {
      prepare: (sql: string) =>
        sql.includes("expression_seen")
          ? { bind: () => ({ run: () => Promise.reject(new Error("boom")) }) }
          : env.DB.prepare(sql),
    } as unknown as D1Database;

    await cleanupExpired({ ...env, DB: failing }, NOW);
    expect(await rows("rate_limits")).toEqual([]);
    expect(await rows("ai_daily")).toEqual([]);
    expect(await rows("expression_seen")).toHaveLength(1); // the failed one
  });
});
