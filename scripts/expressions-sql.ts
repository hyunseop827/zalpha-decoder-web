// Owner commands for popular-list expressions (takedown, all-time ranking): the keys and SQL behind
// scripts/expressions.mjs, kept here so worker/test/block.test.ts runs the same statements against
// a test D1. Node runs this file with type stripping, so imports name the .ts file.
// expressionKeyFor copies expressionKey (worker/keys.ts) from when keys.ts still pulled in the
// prompt .md, which Node can't load; block.test.ts checks the two agree.
import { DIRECTIONS, type Direction, normalizeInput } from "../worker/text.ts";

/**
 * The same key as expressionKey() in worker/keys.ts: "<direction>:<sha256(normalized term)>",
 * first 16 bytes in hex. Null when the term normalizes to nothing.
 */
export async function expressionKeyFor(direction: Direction, term: string): Promise<string | null> {
  const normalized = normalizeInput(term);
  if (!normalized) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hex = [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${direction}:${hex}`;
}

export interface BlockTarget {
  /** As the owner typed it; stored for a direction nobody had counted it in yet. */
  term: string;
  /**
   * The term's key in both directions. Both are always blocked: English slang inside a Korean
   * sentence ("이 노래 slaps") is counted under ko-en, and the UI lets anyone flip the direction.
   */
  keys: Record<Direction, string>;
}

export const MAX_TERM_CHARS = 60; // the model's terms are capped at 60 too (worker/schema.ts)

export async function blockTarget(term: string): Promise<BlockTarget | null> {
  const trimmed = term.trim();
  if (!trimmed || [...trimmed].length > MAX_TERM_CHARS) return null;
  const keys = {} as Record<Direction, string>;
  for (const d of DIRECTIONS) {
    const key = await expressionKeyFor(d, trimmed);
    if (!key) return null;
    keys[d] = key;
  }
  return { term: trimmed, keys };
}

/** SQL string literal. wrangler d1 execute takes no bound parameters. */
const q = (value: string) => `'${value.replaceAll("'", "''")}'`;
const keyList = (t: BlockTarget) => DIRECTIONS.map((d) => q(t.keys[d])).join(", ");

function seconds(now: number): number {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error(`bad timestamp: ${now}`);
  return now;
}

/** Rows to report before acting: [counted rows, blocked rows]. */
export function lookupStatements(t: BlockTarget): string[] {
  return [
    `SELECT key, direction, display, total FROM expression_counts WHERE key IN (${keyList(t)})`,
    `SELECT key, direction, display, total, blocked_at FROM blocked_expressions WHERE key IN (${keyList(t)})`,
  ];
}

/**
 * Moves the term's expression_counts rows to blocked_expressions, totals included, then blocks
 * each direction nobody has counted it in yet with a total-0 row, so it is never counted in
 * either direction. Safe to run twice: a row already blocked keeps the larger total rather than
 * the sum, since a re-run after a partial failure copies the same row again.
 */
export function blockStatements(t: BlockTarget, now: number): string[] {
  const at = seconds(now);
  return [
    `INSERT INTO blocked_expressions (key, direction, display, total, listable, first_seen, last_seen, blocked_at)
     SELECT key, direction, display, total, listable, first_seen, last_seen, ${at}
       FROM expression_counts WHERE key IN (${keyList(t)})
     ON CONFLICT(key) DO UPDATE SET
       total = MAX(blocked_expressions.total, excluded.total),
       first_seen = MIN(blocked_expressions.first_seen, excluded.first_seen),
       last_seen = MAX(blocked_expressions.last_seen, excluded.last_seen)`,
    `INSERT INTO blocked_expressions (key, direction, display, total, listable, first_seen, last_seen, blocked_at)
     VALUES ${DIRECTIONS.map((d) => `(${q(t.keys[d])}, ${q(d)}, ${q(t.term)}, 0, 1, ${at}, ${at}, ${at})`).join(", ")}
     ON CONFLICT(key) DO NOTHING`,
    `DELETE FROM expression_counts WHERE key IN (${keyList(t)})`,
  ];
}

/**
 * Puts blocked rows back into expression_counts as they were (all-time counts are never deleted,
 * so a long block loses nothing). A direction nobody had counted (total 0) is just lifted. Its
 * monthly counts (expression_monthly) never left, so it rejoins the popular list at the next
 * hourly rebuild if this month's count is high enough.
 */
export function unblockStatements(t: BlockTarget): string[] {
  return [
    `INSERT INTO expression_counts (key, direction, display, total, listable, first_seen, last_seen)
     SELECT key, direction, display, total, listable, first_seen, last_seen
       FROM blocked_expressions WHERE key IN (${keyList(t)}) AND total > 0
     ON CONFLICT(key) DO UPDATE SET
       total = MAX(expression_counts.total, excluded.total),
       listable = MIN(expression_counts.listable, excluded.listable),
       first_seen = MIN(expression_counts.first_seen, excluded.first_seen),
       last_seen = MAX(expression_counts.last_seen, excluded.last_seen)`,
    `DELETE FROM blocked_expressions WHERE key IN (${keyList(t)})`,
  ];
}

/**
 * All-time ranking per direction: expression_counts.total, which goes up once per person per KST
 * day and is never reset or deleted. Blocked expressions are left out, also if a count (or a
 * Worker from before blocking) put a row back after the block.
 */
export function topStatement(perDirection: number): string {
  if (!Number.isSafeInteger(perDirection) || perDirection < 1) throw new Error(`bad limit: ${perDirection}`);
  return `SELECT direction, display, total, listable, last_seen FROM (
     SELECT *, ROW_NUMBER() OVER (PARTITION BY direction ORDER BY total DESC, last_seen DESC) AS rank
       FROM expression_counts
      WHERE key NOT IN (SELECT key FROM blocked_expressions))
    WHERE rank <= ${perDirection} ORDER BY direction, rank`;
}

export const LIST_BLOCKED = `SELECT key, direction, display, total, blocked_at FROM blocked_expressions ORDER BY blocked_at DESC, key`;

export interface BlockedRow {
  key: string;
  direction: Direction;
  display: string;
  total: number;
  blocked_at: number;
}

export interface BlockedExpression {
  display: string;
  /** Count per direction when it was blocked; directions nobody had counted it in are left out. */
  totals: Partial<Record<Direction, number>>;
  blocked_at: number;
}

/** One entry per blocked expression (its rows share the hash after "<direction>:"), newest first. */
export function groupBlocked(rows: BlockedRow[]): BlockedExpression[] {
  const byHash = new Map<string, BlockedExpression & { best: number }>();
  for (const row of rows) {
    const hash = row.key.slice(row.key.indexOf(":") + 1);
    const entry = byHash.get(hash) ?? { display: row.display, totals: {}, blocked_at: row.blocked_at, best: -1 };
    if (row.total > 0) entry.totals[row.direction] = row.total;
    if (row.total > entry.best) Object.assign(entry, { display: row.display, best: row.total });
    entry.blocked_at = Math.min(entry.blocked_at, row.blocked_at);
    byHash.set(hash, entry);
  }
  return [...byHash.values()]
    .sort((a, b) => b.blocked_at - a.blocked_at)
    .map(({ best: _, ...entry }) => entry);
}
