-- Drops the whole-sentence counts from 0001. Nothing has read or written them since 0002 (the
-- popular list counts expressions), and they were emptied with the test data on 2026-10-19, so
-- no input sentence is left in D1. rate_limits from 0001 stays.
DROP TABLE IF EXISTS term_counts;
DROP TABLE IF EXISTS daily_counts;
