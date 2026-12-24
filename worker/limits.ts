const DEFAULT_DAILY_LIMIT = 30;
const DEFAULT_GLOBAL_DAILY_LIMIT = 400;
// Paid calls cost money, so a missing or invalid PAID_DAILY_LIMIT means none (wrangler.jsonc sets 0
// as well since 2026-12-22; it was 3000). With Anthropic as the primary that pauses new decodes.
const DEFAULT_PAID_DAILY_LIMIT = 0;

/** DAILY_LIMIT (per person), GLOBAL_DAILY_LIMIT (Workers AI calls) and PAID_DAILY_LIMIT (Anthropic calls), parsed. */
export function dailyCaps(env: Env) {
  return {
    limit: parseLimit(env.DAILY_LIMIT, DEFAULT_DAILY_LIMIT),
    globalLimit: parseLimit(env.GLOBAL_DAILY_LIMIT, DEFAULT_GLOBAL_DAILY_LIMIT),
    paidLimit: parseLimit(env.PAID_DAILY_LIMIT, DEFAULT_PAID_DAILY_LIMIT),
  };
}

/** Whole numbers only; "0" is a real value (pause). Empty or invalid falls back to the default. */
export function parseLimit(value: string | undefined, fallback: number): number {
  const trimmed = (value ?? "").trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : fallback;
}
