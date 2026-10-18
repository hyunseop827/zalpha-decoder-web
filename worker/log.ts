/**
 * One JSON line per event, visible in `wrangler tail` and Workers Logs.
 * Never pass raw input text here: logs identify inputs by key hash only.
 */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}
