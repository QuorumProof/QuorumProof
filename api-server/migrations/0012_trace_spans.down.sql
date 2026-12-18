-- Reverses 0012_trace_spans.up.sql. Dropping the table discards stored spans.
DROP INDEX IF EXISTS idx_trace_spans_start_time;
DROP TABLE IF EXISTS trace_spans;
