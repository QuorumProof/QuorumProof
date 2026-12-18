import { randomBytes } from 'crypto';
import type { Pool } from 'pg';
import { getPool, isPoolInitialised } from '../db.js';
import { logger } from './logger.js';

/**
 * Distributed tracing for the API server (Issue #1307, persisted for #2126).
 *
 * Spans are kept in a bounded local cache for fast in-process lookups and are
 * written to a durable SpanStore when they end. The Postgres store
 * (`trace_spans`, migration 0012) survives restarts and is shared by every
 * replica, so `loadTrace`/`loadSpan` return spans recorded by any instance.
 * Writes are queued and bounded so a slow database cannot stall requests.
 */

export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTime: number;
  endTime?: number;
  duration?: number;
  status: 'active' | 'completed' | 'error';
  attributes: Record<string, any>;
  events: Array<{ timestamp: number; name: string; attributes?: Record<string, any> }>;
  error?: string;
}

// ─── Storage ─────────────────────────────────────────────────────────────────

export interface SpanStore {
  upsert(span: TraceSpan): Promise<void>;
  listByTrace(traceId: string): Promise<TraceSpan[]>;
  getSpan(traceId: string, spanId: string): Promise<TraceSpan | null>;
}

const DEFAULT_MAX_SPANS = 10_000;

function cloneSpan(span: TraceSpan): TraceSpan {
  return {
    ...span,
    attributes: { ...span.attributes },
    events: span.events.map((e) => ({ ...e, attributes: e.attributes ? { ...e.attributes } : undefined })),
  };
}

/** Process-local store with a row cap. Used when no database is configured, and in tests. */
export class InMemorySpanStore implements SpanStore {
  private readonly spans = new Map<string, TraceSpan>();

  constructor(private readonly maxSpans = DEFAULT_MAX_SPANS) {}

  async upsert(span: TraceSpan): Promise<void> {
    const key = `${span.traceId}:${span.spanId}`;
    if (!this.spans.has(key) && this.spans.size >= this.maxSpans) {
      const oldest = this.spans.keys().next().value;
      if (oldest !== undefined) this.spans.delete(oldest);
    }
    this.spans.set(key, cloneSpan(span));
  }

  async listByTrace(traceId: string): Promise<TraceSpan[]> {
    return [...this.spans.values()].filter((s) => s.traceId === traceId).map(cloneSpan);
  }

  async getSpan(traceId: string, spanId: string): Promise<TraceSpan | null> {
    const span = this.spans.get(`${traceId}:${spanId}`);
    return span ? cloneSpan(span) : null;
  }
}

interface SpanRow {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  name: string;
  start_time_ms: string | number;
  end_time_ms: string | number | null;
  duration_ms: string | number | null;
  status: TraceSpan['status'];
  attributes: Record<string, any> | string;
  events: TraceSpan['events'] | string;
  error: string | null;
}

function parseJson<T>(value: T | string): T {
  return typeof value === 'string' ? (JSON.parse(value) as T) : value;
}

function rowToSpan(row: SpanRow): TraceSpan {
  const span: TraceSpan = {
    traceId: row.trace_id,
    spanId: row.span_id,
    name: row.name,
    startTime: Number(row.start_time_ms),
    status: row.status,
    attributes: parseJson(row.attributes),
    events: parseJson(row.events),
  };
  if (row.parent_span_id) span.parentSpanId = row.parent_span_id;
  if (row.end_time_ms !== null) span.endTime = Number(row.end_time_ms);
  if (row.duration_ms !== null) span.duration = Number(row.duration_ms);
  if (row.error) span.error = row.error;
  return span;
}

const SPAN_COLUMNS = `trace_id, span_id, parent_span_id, name, start_time_ms, end_time_ms,
  duration_ms, status, attributes, events, error`;

/** Postgres-backed store. Enforces the retention window and row cap on a schedule. */
export class PgSpanStore implements SpanStore {
  private writes = 0;

  constructor(
    private readonly pool: () => Pick<Pool, 'query'> = getPool,
    private readonly retentionMs = parseInt(process.env.TRACE_SPAN_RETENTION_MS ?? `${24 * 60 * 60 * 1000}`, 10),
    private readonly maxRows = parseInt(process.env.TRACE_SPAN_MAX_ROWS ?? '100000', 10),
    private readonly pruneEvery = 500,
  ) {}

  async upsert(span: TraceSpan): Promise<void> {
    await this.pool().query(
      `INSERT INTO trace_spans (${SPAN_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (trace_id, span_id) DO UPDATE SET
         parent_span_id = EXCLUDED.parent_span_id,
         name = EXCLUDED.name,
         start_time_ms = EXCLUDED.start_time_ms,
         end_time_ms = EXCLUDED.end_time_ms,
         duration_ms = EXCLUDED.duration_ms,
         status = EXCLUDED.status,
         attributes = EXCLUDED.attributes,
         events = EXCLUDED.events,
         error = EXCLUDED.error`,
      [
        span.traceId,
        span.spanId,
        span.parentSpanId ?? null,
        span.name,
        span.startTime,
        span.endTime ?? null,
        span.duration ?? null,
        span.status,
        JSON.stringify(span.attributes),
        JSON.stringify(span.events),
        span.error ?? null,
      ],
    );

    this.writes++;
    if (this.writes % this.pruneEvery === 0) {
      await this.prune();
    }
  }

  /** Drops spans older than the retention window, then trims to the row cap. */
  async prune(now = Date.now()): Promise<void> {
    const db = this.pool();
    await db.query('DELETE FROM trace_spans WHERE start_time_ms < $1', [now - this.retentionMs]);
    await db.query(
      `DELETE FROM trace_spans WHERE (trace_id, span_id) IN (
         SELECT trace_id, span_id FROM trace_spans ORDER BY start_time_ms DESC OFFSET $1
       )`,
      [this.maxRows],
    );
  }

  async listByTrace(traceId: string): Promise<TraceSpan[]> {
    const { rows } = await this.pool().query<SpanRow>(
      `SELECT ${SPAN_COLUMNS} FROM trace_spans WHERE trace_id = $1 ORDER BY start_time_ms, span_id`,
      [traceId],
    );
    return rows.map(rowToSpan);
  }

  async getSpan(traceId: string, spanId: string): Promise<TraceSpan | null> {
    const { rows } = await this.pool().query<SpanRow>(
      `SELECT ${SPAN_COLUMNS} FROM trace_spans WHERE trace_id = $1 AND span_id = $2`,
      [traceId, spanId],
    );
    return rows.length > 0 ? rowToSpan(rows[0]) : null;
  }
}

const memoryStore = new InMemorySpanStore();

/**
 * Uses Postgres once `initPool()` has run and the process-local store before
 * that. The tracer is created at import time, before the pool exists, so the
 * choice is made per call.
 */
export class ResolvingSpanStore implements SpanStore {
  private readonly pg = new PgSpanStore();

  private backend(): SpanStore {
    return isPoolInitialised() ? this.pg : memoryStore;
  }

  upsert(span: TraceSpan): Promise<void> {
    return this.backend().upsert(span);
  }

  listByTrace(traceId: string): Promise<TraceSpan[]> {
    return this.backend().listByTrace(traceId);
  }

  getSpan(traceId: string, spanId: string): Promise<TraceSpan | null> {
    return this.backend().getSpan(traceId, spanId);
  }
}

// ─── Export helpers (pure) ───────────────────────────────────────────────────

export function toJaegerTrace(traceId: string, trace: TraceSpan[]): Record<string, any> {
  if (trace.length === 0) {
    return {};
  }

  return {
    traceID: traceId,
    spans: trace.map(span => ({
      traceID: span.traceId,
      spanID: span.spanId,
      operationName: span.name,
      references: span.parentSpanId
        ? [{ refType: 'CHILD_OF', traceID: span.traceId, spanID: span.parentSpanId }]
        : [],
      startTime: span.startTime * 1000, // Convert to microseconds
      duration: (span.duration || 0) * 1000, // Convert to microseconds
      tags: Object.entries(span.attributes).map(([key, value]) => ({
        key,
        value,
      })),
      logs: span.events.map(event => ({
        timestamp: event.timestamp * 1000, // Convert to microseconds
        fields: [{ key: 'event', value: event.name }, ...Object.entries(event.attributes || {}).map(([k, v]) => ({ key: k, value: v }))],
      })),
    })),
  };
}

export function summarizeSpans(spans: TraceSpan[]): Record<string, any> {
  const completedSpans = spans.filter(s => s.status === 'completed');
  const errorSpans = spans.filter(s => s.status === 'error');

  const durations = completedSpans
    .filter(s => s.duration !== undefined)
    .map(s => s.duration as number);

  const avgDuration = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;

  return {
    totalSpans: spans.length,
    completedSpans: completedSpans.length,
    errorSpans: errorSpans.length,
    averageDuration: Math.round(avgDuration),
    maxDuration: Math.max(...durations, 0),
    minDuration: Math.min(...durations, 0),
  };
}

// ─── Tracer ──────────────────────────────────────────────────────────────────

/** Writes queued behind a slow database before new span writes are dropped. */
const MAX_PENDING_WRITES = 5_000;

class DistributedTracer {
  /** Bounded local cache of recent spans (this process only). */
  private spans: Map<string, TraceSpan> = new Map();
  private readonly MAX_SPANS = DEFAULT_MAX_SPANS;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingWrites = 0;

  constructor(private readonly store: SpanStore = new ResolvingSpanStore()) {}

  generateTraceId(): string {
    return randomBytes(16).toString('hex');
  }

  generateSpanId(): string {
    return randomBytes(8).toString('hex');
  }

  startSpan(
    name: string,
    attributes: Record<string, any> = {},
    parentSpanId?: string,
  ): TraceSpan {
    const traceId = attributes.traceId || this.generateTraceId();
    const spanId = this.generateSpanId();

    const span: TraceSpan = {
      traceId,
      spanId,
      parentSpanId,
      name,
      startTime: Date.now(),
      status: 'active',
      attributes: { ...attributes, traceId },
      events: [],
    };

    // Store with size limit
    if (this.spans.size >= this.MAX_SPANS) {
      const oldestKey = this.spans.keys().next().value;
      this.spans.delete(oldestKey);
    }

    const spanKey = `${traceId}:${spanId}`;
    this.spans.set(spanKey, span);

    logger.debug(
      `Span started: ${name}`,
      'tracing',
      {
        traceId,
        spanId,
        parentSpanId,
        attributes,
      },
    );

    return span;
  }

  endSpan(traceId: string, spanId: string, status: 'completed' | 'error' = 'completed', error?: string): TraceSpan | null {
    const spanKey = `${traceId}:${spanId}`;
    const span = this.spans.get(spanKey);

    if (!span) {
      logger.warn(`Attempt to end non-existent span`, 'tracing', { traceId, spanId });
      return null;
    }

    span.endTime = Date.now();
    span.duration = span.endTime - span.startTime;
    span.status = status;
    if (error) {
      span.error = error;
    }

    this.persist(span);

    logger.debug(
      `Span ended: ${span.name}`,
      'tracing',
      {
        traceId,
        spanId,
        duration: span.duration,
        status,
      },
    );

    return span;
  }

  addEvent(
    traceId: string,
    spanId: string,
    eventName: string,
    attributes?: Record<string, any>,
  ): void {
    const spanKey = `${traceId}:${spanId}`;
    const span = this.spans.get(spanKey);

    if (!span) {
      logger.warn(`Attempt to add event to non-existent span`, 'tracing', { traceId, spanId, eventName });
      return;
    }

    span.events.push({
      timestamp: Date.now(),
      name: eventName,
      attributes,
    });
    if (span.status !== 'active') this.persist(span);
  }

  addAttribute(
    traceId: string,
    spanId: string,
    key: string,
    value: any,
  ): void {
    const spanKey = `${traceId}:${spanId}`;
    const span = this.spans.get(spanKey);

    if (!span) {
      logger.warn(`Attempt to add attribute to non-existent span`, 'tracing', { traceId, spanId });
      return;
    }

    span.attributes[key] = value;
    if (span.status !== 'active') this.persist(span);
  }

  /** Spans for a trace recorded by this process. */
  getTrace(traceId: string): TraceSpan[] {
    return Array.from(this.spans.values()).filter(span => span.traceId === traceId);
  }

  getSpan(traceId: string, spanId: string): TraceSpan | null {
    const spanKey = `${traceId}:${spanId}`;
    return this.spans.get(spanKey) || null;
  }

  /**
   * Spans for a trace from the durable store, merged with this process's
   * copies so spans from every replica (and from before a restart) are included.
   */
  async loadTrace(traceId: string): Promise<TraceSpan[]> {
    const merged = new Map<string, TraceSpan>();
    try {
      for (const span of await this.store.listByTrace(traceId)) {
        merged.set(span.spanId, span);
      }
    } catch (error) {
      logger.warn('Trace store read failed; serving local spans only', 'tracing', {
        traceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    for (const span of this.getTrace(traceId)) {
      if (span.status !== 'active' || !merged.has(span.spanId)) {
        merged.set(span.spanId, span);
      }
    }
    return [...merged.values()].sort((a, b) => a.startTime - b.startTime);
  }

  async loadSpan(traceId: string, spanId: string): Promise<TraceSpan | null> {
    const local = this.getSpan(traceId, spanId);
    if (local && local.status !== 'active') return local;
    try {
      const stored = await this.store.getSpan(traceId, spanId);
      return stored ?? local;
    } catch (error) {
      logger.warn('Span store read failed; serving local span only', 'tracing', {
        traceId,
        spanId,
        error: error instanceof Error ? error.message : String(error),
      });
      return local;
    }
  }

  /** Jaeger export of the trace across all replicas (see loadTrace). */
  async exportToJaeger(traceId: string): Promise<Record<string, any>> {
    return toJaegerTrace(traceId, await this.loadTrace(traceId));
  }

  getMetrics(): Record<string, any> {
    return summarizeSpans(Array.from(this.spans.values()));
  }

  /** Resolves once every queued span write has settled. */
  flush(): Promise<void> {
    return this.writeChain;
  }

  private persist(span: TraceSpan): void {
    if (this.pendingWrites >= MAX_PENDING_WRITES) {
      logger.warn('Span write queue full; dropping span', 'tracing', {
        traceId: span.traceId,
        spanId: span.spanId,
      });
      return;
    }
    const snapshot = cloneSpan(span);
    this.pendingWrites++;
    this.writeChain = this.writeChain
      .then(() => this.store.upsert(snapshot))
      .catch((error: unknown) => {
        logger.warn('Failed to persist span', 'tracing', {
          traceId: snapshot.traceId,
          spanId: snapshot.spanId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.pendingWrites--;
      });
  }
}

const distributedTracer = new DistributedTracer();

export { distributedTracer, DistributedTracer };
