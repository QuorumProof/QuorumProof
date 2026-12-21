-- Persistent distributed-tracing spans (Issue #2126).
-- Replaces the process-local span map in src/services/distributedTracing.ts so
-- that traces survive restarts and a child span written by one replica can be
-- joined to its parent written by another. A span is identified by
-- (trace_id, span_id); parent_span_id carries the trace context link.
-- Rows are bounded by a retention window and a row cap enforced by the writer.

CREATE TABLE IF NOT EXISTS trace_spans (
  trace_id        TEXT NOT NULL,
  span_id         TEXT NOT NULL,
  parent_span_id  TEXT,
  name            TEXT NOT NULL,
  start_time_ms   BIGINT NOT NULL,
  end_time_ms     BIGINT,
  duration_ms     BIGINT,
  status          TEXT NOT NULL CHECK (status IN ('active', 'completed', 'error')),
  attributes      JSONB NOT NULL DEFAULT '{}'::jsonb,
  events          JSONB NOT NULL DEFAULT '[]'::jsonb,
  error           TEXT,
  PRIMARY KEY (trace_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_trace_spans_start_time ON trace_spans (start_time_ms);
