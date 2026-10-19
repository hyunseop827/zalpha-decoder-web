-- Each KST month's final popular lists (owner decision 2026-10-19: popular list by calendar month
-- and language). Saved by the hourly cron once the month is over, because expression_daily, the
-- lists' source, is deleted after 90 days. Kept for good, for a later "past months" view.
-- Additive only; nothing from 0001-0005 changes.
--
-- An expression blocked after its month was saved stays here; `key` lets a later view leave out
-- whatever is in blocked_expressions at that time.
CREATE TABLE popular_monthly (
  month     TEXT    NOT NULL,   -- "YYYY-MM" (KST)
  direction TEXT    NOT NULL,   -- en-ko: English expressions, ko-en: Korean expressions
  rank      INTEGER NOT NULL,   -- 1 = most counted
  key       TEXT    NOT NULL,   -- "<direction>:<sha256(normalized term)>", as in expression_counts
  display   TEXT    NOT NULL,
  count     INTEGER NOT NULL,   -- that month's count: once per person per KST day
  PRIMARY KEY (month, direction, rank)
);
