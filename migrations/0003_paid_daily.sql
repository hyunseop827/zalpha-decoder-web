-- Paid overflow (owner decision 2026-10-19): when the free model can't answer, one paid call
-- (+1 retry). Additive only; nothing from 0001/0002 changes.

-- Paid model calls across everyone per KST day, capped by PAID_DAILY_LIMIT. KST (not UTC like
-- ai_daily) because the owner budgets paid calls per Korean day. Kept 90 days by the hourly cron.
CREATE TABLE paid_daily (
  day TEXT    PRIMARY KEY,
  n   INTEGER NOT NULL DEFAULT 0
);
