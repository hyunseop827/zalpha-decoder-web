-- Monthly count per expression (owner decision 2026-10-19: popular list by calendar month and
-- language, counts kept for good). countExpressions bumps it next to expression_counts, once per
-- person per KST day, so the hourly rebuild reads one row per expression (and only the top of the
-- rank index) instead of one row per (day, expression). Never deleted, so any past month's list
-- can be rebuilt from it. Additive only: expression_daily stays until a later migration drops it
-- (the code deployed before this one still writes it).
CREATE TABLE expression_monthly (
  month     TEXT    NOT NULL,             -- "YYYY-MM" (KST)
  key       TEXT    NOT NULL,             -- "<direction>:<sha256(normalized term)>", as in expression_counts
  direction TEXT    NOT NULL,             -- en-ko: English expressions, ko-en: Korean expressions
  n         INTEGER NOT NULL DEFAULT 0,   -- once per person per KST day
  PRIMARY KEY (month, key)
);

-- "Top of this month in one language": read from the largest n down.
CREATE INDEX expression_monthly_rank ON expression_monthly (month, direction, n);

-- The months counted so far (expression_daily keeps 90 days).
INSERT INTO expression_monthly (month, key, direction, n)
SELECT substr(day, 1, 7), key, substr(key, 1, instr(key, ':') - 1), SUM(n)
  FROM expression_daily
 GROUP BY substr(day, 1, 7), key;
