import { daysBefore, kstDay, utcDay } from "./day";
import { dailyCaps } from "./handle-decode";
import { json } from "./http";
import { log } from "./log";

export const POPULAR_KEY = "popular.json";
const WINDOW_DAYS = 7;
const TOP_N = 10;
const DAILY_RETENTION_DAYS = 90; // kept for the later day/week/month tabs
const AI_DAILY_RETENTION_DAYS = 7;
const PAID_DAILY_RETENTION_DAYS = 90;
const EXPRESSION_RETENTION_DAYS = 90;

export interface PopularItem {
  /** The expression as first seen (a model-returned term like "no cap"), not a whole input. */
  text: string;
  direction: string;
  count: number;
}

export interface PopularPayload {
  generated_at: string | null;
  window_days: number;
  items: PopularItem[];
}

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

/**
 * One `usage` line: model calls yesterday and today, keyed by day. `free` is ai_daily (UTC days,
 * GLOBAL_DAILY_LIMIT), `paid` is paid_daily (KST days, PAID_DAILY_LIMIT). A day with no calls is 0.
 * Plus a `usage_warning` line for each cap that today's calls have used 80% of, every hour until
 * the day resets. Never throws: a failed query must not stop the popular rebuild.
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
  } catch (err) {
    log("usage_error", { message: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Deletes rows whose time is up: per-person limit and dedupe rows from finished KST days,
 * expression_daily past 90 days, expressions nobody counted for 90 days (owner decision
 * 2026-10-19), ai_daily past 7 days, paid_daily past 90 days. Each statement runs on its own
 * (not one batch, which is a single transaction) so one failure doesn't stop the rest.
 */
export async function cleanupExpired(env: Env, now: Date): Promise<void> {
  const today = kstDay(now);
  const steps: [table: string, sql: string, before: string | number][] = [
    ["rate_limits", `DELETE FROM rate_limits WHERE day < ?1`, today],
    ["expression_seen", `DELETE FROM expression_seen WHERE day < ?1`, today],
    ["expression_daily", `DELETE FROM expression_daily WHERE day < ?1`, kstDay(daysBefore(now, DAILY_RETENTION_DAYS))],
    ["ai_daily", `DELETE FROM ai_daily WHERE day < ?1`, utcDay(daysBefore(now, AI_DAILY_RETENTION_DAYS))],
    ["paid_daily", `DELETE FROM paid_daily WHERE day < ?1`, kstDay(daysBefore(now, PAID_DAILY_RETENTION_DAYS))],
    [
      "expression_counts",
      `DELETE FROM expression_counts WHERE last_seen < ?1`,
      Math.floor(daysBefore(now, EXPRESSION_RETENTION_DAYS).getTime() / 1000),
    ],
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

/**
 * Top 10 expressions of the last 7 KST days (today included) → KV popular.json.
 * Expressions flagged unlistable (contact info in the term), those the owner blocked, and those
 * below POPULAR_MIN_COUNT are left out. Ties go to the most recently seen. Blocking moves the
 * expression_counts row away, so the blocked_expressions check only matters for a count that
 * raced the block and put a row back.
 */
export async function rebuildPopular(env: Env, now: Date): Promise<PopularPayload> {
  const since = kstDay(daysBefore(now, WINDOW_DAYS - 1));
  const minCount = Math.max(1, Number(env.POPULAR_MIN_COUNT) || 3);

  const { results } = await env.DB.prepare(
    `SELECT e.display AS text, e.direction AS direction, SUM(d.n) AS count
       FROM expression_daily d
       JOIN expression_counts e ON e.key = d.key
      WHERE d.day >= ?1 AND e.listable = 1
        AND d.key NOT IN (SELECT key FROM blocked_expressions)
      GROUP BY d.key
     HAVING count >= ?2
      ORDER BY count DESC, MAX(e.last_seen) DESC
      LIMIT ?3`,
  )
    .bind(since, minCount, TOP_N)
    .all<PopularItem>();

  const payload: PopularPayload = { generated_at: now.toISOString(), window_days: WINDOW_DAYS, items: results };
  await env.CACHE.put(POPULAR_KEY, JSON.stringify(payload));
  log("popular_rebuilt", { items: results.length, since });
  return payload;
}

/** GET /api/popular */
export async function handlePopular(env: Env): Promise<Response> {
  const payload = await env.CACHE.get<PopularPayload>(POPULAR_KEY, { type: "json", cacheTtl: 300 });
  return json(payload ?? { generated_at: null, window_days: WINDOW_DAYS, items: [] }, 200, {
    "cache-control": "public, max-age=300",
  });
}
