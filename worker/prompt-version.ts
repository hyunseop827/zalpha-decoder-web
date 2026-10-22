// Its own file so Node scripts can import worker/keys.ts (npm run uncache works out cache keys with
// it): worker/decode.ts pulls in the prompt .md, which only Wrangler and Vite can load.

/**
 * Bump when prompts/decode.md, the output schema, or normalizeInput changes; old cache entries
 * are then ignored. 4: normalizeInput stopped merging "1000"/"100", ":)"/":(", "he'll"/"hell".
 * 5: no emoji, no guessed origins, keep hedges, one subject in ko-en, stricter exact_match.
 * 6: five checks up front, meme = the casual meaning in slang, v5's quoted bad examples removed.
 */
export const PROMPT_VERSION = "6";
