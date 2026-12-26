-- Migration 0035 (Partner API launch prerequisites, 2026-12)
--
-- The Partner API meters how much of the illuminance table a partner holds; a
-- subscription must not be the cheap way around it. Two additions, both read
-- and written by the member search only. DEPLOY ORDER: this migration first,
-- the Worker second. Without it a clicked application suggestion runs as an
-- ordinary search (its rows are not pinned) and nothing below is counted; no
-- search fails.

-- How much came back, beside how often the account asked. COUNTS ONLY, like
-- the rest of this table (0028): no query, no row code, no time of day.
--   illuminance_rows — rows with values sent to the account that day, added up
--                      per search (the same row in two searches counts twice).
--   pinned_codes     — distinct rows it opened by name (search_pin_daily).
ALTER TABLE search_usage_daily ADD COLUMN illuminance_rows INTEGER NOT NULL DEFAULT 0;
ALTER TABLE search_usage_daily ADD COLUMN pinned_codes INTEGER NOT NULL DEFAULT 0;

-- The day's allowance of rows opened by name: one row per (UTC day, account,
-- row). Same shape as partner_disclosures (0034), and for the same reason: the
-- insert itself decides, so parallel requests cannot all pass on one reading.
--
-- PRIVACY: WHICH application somebody opened is search content, which 0028
-- promised never to keep beside an identity. So code_hash is a digest, there is
-- no time of day, and the daily cron deletes each day once it is over; what
-- survives is the count above. Never join this to anything.
CREATE TABLE IF NOT EXISTS search_pin_daily (
  day       TEXT NOT NULL,       -- YYYY-MM-DD, UTC
  account   TEXT NOT NULL,       -- '<prod|stg>:<person uuid>'
  code_hash TEXT NOT NULL,       -- SHA-256 of day, account and row code
  PRIMARY KEY (day, account, code_hash)
) WITHOUT ROWID;
