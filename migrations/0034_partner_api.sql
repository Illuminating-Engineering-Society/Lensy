-- Migration 0034 (IES Lens Partner API v1, 2026-12)
--
-- Storage for the credentialed REST API at /api/partner/v1 — Phase 5 of the
-- product plan ("partner endpoints, API key management and metering"). Nothing
-- here is read until PARTNER_API = "on"; DEPLOY ORDER is this migration first,
-- the switch second. With the switch on and this migration missing, every
-- partner route answers 503 (never "allow").
--
-- PRIVACY: this is about PARTNERS (companies under contract), not IES members.
-- partner_requests.query is what a partner's server sent; end_user_hash is a
-- per-partner HMAC of an opaque id the partner chose, so it cannot be joined
-- across partners, to search_log (0005), or to search_usage_daily (0028).
--
-- TIMES are epoch SECONDS (INTEGER); every `day` is a UTC YYYY-MM-DD string.
--
-- Partners are never deleted, only suspended, and partner_disclosures is never
-- pruned: the ledger is the only record of how much of the dataset a partner
-- already holds, and deleting it would hand them the whole budget again.

-- One row per company under agreement. The budget columns (illum_*, passage_*)
-- accept NULL = unlimited, which only staff can set; the request quotas do not.
CREATE TABLE IF NOT EXISTS partners (
  id                    TEXT PRIMARY KEY,        -- 'ptn_' + 12 base32 characters
  name                  TEXT NOT NULL,
  slug                  TEXT NOT NULL UNIQUE,
  contact_name          TEXT,
  contact_email         TEXT,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  preset                TEXT NOT NULL DEFAULT 'evaluation'
                          CHECK (preset IN ('evaluation', 'standard', 'enterprise', 'custom')),
  scopes                TEXT NOT NULL DEFAULT '',  -- comma list: catalog,outline,definitions,illuminance,passages
  -- Licence = these ids ∪ the standards of these collections; both NULL = every
  -- Active standard. '[]' is a licence to nothing, not to everything.
  standards_allowlist   TEXT,                    -- JSON array of standards.id
  collections           TEXT,                    -- JSON array of collection names
  ip_allowlist          TEXT,                    -- JSON array of CIDR; NULL or [] = any address
  -- Keys the HMAC behind record_id / passage_id and end_user_hash, so ids mean
  -- nothing outside this partner. Never leaves the Worker.
  id_salt               TEXT NOT NULL,
  snippet_chars         INTEGER NOT NULL DEFAULT 280,
  cache_ttl_hours       INTEGER NOT NULL DEFAULT 24,
  terms_version         TEXT,
  -- Request quotas (partner_counters).
  rate_per_minute       INTEGER NOT NULL DEFAULT 60,
  daily_requests        INTEGER NOT NULL DEFAULT 2000,
  monthly_requests      INTEGER NOT NULL DEFAULT 30000,
  -- Disclosure budgets (partner_disclosures), in units of NEW content.
  illum_daily_new       INTEGER DEFAULT 40,
  illum_30d_new         INTEGER DEFAULT 250,
  illum_coverage_cap    INTEGER DEFAULT 400,
  illum_per_standard_pct INTEGER DEFAULT 35,     -- % of that standard's Active rows
  passage_daily_new     INTEGER DEFAULT 60,
  passage_30d_new       INTEGER DEFAULT 400,
  passage_coverage_cap  INTEGER DEFAULT 1500,
  passage_per_standard  INTEGER DEFAULT 25,
  coverage_since        TEXT NOT NULL,           -- YYYY-MM-DD; moved only by an audited reset
  auto_suspend          INTEGER NOT NULL DEFAULT 1 CHECK (auto_suspend IN (0, 1)),
  agreement_ref         TEXT,
  agreement_ends        TEXT,                    -- YYYY-MM-DD, last day (UTC) keys work
  notes                 TEXT,
  created_at            INTEGER NOT NULL,
  created_by            TEXT,
  updated_at            INTEGER NOT NULL,
  updated_by            TEXT,
  suspended_at          INTEGER,
  suspended_by          TEXT,
  suspended_reason      TEXT
);

-- Credentials. Only the SHA-256 of the whole token is kept; the token itself is
-- shown once, when it is issued. Several live keys per partner allow rotation —
-- quotas and budgets are per partner, so a second key buys nothing.
CREATE TABLE IF NOT EXISTS partner_keys (
  id            TEXT PRIMARY KEY,                -- the keyId inside the token
  partner_id    TEXT NOT NULL REFERENCES partners(id),
  label         TEXT,
  key_hash      TEXT NOT NULL,
  last4         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at    INTEGER NOT NULL,
  created_by    TEXT,
  expires_at    INTEGER,                         -- NULL = does not expire
  revoked_at    INTEGER,
  revoked_by    TEXT,
  last_used_at  INTEGER,                         -- written at most every 5 minutes
  last_used_ip  TEXT
);

CREATE INDEX IF NOT EXISTS idx_partner_keys_partner ON partner_keys(partner_id);

-- Request quota counters. bucket is 'm:<epochMinute>', 'd:<YYYY-MM-DD>' or
-- 'M:<YYYY-MM>'. In D1 and not KV because the count has to be atomic: a KV
-- read-modify-write lets parallel requests all read the same number.
CREATE TABLE IF NOT EXISTS partner_counters (
  partner_id  TEXT NOT NULL,
  bucket      TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  expires_at  INTEGER NOT NULL,                  -- when the cron may purge it
  PRIMARY KEY (partner_id, bucket)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_partner_counters_expires ON partner_counters(expires_at);

-- The disclosure ledger: one row per distinct record a partner has been given.
-- record_key is a hash of the CONTENT (not of a row code, which shifts when a
-- standard is re-ingested), so re-ingesting does not charge a partner twice.
CREATE TABLE IF NOT EXISTS partner_disclosures (
  partner_id      TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('illuminance', 'passage')),
  record_key      TEXT NOT NULL,
  record_id       TEXT NOT NULL,                 -- the opaque id the partner sees
  standard_id     TEXT NOT NULL,
  units           INTEGER NOT NULL DEFAULT 1,    -- 2 for a merged lower/upper limit pair
  source_code     TEXT,                          -- applications.code at the time; staff tracing only
  first_seen_day  TEXT NOT NULL,
  last_seen_day   TEXT NOT NULL,
  hits            INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (partner_id, kind, record_key),
  UNIQUE (partner_id, record_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_partner_disclosures_day ON partner_disclosures(partner_id, kind, first_seen_day);
CREATE INDEX IF NOT EXISTS idx_partner_disclosures_standard ON partner_disclosures(partner_id, kind, standard_id);

-- One row per request that passed authentication and quota. Kept 90 days (daily
-- cron). Refused keys and 429s only reach the rollup below, so a flood of them
-- cannot fill this table.
CREATE TABLE IF NOT EXISTS partner_requests (
  id             TEXT PRIMARY KEY,               -- the X-Request-Id the caller saw
  ts             INTEGER NOT NULL,
  day            TEXT NOT NULL,
  partner_id     TEXT NOT NULL,
  key_id         TEXT,
  endpoint       TEXT NOT NULL,
  method         TEXT NOT NULL,
  status         INTEGER NOT NULL,
  error_code     TEXT,
  query          TEXT,                           -- first 200 characters
  filters        TEXT,                           -- JSON
  results        INTEGER NOT NULL DEFAULT 0,
  new_units      INTEGER NOT NULL DEFAULT 0,
  withheld       INTEGER NOT NULL DEFAULT 0,
  ip             TEXT,
  country        TEXT,
  user_agent     TEXT,                           -- first 120 characters
  end_user_hash  TEXT,
  ms             INTEGER
);

CREATE INDEX IF NOT EXISTS idx_partner_requests_partner_ts ON partner_requests(partner_id, ts);
CREATE INDEX IF NOT EXISTS idx_partner_requests_day ON partner_requests(day);

-- Daily rollups, kept for billing. Requests refused before the quota was spent
-- are counted under endpoint 'rejected:<error code>' with requests = 0, so
-- SUM(requests) is always the billable number. Refusals with no identifiable
-- partner have partner_id '-'.
CREATE TABLE IF NOT EXISTS partner_usage_daily (
  partner_id  TEXT NOT NULL,
  day         TEXT NOT NULL,
  endpoint    TEXT NOT NULL,
  requests    INTEGER NOT NULL DEFAULT 0,
  errors      INTEGER NOT NULL DEFAULT 0,
  results     INTEGER NOT NULL DEFAULT 0,
  new_records INTEGER NOT NULL DEFAULT 0,        -- a merged limit pair is 1 record, 2 units
  new_units   INTEGER NOT NULL DEFAULT 0,
  withheld    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (partner_id, day, endpoint)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_partner_usage_daily_day ON partner_usage_daily(day);

CREATE TABLE IF NOT EXISTS partner_usage_standard_daily (
  partner_id   TEXT NOT NULL,
  day          TEXT NOT NULL,
  standard_id  TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('illuminance', 'passage')),
  returns      INTEGER NOT NULL DEFAULT 0,       -- records returned, new or repeat
  new_records  INTEGER NOT NULL DEFAULT 0,
  new_units    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (partner_id, day, standard_id, kind)
) WITHOUT ROWID;

-- One alert per partner, day and kind (the UNIQUE is the dedupe). Budget kinds
-- carry the data group in their name — 'budget_80:passage' — so an alert about
-- passages cannot swallow the one about illuminance values.
CREATE TABLE IF NOT EXISTS partner_alerts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_id       TEXT NOT NULL,
  day              TEXT NOT NULL,
  kind             TEXT NOT NULL,
  severity         TEXT NOT NULL CHECK (severity IN ('info', 'warn', 'critical')),
  detail           TEXT,                         -- JSON
  created_at       INTEGER NOT NULL,
  acknowledged_at  INTEGER,
  acknowledged_by  TEXT,
  UNIQUE (partner_id, day, kind)
);

CREATE INDEX IF NOT EXISTS idx_partner_alerts_open ON partner_alerts(acknowledged_at, created_at);

-- Every administrative change: limits, scopes, keys, suspensions, coverage
-- resets. actor is the staff email, or 'system' for an automatic suspension.
CREATE TABLE IF NOT EXISTS partner_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  actor       TEXT NOT NULL,
  partner_id  TEXT NOT NULL,
  action      TEXT NOT NULL,
  detail      TEXT                               -- JSON
);

CREATE INDEX IF NOT EXISTS idx_partner_audit_partner ON partner_audit(partner_id, ts);
