// Wrangler calls shared by the owner commands (scripts/expressions.mjs, scripts/uncache.mjs).
import { spawnSync } from "node:child_process";

/** Runs wrangler and returns its stdout. Throws with the end of its output when it fails. */
export function wrangler(args) {
  const run = spawnSync("npx", ["wrangler", ...args], { encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${(run.stdout + run.stderr).trim().slice(-1500)}`);
  }
  return run.stdout;
}

/** A value in the CACHE namespace as text, or null when there is none. `where`: --local or --remote. */
export function getCached(key, where) {
  let raw;
  try {
    raw = wrangler(["kv", "key", "get", key, "--binding", "CACHE", where, "--text"]);
  } catch (err) {
    // --remote fails with a 404 for a missing key; --local prints "Value not found".
    if (/\b404\b|not found/i.test(String(err))) return null;
    throw err;
  }
  return raw.trim() === "Value not found" ? null : raw;
}
