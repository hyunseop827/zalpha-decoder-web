-- Expressions the owner took off the popular list (`npm run block`, owner decision 2026-10-19).
-- Additive only; nothing from 0001-0004 changes.
--
-- Blocking moves the expression_counts row here, totals included, so `npm run unblock` can put it
-- back as it was. While a key is here, countExpressions skips it (no `seen` claim, no total, no
-- per-period count) and the popular rebuild leaves it out. Its old per-period counts stay
-- (numbers under the key hash only), so an unblocked expression comes back with them. Rows here
-- are never deleted by the cron: a block lasts until it is lifted.
CREATE TABLE blocked_expressions (
  key        TEXT PRIMARY KEY,                -- "<direction>:<sha256(normalized term)>", as in expression_counts
  direction  TEXT    NOT NULL,
  display    TEXT    NOT NULL,                -- for the owner's `npm run blocked` list and unblock only; never public
  total      INTEGER NOT NULL DEFAULT 0,      -- all-time count when blocked (0 = blocked before anyone counted it)
  listable   INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,                -- unix seconds
  last_seen  INTEGER NOT NULL,
  blocked_at INTEGER NOT NULL
);
