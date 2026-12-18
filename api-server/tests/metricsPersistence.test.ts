/**
 * Durable hourly and daily metrics aggregates — Issue #2130.
 *
 * The in-memory cases always run. The Postgres cases run only when DATABASE_URL
 * is set (local docker Postgres or a CI database).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { MetricsStore, type CredentialEvent } from '../src/services/metrics.js';
import {
  InMemoryMetricsAggregateStore,
  PgMetricsAggregateStore,
  type HourlyAggregateRow,
  type DailyAggregateRow,
  type MetricsAggregateStore,
} from '../src/stores/metricsAggregateStore.js';
import { initPool, closePool, getPool } from '../src/db.js';
import { DEFAULT_MIGRATIONS_DIR } from '../src/migrations/runner.js';

const METRICS_MIGRATION = path.join(DEFAULT_MIGRATIONS_DIR, '0014_metrics_aggregates.up.sql');
const NEVER = 1_000_000_000; // keep the interval timer out of the way; tests call flush/restore directly

/** A UTC day `daysAgo` days back, as YYYY-MM-DD. */
function dayAgo(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
}

function issued(day: string, issuer: string, subject: string, hour = 10): CredentialEvent {
  return {
    type: 'issued',
    credential_id: `${issuer}-${subject}-${hour}`,
    timestamp: `${day}T${String(hour).padStart(2, '0')}:15:00.000Z`,
    issuer,
    subject,
  };
}

function attested(day: string, attestor: string, hour = 10): CredentialEvent {
  return {
    type: 'attested',
    credential_id: `att-${attestor}-${hour}`,
    timestamp: `${day}T${String(hour).padStart(2, '0')}:30:00.000Z`,
    attestor,
  };
}

function replica(backing: MetricsAggregateStore): MetricsStore {
  const store = new MetricsStore();
  store.attachPersistence(backing, NEVER);
  return store;
}

describe('MetricsStore persistence (in-memory store)', () => {
  it('keeps the previous day\'s aggregate across a restart', async () => {
    const backing = new InMemoryMetricsAggregateStore();
    const day = dayAgo(1);

    const before = replica(backing);
    before.recordEvent(issued(day, 'GISS1', 'GSUB1'));
    before.recordEvent(issued(day, 'GISS1', 'GSUB2', 11));
    before.recordEvent(issued(day, 'GISS2', 'GSUB3', 12));
    before.recordEvent(attested(day, 'GATT1'));
    await before.flush();
    before.stopPersistence();

    // Restart: a new process starts with empty memory and only the shared store.
    const restarted = replica(backing);
    await restarted.restore();
    restarted.stopPersistence();

    const [daily] = restarted.getMetrics({ startDate: day, endDate: day });
    expect(daily).toBeDefined();
    expect(daily.issued_count).toBe(3);
    expect(daily.attested_count).toBe(1);
    expect(daily.unique_issuers).toBe(2);
    expect(daily.unique_subjects).toBe(3);
    expect(daily.unique_attestors).toBe(1);
  });

  it('merges activity from concurrent replicas instead of overwriting it', async () => {
    const backing = new InMemoryMetricsAggregateStore();
    const day = dayAgo(2);

    const replicaA = replica(backing);
    const replicaB = replica(backing);
    replicaA.recordEvent(issued(day, 'GISS1', 'GSUB1'));
    replicaB.recordEvent(issued(day, 'GISS1', 'GSUB2'));
    await replicaA.flush();
    await replicaB.flush();

    const reader = replica(backing);
    await reader.restore();
    const [daily] = reader.getMetrics({ startDate: day, endDate: day });
    expect(daily.issued_count).toBe(2);
    expect(daily.unique_subjects).toBe(2);
  });

  it('does not lose or double-count deltas when a flush fails', async () => {
    const inner = new InMemoryMetricsAggregateStore();
    let failNext = true;
    const flaky: MetricsAggregateStore = {
      ...inner,
      commitDeltas: async (hourly: HourlyAggregateRow[], daily: DailyAggregateRow[]) => {
        if (failNext) {
          failNext = false;
          throw new Error('database unavailable');
        }
        return inner.commitDeltas(hourly, daily);
      },
      loadHourly: (since: string) => inner.loadHourly(since),
      loadDaily: (since: string) => inner.loadDaily(since),
      prune: (h: string, d: string) => inner.prune(h, d),
    };
    const day = dayAgo(3);
    const store = replica(flaky);
    store.recordEvent(issued(day, 'GISS1', 'GSUB1'));

    await expect(store.flush()).rejects.toThrow('database unavailable');
    await store.flush(); // retry succeeds and carries the same delta
    store.stopPersistence();

    const reader = replica(inner);
    await reader.restore();
    const [daily] = reader.getMetrics({ startDate: day, endDate: day });
    expect(daily.issued_count).toBe(1);
  });

  it('prunes hourly and daily buckets outside their retention windows', async () => {
    const backing = new InMemoryMetricsAggregateStore();
    const ancient = dayAgo(800); // older than the 730-day daily retention
    const recent = dayAgo(1);
    await backing.commitDeltas(
      [{ date: ancient, hour: 9, issued_count: 1, attested_count: 0, revoked_count: 0, suspended_count: 0, verified_count: 0, unique_issuers: [], unique_subjects: [], unique_attestors: [] },
       { date: recent, hour: 9, issued_count: 1, attested_count: 0, revoked_count: 0, suspended_count: 0, verified_count: 0, unique_issuers: [], unique_subjects: [], unique_attestors: [] }],
      [{ date: ancient, issued_count: 1, attested_count: 0, revoked_count: 0, suspended_count: 0, verified_count: 0, unique_issuers: [], unique_subjects: [], unique_attestors: [], anomaly_score: 0 },
       { date: recent, issued_count: 1, attested_count: 0, revoked_count: 0, suspended_count: 0, verified_count: 0, unique_issuers: [], unique_subjects: [], unique_attestors: [], anomaly_score: 0 }],
    );

    const store = replica(backing);
    await store.prune();
    store.stopPersistence();

    const remaining = await backing.loadDaily('0000-01-01');
    expect(remaining.map((r) => r.date)).toEqual([recent]);
    const hourly = await backing.loadHourly('0000-01-01');
    expect(hourly.map((r) => r.date)).toEqual([recent]);
  });
});

describe.skipIf(!process.env.DATABASE_URL)('MetricsStore persistence (Postgres)', () => {
  const day = dayAgo(5);

  beforeAll(async () => {
    const pool = await initPool(process.env.DATABASE_URL as string);
    await pool.query(readFileSync(METRICS_MIGRATION, 'utf8'));
    await pool.query('DELETE FROM metrics_hourly_buckets WHERE bucket_date = $1::date', [day]);
    await pool.query('DELETE FROM metrics_daily_buckets WHERE bucket_date = $1::date', [day]);
  });

  afterAll(async () => {
    await getPool().query('DELETE FROM metrics_hourly_buckets WHERE bucket_date = $1::date', [day]);
    await getPool().query('DELETE FROM metrics_daily_buckets WHERE bucket_date = $1::date', [day]);
    await closePool();
  });

  it('keeps the previous day\'s aggregate across a pool and process restart', async () => {
    const before = replica(new PgMetricsAggregateStore(getPool()));
    before.recordEvent(issued(day, 'GPGISS1', 'GPGSUB1'));
    before.recordEvent(issued(day, 'GPGISS1', 'GPGSUB2', 11));
    before.recordEvent(attested(day, 'GPGATT1'));
    await before.flush();
    before.stopPersistence();

    await closePool();
    await initPool(process.env.DATABASE_URL as string);

    const restarted = replica(new PgMetricsAggregateStore(getPool()));
    await restarted.restore();
    restarted.stopPersistence();

    const [daily] = restarted.getMetrics({ startDate: day, endDate: day });
    expect(daily.issued_count).toBe(2);
    expect(daily.attested_count).toBe(1);
    expect(daily.unique_subjects).toBe(2);
  });

  it('adds concurrent replica deltas in the database', async () => {
    const pgStore = new PgMetricsAggregateStore(getPool());
    const replicaA = replica(pgStore);
    const replicaB = replica(pgStore);
    replicaA.recordEvent(issued(day, 'GPGISS2', 'GPGSUB3', 13));
    replicaB.recordEvent(issued(day, 'GPGISS2', 'GPGSUB4', 14));
    await Promise.all([replicaA.flush(), replicaB.flush()]);
    replicaA.stopPersistence();
    replicaB.stopPersistence();

    const rows = await pgStore.loadDaily(day);
    const row = rows.find((r) => r.date === day);
    expect(row?.issued_count).toBe(4);
    expect(row?.unique_subjects).toEqual(expect.arrayContaining(['GPGSUB3', 'GPGSUB4']));
  });
});
