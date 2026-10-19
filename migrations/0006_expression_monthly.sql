-- Monthly count per expression (owner decision 2026-10-19: popular list by calendar month and
-- language, counts kept for good). countExpressions bumps it next to expression_counts, once per
-- person per KST day, so the hourly rebuild reads one row per expression (and only the top of the
-- rank index) instead of one row per (day, expression). Never deleted, so any past month's list
-- can be rebuilt from it. Additive only: expression_daily stays until a later migration drops it
-- (the code deployed before this one still writes it; the triggers below carry those writes over).
CREATE TABLE expression_monthly (
  month     TEXT    NOT NULL,             -- "YYYY-MM" (KST)
  key       TEXT    NOT NULL,             -- "<direction>:<sha256(normalized term)>", as in expression_counts
  direction TEXT    NOT NULL,             -- en-ko: English expressions, ko-en: Korean expressions
  n         INTEGER NOT NULL DEFAULT 0,   -- once per person per KST day
  PRIMARY KEY (month, key)
);

-- "Top of this month in one language": read from the largest n down.
CREATE INDEX expression_monthly_rank ON expression_monthly (month, direction, n);

-- Until expression_daily is dropped, whatever an older Worker still writes there (in the minutes
-- between this migration and the new code going live, or after a rollback) is mirrored here, so
-- no count is lost. The new code doesn't write expression_daily, so nothing is counted twice; the
-- cron's DELETE of old rows fires neither trigger.
CREATE TRIGGER expression_daily_insert_to_monthly AFTER INSERT ON expression_daily
BEGIN
  INSERT INTO expression_monthly (month, key, direction, n)
  VALUES (substr(NEW.day, 1, 7), NEW.key, substr(NEW.key, 1, instr(NEW.key, ':') - 1), NEW.n)
  ON CONFLICT(month, key) DO UPDATE SET n = n + excluded.n;
END;

CREATE TRIGGER expression_daily_update_to_monthly AFTER UPDATE OF n ON expression_daily
BEGIN
  INSERT INTO expression_monthly (month, key, direction, n)
  VALUES (substr(NEW.day, 1, 7), NEW.key, substr(NEW.key, 1, instr(NEW.key, ':') - 1), NEW.n - OLD.n)
  ON CONFLICT(month, key) DO UPDATE SET n = n + excluded.n;
END;

-- The months counted so far (expression_daily keeps 90 days). The migration runs as one request,
-- so no write lands between the triggers and this copy.
INSERT INTO expression_monthly (month, key, direction, n)
SELECT substr(day, 1, 7), key, substr(key, 1, instr(key, ':') - 1), SUM(n)
  FROM expression_daily
 GROUP BY substr(day, 1, 7), key;
