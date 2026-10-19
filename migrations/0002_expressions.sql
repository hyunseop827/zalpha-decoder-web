-- Popular list by expression (model-returned terms like "no cap"), not whole input sentences.
-- Additive only. term_counts and daily_counts from 0001 are no longer written; a later
-- migration drops them. rate_limits from 0001 is still used, now keyed by the KST day.
-- "KST day" = YYYY-MM-DD in Korea (UTC+9), so counts and limits reset at Korean midnight.

-- All-time count per expression. `key` is "<direction>:<sha256(normalized term)>", so the same
-- expression in different sentences shares one row.
CREATE TABLE expression_counts (
  key        TEXT PRIMARY KEY,
  direction  TEXT    NOT NULL,
  display    TEXT    NOT NULL,            -- first-seen term as the model wrote it, shown in the popular list
  total      INTEGER NOT NULL DEFAULT 0,
  listable   INTEGER NOT NULL DEFAULT 1,  -- 0 = never show in popular (contact info in the term, manual block)
  first_seen INTEGER NOT NULL,            -- unix seconds
  last_seen  INTEGER NOT NULL
);

-- Per-KST-day count, used for the 7-day popular window. Kept 90 days by the hourly cron.
CREATE TABLE expression_daily (
  day TEXT    NOT NULL,
  key TEXT    NOT NULL,
  n   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);

-- One row per (person, expression, KST day) already counted, so one person adds at most 1 to
-- an expression per day. `seen` is HMAC(secret, day|IP|key), the only form stored: no IP, no IP
-- hash beside a key, no input text. Rows are deleted by the hourly cron once their day has ended.
CREATE TABLE expression_seen (
  day  TEXT NOT NULL,
  seen TEXT NOT NULL,
  PRIMARY KEY (day, seen)
);

-- Model calls across everyone per UTC day, capped by GLOBAL_DAILY_LIMIT. UTC because Workers AI's
-- free allocation resets at 00:00 UTC. Kept 7 days.
CREATE TABLE ai_daily (
  day TEXT    PRIMARY KEY,
  n   INTEGER NOT NULL DEFAULT 0
);
