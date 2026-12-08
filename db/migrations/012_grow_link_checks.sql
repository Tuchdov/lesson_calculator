-- When the daily sweep last asked Grow about a ready link, so each run checks
-- the least recently checked links first.
ALTER TABLE payment_requests ADD COLUMN grow_checked_at INTEGER;
