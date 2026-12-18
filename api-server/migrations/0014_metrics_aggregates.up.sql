-- Durable hourly and daily metrics aggregates (Issue #2130).
-- Replaces the process-local hourlyMetrics / dailyMetrics Maps in
-- src/services/metrics.ts. Each flush ADDS the unflushed deltas to these rows
-- (counts sum, unique sets union), so several API replicas writing to the same
-- database merge their activity instead of overwriting each other.

CREATE TABLE IF NOT EXISTS metrics_hourly_buckets (
  bucket_date       DATE NOT NULL,
  bucket_hour       SMALLINT NOT NULL CHECK (bucket_hour BETWEEN 0 AND 23),
  issued_count      BIGINT NOT NULL DEFAULT 0,
  attested_count    BIGINT NOT NULL DEFAULT 0,
  revoked_count     BIGINT NOT NULL DEFAULT 0,
  suspended_count   BIGINT NOT NULL DEFAULT 0,
  verified_count    BIGINT NOT NULL DEFAULT 0,
  unique_issuers    TEXT[] NOT NULL DEFAULT '{}',
  unique_subjects   TEXT[] NOT NULL DEFAULT '{}',
  unique_attestors  TEXT[] NOT NULL DEFAULT '{}',
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The primary key is also the retention index: pruning scans by bucket_date.
  PRIMARY KEY (bucket_date, bucket_hour)
);

CREATE TABLE IF NOT EXISTS metrics_daily_buckets (
  bucket_date       DATE PRIMARY KEY,
  issued_count      BIGINT NOT NULL DEFAULT 0,
  attested_count    BIGINT NOT NULL DEFAULT 0,
  revoked_count     BIGINT NOT NULL DEFAULT 0,
  suspended_count   BIGINT NOT NULL DEFAULT 0,
  verified_count    BIGINT NOT NULL DEFAULT 0,
  unique_issuers    TEXT[] NOT NULL DEFAULT '{}',
  unique_subjects   TEXT[] NOT NULL DEFAULT '{}',
  unique_attestors  TEXT[] NOT NULL DEFAULT '{}',
  anomaly_score     DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
