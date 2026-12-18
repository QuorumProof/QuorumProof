import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  DistributedTracer,
  InMemorySpanStore,
  PgSpanStore,
  type TraceSpan,
} from '../src/services/distributedTracing.js';
import {
  distributedTracingMiddleware,
  readInboundTraceContext,
} from '../src/middleware/distributedTracingMiddleware.js';
import { distributedTracer } from '../src/services/distributedTracing.js';

/** Replica-to-replica tests: two tracer instances over one shared store, like two API pods over one database. */

describe('trace persistence across replicas (#2126)', () => {
  it('links a child span on a second replica to the parent span on the first', async () => {
    const shared = new InMemorySpanStore();
    const replicaA = new DistributedTracer(shared);
    const replicaB = new DistributedTracer(shared);

    const parent = replicaA.startSpan('gateway_request');
    replicaA.endSpan(parent.traceId, parent.spanId, 'completed');

    // Replica B receives the traceparent header that A produced.
    const child = replicaB.startSpan('credential_lookup', { traceId: parent.traceId }, parent.spanId);
    replicaB.endSpan(child.traceId, child.spanId, 'completed');

    await Promise.all([replicaA.flush(), replicaB.flush()]);

    const fromA = await replicaA.loadTrace(parent.traceId);
    const fromB = await replicaB.loadTrace(parent.traceId);

    for (const trace of [fromA, fromB]) {
      expect(trace.map((s) => s.traceId)).toEqual([parent.traceId, parent.traceId]);
      const childSpan = trace.find((s) => s.spanId === child.spanId);
      expect(childSpan?.parentSpanId).toBe(parent.spanId);
    }
  });

  it('keeps spans that were recorded before a restart', async () => {
    const store = new InMemorySpanStore();
    const beforeRestart = new DistributedTracer(store);
    const span = beforeRestart.startSpan('long_running_request');
    beforeRestart.endSpan(span.traceId, span.spanId, 'completed');
    await beforeRestart.flush();

    // A new process has an empty local cache but the same durable store.
    const afterRestart = new DistributedTracer(store);
    expect(afterRestart.getTrace(span.traceId)).toEqual([]);

    const trace = await afterRestart.loadTrace(span.traceId);
    expect(trace).toHaveLength(1);
    expect(trace[0]).toMatchObject({ spanId: span.spanId, name: 'long_running_request', status: 'completed' });

    const single = await afterRestart.loadSpan(span.traceId, span.spanId);
    expect(single?.spanId).toBe(span.spanId);
  });

  it('persists events and attributes added after a span has ended', async () => {
    const store = new InMemorySpanStore();
    const tracer = new DistributedTracer(store);
    const span = tracer.startSpan('op');
    tracer.endSpan(span.traceId, span.spanId, 'error', 'boom');
    tracer.addEvent(span.traceId, span.spanId, 'retry_scheduled', { attempt: 2 });
    tracer.addAttribute(span.traceId, span.spanId, 'rows', 7);
    await tracer.flush();

    const stored = await store.getSpan(span.traceId, span.spanId);
    expect(stored?.status).toBe('error');
    expect(stored?.error).toBe('boom');
    expect(stored?.events.map((e) => e.name)).toEqual(['retry_scheduled']);
    expect(stored?.attributes.rows).toBe(7);
  });

  it('keeps the trace available when the store read fails', async () => {
    const failing: InMemorySpanStore = new InMemorySpanStore();
    vi.spyOn(failing, 'listByTrace').mockRejectedValue(new Error('db down'));
    const tracer = new DistributedTracer(failing);
    const span = tracer.startSpan('local_only');
    tracer.endSpan(span.traceId, span.spanId, 'completed');

    const trace = await tracer.loadTrace(span.traceId);
    expect(trace.map((s) => s.spanId)).toEqual([span.spanId]);
  });

  it('drops span writes that fail without failing the request path', async () => {
    const store = new InMemorySpanStore();
    vi.spyOn(store, 'upsert').mockRejectedValue(new Error('constraint violation'));
    const tracer = new DistributedTracer(store);
    const span = tracer.startSpan('op');

    expect(() => tracer.endSpan(span.traceId, span.spanId, 'completed')).not.toThrow();
    await expect(tracer.flush()).resolves.toBeUndefined();
  });
});

describe('traceparent propagation (#2126)', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const parentId = '00f067aa0ba902b7';

  function fakeReq(headers: Record<string, string>) {
    return { get: (name: string) => headers[name.toLowerCase()] } as unknown as Parameters<typeof readInboundTraceContext>[0];
  }

  it('takes the trace and parent span from a valid traceparent', () => {
    expect(readInboundTraceContext(fakeReq({ traceparent: `00-${traceId}-${parentId}-01` })))
      .toEqual({ traceId, parentSpanId: parentId });
  });

  it.each([
    ['all-zero trace id', `00-${'0'.repeat(32)}-${parentId}-01`],
    ['all-zero parent id', `00-${traceId}-${'0'.repeat(16)}-01`],
    ['unsupported version', `01-${traceId}-${parentId}-01`],
    ['uppercase hex', `00-${traceId.toUpperCase()}-${parentId}-01`],
    ['wrong length', `00-${traceId}-${parentId.slice(0, 8)}-01`],
  ])('ignores a malformed traceparent (%s)', (_label, header) => {
    expect(readInboundTraceContext(fakeReq({ traceparent: header }))).toBeNull();
  });

  it('falls back to x-trace-id when traceparent is malformed', () => {
    expect(readInboundTraceContext(fakeReq({ traceparent: 'garbage', 'x-trace-id': 'custom-id' })))
      .toEqual({ traceId: 'custom-id', parentSpanId: undefined });
  });

  it('a child request through a second app instance joins the first instance span', async () => {
    const replicaA = express();
    replicaA.use(distributedTracingMiddleware);
    replicaA.get('/hop', (_req, res) => res.json({ ok: true }));

    const first = await request(replicaA).get('/hop');
    const traceparent = first.headers['traceparent'];
    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const replicaB = express();
    replicaB.use(distributedTracingMiddleware);
    replicaB.get('/hop', (_req, res) => res.json({ ok: true }));

    const second = await request(replicaB).get('/hop').set('traceparent', traceparent);
    const childSpanId = second.headers['x-span-id'];
    expect(second.headers['x-trace-id']).toBe(first.headers['x-trace-id']);

    const childSpan = await distributedTracer.loadSpan(
      second.headers['x-trace-id'],
      childSpanId,
    );
    expect(childSpan?.parentSpanId).toBe(traceparent.split('-')[2]);
  });
});

describe('PgSpanStore (#2126)', () => {
  function scriptedPool(rowsFor: (sql: string) => unknown[] = () => []) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => ({ rows: rowsFor(sql), rowCount: 0 }));
    return { query };
  }

  it('writes a span with an upsert keyed by trace and span id', async () => {
    const pool = scriptedPool();
    const store = new PgSpanStore(() => pool as never, 1000, 100, 1000);
    const span: TraceSpan = {
      traceId: 't1', spanId: 's1', parentSpanId: 'p1', name: 'op',
      startTime: 10, endTime: 20, duration: 10, status: 'completed',
      attributes: { rows: 3 }, events: [{ timestamp: 11, name: 'e' }],
    };

    await store.upsert(span);

    const [sql, params] = pool.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('INSERT INTO trace_spans');
    expect(sql).toContain('ON CONFLICT (trace_id, span_id) DO UPDATE');
    expect(params.slice(0, 4)).toEqual(['t1', 's1', 'p1', 'op']);
    expect(JSON.parse(params[8] as string)).toEqual({ rows: 3 });
  });

  it('prunes by retention window and row cap on the configured cadence', async () => {
    const pool = scriptedPool();
    const store = new PgSpanStore(() => pool as never, 1000, 100, 2);
    const span = { traceId: 't', spanId: 's', name: 'n', startTime: 1, status: 'completed' as const, attributes: {}, events: [] };

    await store.upsert(span);
    expect(pool.query).toHaveBeenCalledTimes(1);

    await store.upsert(span);
    const sqls = pool.query.mock.calls.map((c) => (c as unknown[])[0] as string);
    expect(sqls.some((s) => s.startsWith('DELETE FROM trace_spans WHERE start_time_ms <'))).toBe(true);
    expect(sqls.some((s) => s.includes('OFFSET'))).toBe(true);
  });

  it('maps stored rows back to spans', async () => {
    const pool = scriptedPool(() => [{
      trace_id: 't', span_id: 's', parent_span_id: null, name: 'n',
      start_time_ms: '1700000000000', end_time_ms: null, duration_ms: null,
      status: 'active', attributes: '{"a":1}', events: '[]', error: null,
    }]);
    const [span] = await new PgSpanStore(() => pool as never).listByTrace('t');

    expect(span).toEqual({
      traceId: 't', spanId: 's', name: 'n', startTime: 1700000000000,
      status: 'active', attributes: { a: 1 }, events: [],
    });
  });
});
