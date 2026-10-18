import type { Direction } from "./text";

export interface CountInput {
  key: string;
  direction: Direction;
  display: string;
  listable: boolean;
  day: string;
  now: number; // unix seconds
}

/** count:<key> and daily:<day>:<key>, incremented atomically in one batch. */
export async function incrementCounts(db: D1Database, c: CountInput): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO term_counts (key, direction, display, total, listable, first_seen, last_seen)
         VALUES (?1, ?2, ?3, 1, ?4, ?5, ?5)
         ON CONFLICT(key) DO UPDATE SET
           total = total + 1,
           listable = MIN(listable, excluded.listable),
           last_seen = excluded.last_seen`,
      )
      .bind(c.key, c.direction, c.display, c.listable ? 1 : 0, c.now),
    db
      .prepare(
        `INSERT INTO daily_counts (day, key, n) VALUES (?1, ?2, 1)
         ON CONFLICT(day, key) DO UPDATE SET n = n + 1`,
      )
      .bind(c.day, c.key),
  ]);
}

/** Records one model call for this IP hash today and returns today's total including it. */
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
