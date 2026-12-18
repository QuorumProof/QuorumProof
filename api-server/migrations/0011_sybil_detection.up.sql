-- Durable storage for Sybil detection state (Issue #2127).
-- Replaces the three in-memory Maps in src/services/sybilDetection.ts so that
-- account activity, Sybil scores and anomaly alerts survive restarts.

CREATE TABLE IF NOT EXISTS sybil_account_activity (
  address                 TEXT PRIMARY KEY,
  credential_count        INTEGER NOT NULL DEFAULT 0,
  last_credential_created TIMESTAMPTZ NOT NULL,
  -- Epoch milliseconds of recent credential creations (kept to the last 24h).
  creation_timestamps     BIGINT[] NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS sybil_scores (
  address       TEXT PRIMARY KEY,
  score         DOUBLE PRECISION NOT NULL,
  risk_level    TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
  factors       JSONB NOT NULL DEFAULT '[]'::jsonb,
  calculated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sybil_scores_risk_level
  ON sybil_scores (risk_level);

CREATE INDEX IF NOT EXISTS idx_sybil_scores_calculated_at
  ON sybil_scores (calculated_at);

CREATE TABLE IF NOT EXISTS sybil_anomaly_alerts (
  alert_id    TEXT PRIMARY KEY,
  address     TEXT NOT NULL,
  alert_type  TEXT NOT NULL
                CHECK (alert_type IN ('rapid_creation', 'unusual_pattern', 'high_score', 'bulk_activity')),
  severity    TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  description TEXT NOT NULL,
  evidence    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL,
  dismissed   BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_sybil_alerts_address_created
  ON sybil_anomaly_alerts (address, created_at);

CREATE INDEX IF NOT EXISTS idx_sybil_alerts_created_at
  ON sybil_anomaly_alerts (created_at);
