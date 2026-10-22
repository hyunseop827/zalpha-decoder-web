import { daysBefore, kstDay, kstMonth, previousMonth, utcDay } from "./day";
import { dailyCaps } from "./handle-decode";
import { json } from "./http";
import { log } from "./log";
import { primaryProvider } from "./providers";
import { DIRECTIONS, type Direction } from "./text";

export const POPULAR_KEY = "popular.json";
const TOP_N = 10;
const AI_DAILY_RETENTION_DAYS = 7;
const PAID_DAILY_RETENTION_DAYS = 90;

export interface PopularItem {
  /** The expression as first seen (a model-returned term like "no cap"), not a whole input. */
  text: string;
  /** That month's count: once per person per KST day. */
  count: number;
}

/** One language's list. en-ko holds English expressions, ko-en Korean ones. */
export interface PopularList {
  direction: Direction;
  /** KST month the counts are from, "YYYY-MM". Last month's until this month has an entry. */
  month: string;
  items: PopularItem[];
}

export interface PopularPayload {
  generated_at: string | null;
  lists: PopularList[];
}

const EMPTY: PopularPayload = { generated_at: null, lists: [] };

/** Cron (hourly): cleanup first, so a failing rebuild never keeps finished-day IP-derived rows around. */
export async function runCron(env: Env, now: Date): Promise<PopularPayload> {
  await cleanupExpired(env, now);
  await logUsage(env, now);
  try {
    return await rebuildPopular(env, now);
  } catch (err) {
    log("popular_error", { message: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

/** Share of a daily cap that triggers a `usage_warning` line. */
const USAGE_WARNING_SHARE = 0.8;
/** Workers AI calls today (UTC day), with Anthropic the primary, that trigger a `fallback_warning` line. */
const FALLBACK_WARNING_CALLS = 3;

/**
 * One `usage` line: model calls yesterday and today, keyed by day. `free` is ai_daily (UTC days,
 * GLOBAL_DAILY_LIMIT), `paid` is paid_daily (KST days, PAID_DAILY_LIMIT). A day with no calls is 0.
 * Plus a `usage_warning` line for each cap that today's calls have used 80% of, every hour until
 * the day resets. Never throws: a failed query must not stop the popular rebuild.
 *
 * With Anthropic the primary, Workers AI is only called as the backup, so each of today's ai_daily
 * calls is one Claude couldn't answer (with MODEL_FALLBACK_ON "limits": cap full, credit or usage
 * limit used up, a 429; with "any" also failures and no key). From 3 on, a `fallback_warning`
 * line every hour until 00:00 UTC, with the paid count so the msg can tell a full cap from a
 * failing Claude. It counts calls (retries included) over the whole UTC day, so it keeps firing
 * after Claude is back, and on a day MODEL_PROVIDER was workers-ai for a while it counts those
 * primary calls too.
 */
export async function logUsage(env: Env, now: Date): Promise<void> {
  const yesterday = daysBefore(now, 1);
  const read = async (table: "ai_daily" | "paid_daily", days: string[]) => {
    const { results } = await env.DB.prepare(`SELECT day, n FROM ${table} WHERE day IN (?1, ?2)`)
      .bind(...days)
      .all<{ day: string; n: number }>();
    return Object.fromEntries(days.map((d) => [d, results.find((r) => r.day === d)?.n ?? 0]));
  };
  try {
    const free = await read("ai_daily", [utcDay(yesterday), utcDay(now)]);
    const paid = await read("paid_daily", [kstDay(yesterday), kstDay(now)]);
    log("usage", { free, paid });
    const { globalLimit, paidLimit } = dailyCaps(env);
    const today = [
      { kind: "free", n: free[utcDay(now)] ?? 0, cap: globalLimit },
      { kind: "paid", n: paid[kstDay(now)] ?? 0, cap: paidLimit },
    ];
    for (const u of today) {
      if (u.cap > 0 && u.n >= Math.ceil(u.cap * USAGE_WARNING_SHARE)) log("usage_warning", u);
    }
    // A typo in MODEL_PROVIDER throws here and ends up as usage_error.
    const backupCalls = free[utcDay(now)] ?? 0;
    if (primaryProvider(env) === "anthropic" && backupCalls >= FALLBACK_WARNING_CALLS) {
      // 00:00-09:00 KST the UTC day still holds yesterday evening's calls (KST), so a Claude cap that
      // filled last night shows up here too.
      const lastNight = utcDay(now) !== kstDay(now) ? { paid_yesterday: paid[kstDay(yesterday)] ?? 0 } : {};
      log("fallback_warning", { n: backupCalls, paid: paid[kstDay(now)] ?? 0, ...lastNight, cap: paidLimit });
    }
  } catch (err) {
    log("usage_error", { message: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Deletes rows whose time is up: per-person limit and dedupe rows from finished KST days,
 * ai_daily past 7 days, paid_daily past 90 days. expression_daily is no longer touched: nothing
 * reads or writes it since 0006, and the next migration drops it (FOLLOW-UP). Expression
 * counts, all-time (expression_counts) and monthly (expression_monthly), are kept for good (owner
 * decision 2026-10-19, replacing "delete after 90 days unseen"), and so are blocks. Each statement runs on its own
 * (not one batch, which is a single transaction) so one failure doesn't stop the rest.
 */
export async function cleanupExpired(env: Env, now: Date): Promise<void> {
  const today = kstDay(now);
  const steps: [table: string, sql: string, before: string | number][] = [
    ["rate_limits", `DELETE FROM rate_limits WHERE day < ?1`, today],
    ["expression_seen", `DELETE FROM expression_seen WHERE day < ?1`, today],
    ["ai_daily", `DELETE FROM ai_daily WHERE day < ?1`, utcDay(daysBefore(now, AI_DAILY_RETENTION_DAYS))],
    ["paid_daily", `DELETE FROM paid_daily WHERE day < ?1`, kstDay(daysBefore(now, PAID_DAILY_RETENTION_DAYS))],
  ];
  const deleted: Record<string, number | "failed"> = {};
  for (const [table, sql, before] of steps) {
    try {
      deleted[table] = (await env.DB.prepare(sql).bind(before).run()).meta.changes;
    } catch (err) {
      deleted[table] = "failed";
      log("cleanup_error", { table, message: err instanceof Error ? err.message : String(err) });
    }
  }
  log("cleanup", { today, deleted });
}

function minCount(env: Env): number {
  return Math.max(1, Number(env.POPULAR_MIN_COUNT) || 3);
}

/**
 * Top 10 expressions of one direction in one KST month, by that month's count (once per person
 * per day). Expressions flagged unlistable (contact info in the term), those the owner blocked,
 * and those below POPULAR_MIN_COUNT are left out. Ties go to the most recently seen. Blocking
 * moves the expression_counts row away, so the blocked_expressions check only matters for a
 * count that raced the block and put a row back. The expression_monthly_rank index (month,
 * direction, n) means only rows at or above POPULAR_MIN_COUNT are read.
 */
async function topOfMonth(env: Env, direction: Direction, month: string) {
  const { results } = await env.DB.prepare(
    `SELECT e.display AS text, m.n AS count
       FROM expression_monthly m
       JOIN expression_counts e ON e.key = m.key
      WHERE m.month = ?1 AND m.direction = ?2 AND m.n >= ?3 AND e.listable = 1
        AND m.key NOT IN (SELECT key FROM blocked_expressions)
      ORDER BY m.n DESC, e.last_seen DESC
      LIMIT ?4`,
  )
    .bind(month, direction, minCount(env), TOP_N)
    .all<PopularItem>();
  return results;
}

/**
 * This KST month's top 10 per language → KV popular.json (owner decision 2026-10-19). A language
 * with no entry yet this month (early on the 1st) shows last month's list, labeled with its month.
 * Monthly counts are kept for good, so a past month's list can be rebuilt the same way.
 */
export async function rebuildPopular(env: Env, now: Date): Promise<PopularPayload> {
  const month = kstMonth(now);
  const lists: PopularList[] = [];
  for (const direction of DIRECTIONS) {
    let shown = month;
    let items = await topOfMonth(env, direction, month);
    if (!items.length) {
      shown = previousMonth(month);
      items = await topOfMonth(env, direction, shown);
      if (!items.length) shown = month;
    }
    lists.push({ direction, month: shown, items });
  }

  const payload: PopularPayload = { generated_at: now.toISOString(), lists };
  await env.CACHE.put(POPULAR_KEY, JSON.stringify(payload));
  log("popular_rebuilt", { month, lists: lists.map((l) => ({ direction: l.direction, month: l.month, items: l.items.length })) });
  return payload;
}

/** GET /api/popular. A payload from before the monthly lists (no `lists`) reads as none yet. */
export async function handlePopular(env: Env): Promise<Response> {
  const payload = await env.CACHE.get<PopularPayload>(POPULAR_KEY, { type: "json", cacheTtl: 300 });
  return json(Array.isArray(payload?.lists) ? payload : EMPTY, 200, {
    "cache-control": "public, max-age=300",
  });
}
