import { json } from "./http";
import { log } from "./log";
import { utcDay } from "./text";

export const POPULAR_KEY = "popular.json";
const WINDOW_DAYS = 7;
const TOP_N = 10;
const DAILY_RETENTION_DAYS = 90; // kept for the later day/week/month tabs

export interface PopularItem {
  text: string;
  direction: string;
  count: number;
}

export interface PopularPayload {
  generated_at: string | null;
  window_days: number;
  items: PopularItem[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Cron (hourly): top 10 inputs of the last 7 UTC days (today included) → KV popular.json.
 * Entries flagged unlistable (caution set, contact info) and entries below
 * POPULAR_MIN_COUNT are left out. Also deletes IP-hash rows from finished days.
 */
export async function rebuildPopular(env: Env, now: Date): Promise<PopularPayload> {
  const since = utcDay(new Date(now.getTime() - (WINDOW_DAYS - 1) * DAY_MS));
  const minCount = Math.max(1, Number(env.POPULAR_MIN_COUNT) || 3);

  const { results } = await env.DB.prepare(
    `SELECT t.display AS text, t.direction AS direction, SUM(d.n) AS count
       FROM daily_counts d
       JOIN term_counts t ON t.key = d.key
      WHERE d.day >= ?1 AND t.listable = 1
      GROUP BY d.key
     HAVING count >= ?2
      ORDER BY count DESC, MAX(t.last_seen) DESC
      LIMIT ?3`,
  )
    .bind(since, minCount, TOP_N)
    .all<PopularItem>();

  const payload: PopularPayload = { generated_at: now.toISOString(), window_days: WINDOW_DAYS, items: results };
  await env.CACHE.put(POPULAR_KEY, JSON.stringify(payload));

  const today = utcDay(now);
  const [limits, daily] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM rate_limits WHERE day < ?1`).bind(today),
    env.DB.prepare(`DELETE FROM daily_counts WHERE day < ?1`).bind(
      utcDay(new Date(now.getTime() - DAILY_RETENTION_DAYS * DAY_MS)),
    ),
  ]);
  log("popular_rebuilt", {
    items: results.length,
    since,
    deleted_rate_limits: limits?.meta.changes,
    deleted_daily: daily?.meta.changes,
  });
  return payload;
}

/** GET /api/popular */
export async function handlePopular(env: Env): Promise<Response> {
  const payload = await env.CACHE.get<PopularPayload>(POPULAR_KEY, { type: "json", cacheTtl: 300 });
  return json(payload ?? { generated_at: null, window_days: WINDOW_DAYS, items: [] }, 200, {
    "cache-control": "public, max-age=300",
  });
}
