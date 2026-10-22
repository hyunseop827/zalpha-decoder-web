// The KV key behind `npm run uncache` (scripts/uncache.mjs), kept here so worker/test/uncache.test.ts
// checks it against the Worker. Node runs this file with type stripping, so imports name the .ts
// file.
import { inputKeys } from "../worker/keys.ts";
import { type Direction, detectDirection, normalizeInput } from "../worker/text.ts";

export interface UncacheTarget {
  /** The sentence as handleDecode sees it: trimmed, whitespace collapsed. */
  text: string;
  direction: Direction;
  /** The direction came from detectDirection, as for a visitor who left the toggle on auto. */
  detected: boolean;
  /** "<direction>:<hash>", the key in the Worker's logs. */
  countKey: string;
  /** "r:<prompt version>:<countKey>", the KV result cache key. */
  cacheKey: string;
}

/**
 * The cache key handleDecode (worker/handle-decode.ts) uses for this sentence: the text trimmed and
 * whitespace-collapsed, the direction detected from it unless given, then inputKeys on the
 * normalized text. Null when the sentence normalizes to nothing (the Worker refuses it).
 */
export async function uncacheTarget(sentence: string, direction?: Direction): Promise<UncacheTarget | null> {
  const text = sentence.trim().replace(/\s+/g, " ");
  const normalized = normalizeInput(text);
  if (!normalized) return null;
  const d = direction ?? detectDirection(text);
  return { text, direction: d, detected: !direction, ...(await inputKeys(d, normalized)) };
}
