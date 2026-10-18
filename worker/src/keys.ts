import { PROMPT_VERSION } from "./decode";
import type { Direction } from "./text";

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer, bytes: number): string {
  return [...new Uint8Array(buffer).slice(0, bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text: string, bytes = 16): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)), bytes);
}

/**
 * countKey  = "<direction>:<hash>"            — stable across prompt versions (D1 counts)
 * cacheKey  = "r:<prompt version>:<countKey>"  — KV result cache
 * Hashing keeps keys under KV's 512-byte limit for any input length.
 */
export async function inputKeys(direction: Direction, normalized: string) {
  const countKey = `${direction}:${await sha256Hex(normalized)}`;
  return { countKey, cacheKey: `r:${PROMPT_VERSION}:${countKey}` };
}

/** HMAC(secret, day + IP). Rotates every UTC day, so a hash can't be followed across days. */
export async function dailyIpHash(secret: string, day: string, ip: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${day}|${ip}`)), 16);
}
