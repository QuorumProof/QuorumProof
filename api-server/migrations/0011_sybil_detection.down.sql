-- Undo migration 0011_sybil_detection.
DROP TABLE IF EXISTS sybil_anomaly_alerts;
DROP TABLE IF EXISTS sybil_scores;
DROP TABLE IF EXISTS sybil_account_activity;
