-- Undo migration 0014_metrics_aggregates.
DROP TABLE IF EXISTS metrics_daily_buckets;
DROP TABLE IF EXISTS metrics_hourly_buckets;
