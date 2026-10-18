-- count:<key> — all-time count per input. `key` is "<direction>:<sha256(normalized input)>".
CREATE TABLE term_counts (
  key        TEXT PRIMARY KEY,
  direction  TEXT    NOT NULL,
  display    TEXT    NOT NULL,            -- first-seen input text, shown in the popular list
  total      INTEGER NOT NULL DEFAULT 0,
  listable   INTEGER NOT NULL DEFAULT 1,  -- 0 = never show in popular (caution set, contact info, manual block)
  first_seen INTEGER NOT NULL,            -- unix seconds
  last_seen  INTEGER NOT NULL
);

-- daily:<YYYY-MM-DD>:<key> — per-UTC-day count, used for the 7-day popular window.
CREATE TABLE daily_counts (
  day TEXT    NOT NULL,
  key TEXT    NOT NULL,
  n   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);

-- Model calls per IP hash per UTC day. The hash is an HMAC over (day, IP) with a secret,
-- so it rotates daily and cannot be joined across days. Rows are deleted by the hourly
-- cron once their day has ended.
CREATE TABLE rate_limits (
  day     TEXT    NOT NULL,
  ip_hash TEXT    NOT NULL,
  n       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, ip_hash)
);
