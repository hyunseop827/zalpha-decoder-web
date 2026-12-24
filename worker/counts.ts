import { expressionKey, expressionSeenHash } from "./keys";
import type { DecodeResult } from "./schema";
import { looksLikeContactInfo } from "./text";

/** Records one new decode for this IP hash today (KST) and returns today's total including it. */
export async function consumeDailyLimit(db: D1Database, day: string, ipHash: string): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (day, ip_hash, n) VALUES (?1, ?2, 1)
       ON CONFLICT(day, ip_hash) DO UPDATE SET n = n + 1
       RETURNING n`,
    )
    .bind(day, ipHash)
    .first<{ n: number }>();
  return row?.n ?? 1;
}

/** Gives back a slot taken by consumeDailyLimit when no model replied to the input (a full cap, an outage, a rejected key). */
export async function refundDailyLimit(db: D1Database, day: string, ipHash: string): Promise<void> {
  await db
    .prepare(`UPDATE rate_limits SET n = n - 1 WHERE day = ?1 AND ip_hash = ?2 AND n > 0`)
    .bind(day, ipHash)
    .run();
}

/**
 * Takes one model call from the global daily cap (`day` is the UTC day). The row only moves
 * while it is below `cap`, so concurrent requests can't overshoot and `n` is the real number
 * of calls made. False = cap reached; don't call the model.
 */
export async function reserveModelCall(db: D1Database, day: string, cap: number): Promise<boolean> {
  return reserveCall(db, "ai_daily", day, cap);
}

/** Same as reserveModelCall for the paid overflow model: PAID_DAILY_LIMIT, `day` is the KST day. */
export async function reservePaidCall(db: D1Database, day: string, cap: number): Promise<boolean> {
  return reserveCall(db, "paid_daily", day, cap);
}

async function reserveCall(db: D1Database, table: "ai_daily" | "paid_daily", day: string, cap: number): Promise<boolean> {
  if (cap < 1) return false;
  const row = await db
    .prepare(
      `INSERT INTO ${table} (day, n) VALUES (?1, 1)
       ON CONFLICT(day) DO UPDATE SET n = n + 1 WHERE n < ?2
       RETURNING n`,
    )
    .bind(day, cap)
    .first<{ n: number }>();
  return row !== null;
}

export interface ExpressionCountInput {
  result: DecodeResult;
  /** The input sentence. Only checked for contact info; never stored. */
  text: string;
  secret: string;
  /** ipIdentity(...) of the requester. Only ever stored inside the `seen` HMAC. */
  ip: string;
  day: string; // KST
  now: number; // unix seconds
}

export interface ExpressionCountOutcome {
  /** Distinct expressions in result.terms. */
  expressions: number;
  /** How many of them this person hadn't counted yet today (the rest were blocked or already seen). */
  counted: number;
  /** How many of them the owner blocked (blocked_expressions); never counted. */
  blocked: number;
  /** Set when the sentence wasn't counted at all, and why. */
  skipped?: "caution" | "contact_info";
}

/**
 * Counts each distinct expression in result.terms at most once per person per KST day.
 *
 * 1. Drop the expressions the owner blocked (blocked_expressions, `npm run block`).
 * 2. INSERT OR IGNORE a `seen` hash per remaining expression; RETURNING gives a row only for a
 *    first claim.
 * 3. For the first claims, bump expression_counts (all-time) and expression_monthly (KST month).
 *
 * A sentence with a caution or contact info isn't counted at all (no `seen` claim, no
 * increments), so the same person's clean sentence later that day still counts. The prompt sets
 * a caution for any profanity, so a profane term never gets a row this way. listable drops to 0
 * for good (MIN) only for contact info in the term itself: one flagged sentence must not hide an
 * expression that every other sentence shares.
 *
 * One query and two batches, at most 3 statements per expression (terms are capped at 5), well
 * under D1's 50 queries per invocation.
 */
export async function countExpressions(db: D1Database, c: ExpressionCountInput): Promise<ExpressionCountOutcome> {
  const byKey = new Map<string, { display: string; listable: boolean }>();
  for (const { term } of c.result.terms) {
    const key = await expressionKey(c.result.direction, term);
    if (key && !byKey.has(key)) byKey.set(key, { display: term, listable: !looksLikeContactInfo(term) });
  }
  const all = [...byKey];
  if (!all.length) return { expressions: 0, counted: 0, blocked: 0 };
  const skipped = c.result.caution !== "" ? "caution" : looksLikeContactInfo(c.text) ? "contact_info" : undefined;
  if (skipped) return { expressions: all.length, counted: 0, blocked: 0, skipped };

  const { results: blockedRows } = await db
    .prepare(`SELECT key FROM blocked_expressions WHERE key IN (${all.map((_, i) => `?${i + 1}`).join(", ")})`)
    .bind(...all.map(([key]) => key))
    .all<{ key: string }>();
  const blockedKeys = new Set(blockedRows.map((r) => r.key));
  const expressions = all.filter(([key]) => !blockedKeys.has(key));
  const outcome = { expressions: all.length, counted: 0, blocked: blockedKeys.size };
  if (!expressions.length) return outcome;

  const seen = await Promise.all(expressions.map(([key]) => expressionSeenHash(c.secret, c.day, c.ip, key)));
  const claims = await db.batch(
    seen.map((s) =>
      db.prepare(`INSERT OR IGNORE INTO expression_seen (day, seen) VALUES (?1, ?2) RETURNING seen`).bind(c.day, s),
    ),
  );
  const fresh = expressions.filter((_, i) => (claims[i]?.results.length ?? 0) > 0);
  if (!fresh.length) return outcome;

  await db.batch(
    fresh.flatMap(([key, e]) => [
      db
        .prepare(
          `INSERT INTO expression_counts (key, direction, display, total, listable, first_seen, last_seen)
           VALUES (?1, ?2, ?3, 1, ?4, ?5, ?5)
           ON CONFLICT(key) DO UPDATE SET
             total = total + 1,
             listable = MIN(listable, excluded.listable),
             last_seen = excluded.last_seen`,
        )
        .bind(key, c.result.direction, e.display, e.listable ? 1 : 0, c.now),
      db
        .prepare(
          `INSERT INTO expression_monthly (month, key, direction, n) VALUES (?1, ?2, ?3, 1)
           ON CONFLICT(month, key) DO UPDATE SET n = n + 1`,
        )
        .bind(c.day.slice(0, 7), key, c.result.direction),
    ]),
  );
  return { ...outcome, counted: fresh.length };
}
