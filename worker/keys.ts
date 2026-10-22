// The .ts extensions let Node run this file with type stripping (scripts/uncache-key.ts imports it).
import { PROMPT_VERSION } from "./prompt-version.ts";
import { type Direction, normalizeInput } from "./text.ts";

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer, bytes: number): string {
  return [...new Uint8Array(buffer).slice(0, bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text: string, bytes = 16): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)), bytes);
}

/**
 * countKey  = "<direction>:<hash>"            — stable across prompt versions
 * cacheKey  = "r:<prompt version>:<countKey>"  — KV result cache
 * Hashing keeps keys under KV's 512-byte limit for any input length.
 */
export async function inputKeys(direction: Direction, normalized: string) {
  const countKey = `${direction}:${await sha256Hex(normalized)}`;
  return { countKey, cacheKey: `r:${PROMPT_VERSION}:${countKey}` };
}

/**
 * Popular-list key for one expression (a model-returned term): "<direction>:<sha256(normalized term)>".
 * Same expression in different sentences → same key. Null when the term normalizes to nothing.
 */
export async function expressionKey(direction: Direction, term: string): Promise<string | null> {
  const normalized = normalizeInput(term);
  return normalized ? `${direction}:${await sha256Hex(normalized)}` : null;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)), 16);
}

/**
 * HMAC(secret, day + IP) for the per-person daily limit. `day` is the KST day, so the hash
 * rotates at Korean midnight and can't be followed across days. Pass `ipIdentity(ip)`.
 */
export function dailyIpHash(secret: string, day: string, ip: string): Promise<string> {
  return hmacHex(secret, `${day}|${ip}`);
}

/**
 * HMAC(secret, day + IP + expression key): "this person already counted this expression today".
 * Stored as this single hash only, so D1 never holds an IP, an IP hash next to a key, or the input.
 */
export function expressionSeenHash(secret: string, day: string, ip: string, key: string): Promise<string> {
  return hmacHex(secret, `${day}|${ip}|${key}`);
}

/**
 * Who counts as one person: an IPv4 address as is; an IPv6 address cut to its /64 prefix,
 * because one home or phone connection usually gets a whole /64 and can rotate within it.
 * "2001:db8:1:2::a" and "2001:0db8:1:2:ffff::1" are both "2001:db8:1:2::/64".
 * Anything unparsable is returned as given (still hashed, just not grouped).
 */
export function ipIdentity(ip: string): string {
  const addr = ip.trim().toLowerCase().replace(/%.*$/, ""); // drop a zone id ("fe80::1%eth0")
  if (!addr.includes(":")) return addr;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr);
  if (mapped) return mapped[1]!; // IPv4-mapped IPv6 is really an IPv4 client

  const halves = addr.split("::");
  if (halves.length > 2) return addr;
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  // An embedded IPv4 tail ("::ffff:1.2.3.4" style) fills two hextets.
  const width = [...head, ...tail].reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0);
  const missing = 8 - width;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return addr;

  const full = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const prefix = full.slice(0, 4);
  if (!prefix.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return addr;
  return `${prefix.map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}
