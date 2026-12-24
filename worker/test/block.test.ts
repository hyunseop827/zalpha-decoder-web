import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type BlockTarget,
  blockStatements,
  blockTarget,
  groupBlocked,
  lookupStatements,
  topStatement,
  unblockStatements,
} from "../../scripts/expressions-sql.ts";
import { countExpressions } from "../counts";
import { expressionKey } from "../keys";
import { cleanupExpired, rebuildPopular } from "../popular";
import type { Direction } from "../text";
import { koOutputWithTerms } from "./fixtures";

const NOW = new Date("2026-10-18T03:00:00Z"); // KST 2026-10-18 12:00
const DAY = "2026-10-18";
const T = Math.floor(NOW.getTime() / 1000);

const TABLES = ["expression_counts", "expression_monthly", "expression_seen", "blocked_expressions"];

beforeEach(async () => {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

/** One person (`ip`) decodes a sentence whose reply lists `terms`. */
function count(ip: string, terms: string[], direction: Direction = "en-ko", at = T) {
  return countExpressions(env.DB, {
    result: { direction, ...koOutputWithTerms(...terms) },
    text: "some sentence",
    secret: "test-ip-secret",
    ip,
    day: DAY,
    now: at,
  });
}

/** Runs the statements in order, like the one wrangler request in scripts/expressions.mjs. */
async function run(statements: string[]) {
  return (await env.DB.batch(statements.map((s) => env.DB.prepare(s)))).map((r) => r.results);
}

async function target(term: string): Promise<BlockTarget> {
  const t = await blockTarget(term);
  if (!t) throw new Error(`no target for ${term}`);
  return t;
}

async function table(name: string) {
  return (await env.DB.prepare(`SELECT * FROM ${name} ORDER BY key`).all<Record<string, unknown>>()).results;
}

async function popular() {
  return (await rebuildPopular(env, NOW)).lists.flatMap((l) => l.items.map((i) => `${i.text}:${i.count}`));
}

describe("block keys", () => {
  // Written out, not computed: the counts and the blocked expressions are stored under these keys.
  it.each([
    ["en-ko", "slaps", "en-ko:b2e500e55b13d3e22299dba9f823dffc"],
    ["en-ko", "No Cap!!", "en-ko:0e4084b4cf48eb86a7c18f14fb681e32"],
    ["en-ko", "it’s giving", "en-ko:9493dba59d4c11a1772f374a2b5f4537"],
    ["en-ko", "low-key", "en-ko:eb123315447a2abccd43985e4bd64bef"],
    ["ko-en", "킹받네", "ko-en:d1a27c1f9b6a44da4bcde082dce01600"],
    ["ko-en", "ㅋㅋㅋㅋ", "ko-en:a9288a9446e0207404e250c6cc8bdf19"],
  ] as const)("stay the ones already stored (%s %s)", async (direction, term, key) => {
    expect((await target(term)).keys[direction]).toBe(key);
  });

  it("covers both directions", async () => {
    const t = await target("slaps");
    expect(t.keys).toEqual({
      "en-ko": await expressionKey("en-ko", "slaps"),
      "ko-en": await expressionKey("ko-en", "slaps"),
    });
  });

  it("refuses empty or overlong terms", async () => {
    expect(await blockTarget("  ")).toBeNull();
    expect(await blockTarget("!!")).toBeNull();
    expect(await blockTarget("a".repeat(61))).toBeNull();
  });
});

describe("block and unblock", () => {
  it("moves the counts away, stops counting, and puts everything back on unblock", async () => {
    await count("1.1.1.1", ["slaps", "fr"]);
    await count("2.2.2.2", ["slaps", "fr"]);
    expect((await popular()).sort()).toEqual(["fr:2", "slaps:2"]);

    const t = await target("Slaps");
    await run(blockStatements(t, T + 60));
    expect(await table("expression_counts")).toEqual([expect.objectContaining({ display: "fr" })]);
    expect(await table("blocked_expressions")).toEqual([
      expect.objectContaining({ display: "slaps", direction: "en-ko", total: 2, first_seen: T, blocked_at: T + 60 }),
      expect.objectContaining({ display: "Slaps", direction: "ko-en", total: 0, blocked_at: T + 60 }),
    ]);
    expect(await popular()).toEqual(["fr:2"]);

    // A third person: "slaps" is skipped before any seen claim, "fr" still counts.
    expect(await count("3.3.3.3", ["slaps", "fr"])).toEqual({ expressions: 2, counted: 1, blocked: 1 });
    expect((await table("blocked_expressions"))[0]).toEqual(expect.objectContaining({ total: 2 }));
    // ... and in the other direction too ("이 노래 slaps" is a ko-en decode).
    expect(await count("4.4.4.4", ["slaps"], "ko-en")).toEqual({ expressions: 1, counted: 0, blocked: 1 });
    expect(await popular()).toEqual(["fr:3"]);

    await run(unblockStatements(t));
    expect(await table("blocked_expressions")).toEqual([]);
    const slaps = (await table("expression_counts")).find((r) => r.display === "slaps");
    expect(slaps).toEqual(expect.objectContaining({ total: 2, first_seen: T, last_seen: T, listable: 1 }));
    // Its monthly counts never left, so it is back with the counts it had.
    expect(await popular()).toEqual(["fr:3", "slaps:2"]);
  });

  it("blocks an expression nobody has counted yet, in both directions", async () => {
    const t = await target("킹받네");
    await run(blockStatements(t, T));
    expect(await table("blocked_expressions")).toEqual([
      expect.objectContaining({ key: t.keys["en-ko"], direction: "en-ko", display: "킹받네", total: 0 }),
      expect.objectContaining({ key: t.keys["ko-en"], direction: "ko-en", display: "킹받네", total: 0 }),
    ]);
    expect(await count("1.1.1.1", ["킹받네"], "ko-en")).toEqual({ expressions: 1, counted: 0, blocked: 1 });
    expect(await count("1.1.1.1", ["킹받네"], "en-ko")).toEqual({ expressions: 1, counted: 0, blocked: 1 });
    expect(await table("expression_counts")).toEqual([]);

    // Lifting it leaves no empty row behind.
    await run(unblockStatements(t));
    expect(await table("blocked_expressions")).toEqual([]);
    expect(await table("expression_counts")).toEqual([]);
  });

  it("is safe to run twice, and keeps quotes in the term", async () => {
    await count("1.1.1.1", ["it's giving"]);
    await count("2.2.2.2", ["it's giving"]);
    const t = await target("it's giving");
    await run(blockStatements(t, T));
    await run(blockStatements(t, T + 5));
    expect(await table("blocked_expressions")).toEqual([
      expect.objectContaining({ direction: "en-ko", display: "it's giving", total: 2, blocked_at: T }),
      expect.objectContaining({ direction: "ko-en", display: "it's giving", total: 0, blocked_at: T }),
    ]);
    const [counted, blocked] = await run(lookupStatements(t));
    expect(counted).toEqual([]);
    expect(blocked).toEqual([
      expect.objectContaining({ direction: "en-ko", total: 2 }),
      expect.objectContaining({ direction: "ko-en", total: 0 }),
    ]);

    await run(unblockStatements(t));
    await run(unblockStatements(t));
    expect(await table("expression_counts")).toEqual([expect.objectContaining({ display: "it's giving", total: 2 })]);
  });

  it("re-running a half-done block doesn't double the total", async () => {
    await count("1.1.1.1", ["slaps"]);
    await count("2.2.2.2", ["slaps"]);
    const t = await target("slaps");
    const [move] = blockStatements(t, T);
    await run([move!]); // copied, but the delete never ran
    await run(blockStatements(t, T + 5));
    expect((await table("blocked_expressions")).map((r) => r.total)).toEqual([2, 0]);
    expect(await table("expression_counts")).toEqual([]);
  });

  it("keeps a blocked key off the list even if a racing count put a row back", async () => {
    await count("1.1.1.1", ["slaps"]);
    await count("2.2.2.2", ["slaps"]);
    const t = await target("slaps");
    await run(blockStatements(t, T));
    // As if a count had checked blocked_expressions just before the block landed.
    await env.DB.prepare(
      `INSERT INTO expression_counts (key, direction, display, total, listable, first_seen, last_seen)
       VALUES (?1, 'en-ko', 'slaps', 1, 1, ?2, ?2)`,
    )
      .bind(t.keys["en-ko"], T)
      .run();
    expect(await popular()).toEqual([]);
  });

  it("keeps a long-blocked expression's all-time count through the cron and restores it as it was", async () => {
    const old = T - 200 * 86400;
    await count("1.1.1.1", ["slaps"], "en-ko", old);
    const t = await target("slaps");
    await run(blockStatements(t, old + 60));

    await cleanupExpired(env, NOW);
    expect(await table("blocked_expressions")).toHaveLength(2);

    await run(unblockStatements(t));
    await cleanupExpired(env, NOW);
    expect(await table("expression_counts")).toEqual([
      expect.objectContaining({ display: "slaps", total: 1, first_seen: old, last_seen: old }),
    ]);
  });

  it("lists one entry per expression, with the count in each direction it had", () => {
    const rows = [
      { key: "en-ko:aaa", direction: "en-ko", display: "slaps", total: 4, blocked_at: T },
      { key: "ko-en:aaa", direction: "ko-en", display: "Slaps", total: 0, blocked_at: T },
      { key: "en-ko:bbb", direction: "en-ko", display: "킹받네", total: 0, blocked_at: T + 9 },
      { key: "ko-en:bbb", direction: "ko-en", display: "킹받네", total: 0, blocked_at: T + 9 },
    ] as const;
    expect(groupBlocked([...rows])).toEqual([
      { display: "킹받네", totals: {}, blocked_at: T + 9 },
      { display: "slaps", totals: { "en-ko": 4 }, blocked_at: T },
    ]);
  });
});

describe("all-time ranking", () => {
  it("ranks each direction by all-time count, leaving blocked expressions out", async () => {
    for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) await count(ip, ["no cap"]);
    for (const ip of ["1.1.1.1", "2.2.2.2"]) await count(ip, ["slaps", "bet"], "en-ko", T + 5);
    await count("1.1.1.1", ["킹받네"], "ko-en");
    const bet = await target("bet");
    await run(blockStatements(bet, T));
    // A Worker from before blocking counted it again after the block: still left out.
    await env.DB.prepare(
      `INSERT INTO expression_counts (key, direction, display, total, listable, first_seen, last_seen)
       VALUES (?1, 'en-ko', 'bet', 9, 1, ?2, ?2)`,
    )
      .bind(bet.keys["en-ko"], T)
      .run();

    const [rows] = await run([topStatement(2)]);
    expect((rows as Record<string, unknown>[]).map((r) => `${r.direction} ${r.display} ${r.total}`)).toEqual([
      "en-ko no cap 3",
      "en-ko slaps 2",
      "ko-en 킹받네 1",
    ]);
    expect(() => topStatement(0)).toThrow();
  });
});
