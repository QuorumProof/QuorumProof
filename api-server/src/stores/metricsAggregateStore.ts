/**
 * Durable storage for hourly and daily metrics aggregates — Issue #2130.
 *
 * Writes are additive: `commitDeltas` adds counts and unions unique sets into the
 * stored rows, so concurrent API replicas merge their activity. Hourly and daily
 * deltas are committed in one transaction, so a failed flush can be retried without
 * double-counting.
 */

import type { Pool as PgPool, PoolClient } from 'pg';

export interface HourlyAggregateRow {
  /** YYYY-MM-DD (UTC) */
  date: string;
  hour: number;
  issued_count: number;
  attested_count: number;
  revoked_count: number;
  suspended_count: number;
  verified_count: number;
  unique_issuers: string[];
  unique_subjects: string[];
  unique_attestors: string[];
}

export interface DailyAggregateRow {
  date: string;
  issued_count: number;
  attested_count: number;
  revoked_count: number;
  suspended_count: number;
  verified_count: number;
  /** Stored sets. On load, the unique counts are returned as arrays of identifiers. */
  unique_issuers: string[];
  unique_subjects: string[];
  unique_attestors: string[];
  anomaly_score: number;
}

export interface MetricsAggregateStore {
  /** Adds the deltas to the stored hourly and daily rows in one transaction. */
  commitDeltas(hourly: HourlyAggregateRow[], daily: DailyAggregateRow[]): Promise<void>;
  /** Hourly rows with bucket date on or after `sinceDate` (YYYY-MM-DD). */
  loadHourly(sinceDate: string): Promise<HourlyAggregateRow[]>;
  /** Daily rows with bucket date on or after `sinceDate` (YYYY-MM-DD). */
  loadDaily(sinceDate: string): Promise<DailyAggregateRow[]>;
  /** Deletes buckets dated strictly before the given cutoffs. */
  prune(hourlyBeforeDate: string, dailyBeforeDate: string): Promise<{ hourly: number; daily: number }>;
}

// ---------------------------------------------------------------------------
// Postgres implementation
// ---------------------------------------------------------------------------

const COUNT_COLUMNS = ['issued_count', 'attested_count', 'revoked_count', 'suspended_count', 'verified_count'] as const;

/** Additive upsert: counts add up, unique arrays union without duplicates. */
const HOURLY_UPSERT = `
  INSERT INTO metrics_hourly_buckets
    (bucket_date, bucket_hour, issued_count, attested_count, revoked_count, suspended_count,
     verified_count, unique_issuers, unique_subjects, unique_attestors, updated_at)
  VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
  ON CONFLICT (bucket_date, bucket_hour) DO UPDATE SET
    issued_count     = metrics_hourly_buckets.issued_count + EXCLUDED.issued_count,
    attested_count   = metrics_hourly_buckets.attested_count + EXCLUDED.attested_count,
    revoked_count    = metrics_hourly_buckets.revoked_count + EXCLUDED.revoked_count,
    suspended_count  = metrics_hourly_buckets.suspended_count + EXCLUDED.suspended_count,
    verified_count   = metrics_hourly_buckets.verified_count + EXCLUDED.verified_count,
    unique_issuers   = ARRAY(SELECT DISTINCT unnest(metrics_hourly_buckets.unique_issuers || EXCLUDED.unique_issuers)),
    unique_subjects  = ARRAY(SELECT DISTINCT unnest(metrics_hourly_buckets.unique_subjects || EXCLUDED.unique_subjects)),
    unique_attestors = ARRAY(SELECT DISTINCT unnest(metrics_hourly_buckets.unique_attestors || EXCLUDED.unique_attestors)),
    updated_at       = now()`;

const DAILY_UPSERT = `
  INSERT INTO metrics_daily_buckets
    (bucket_date, issued_count, attested_count, revoked_count, suspended_count, verified_count,
     unique_issuers, unique_subjects, unique_attestors, anomaly_score, updated_at)
  VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
  ON CONFLICT (bucket_date) DO UPDATE SET
    issued_count     = metrics_daily_buckets.issued_count + EXCLUDED.issued_count,
    attested_count   = metrics_daily_buckets.attested_count + EXCLUDED.attested_count,
    revoked_count    = metrics_daily_buckets.revoked_count + EXCLUDED.revoked_count,
    suspended_count  = metrics_daily_buckets.suspended_count + EXCLUDED.suspended_count,
    verified_count   = metrics_daily_buckets.verified_count + EXCLUDED.verified_count,
    unique_issuers   = ARRAY(SELECT DISTINCT unnest(metrics_daily_buckets.unique_issuers || EXCLUDED.unique_issuers)),
    unique_subjects  = ARRAY(SELECT DISTINCT unnest(metrics_daily_buckets.unique_subjects || EXCLUDED.unique_subjects)),
    unique_attestors = ARRAY(SELECT DISTINCT unnest(metrics_daily_buckets.unique_attestors || EXCLUDED.unique_attestors)),
    anomaly_score    = EXCLUDED.anomaly_score,
    updated_at       = now()`;

interface HourlyDbRow {
  date: string;
  hour: number;
  issued_count: string | number;
  attested_count: string | number;
  revoked_count: string | number;
  suspended_count: string | number;
  verified_count: string | number;
  unique_issuers: string[];
  unique_subjects: string[];
  unique_attestors: string[];
}

interface DailyDbRow extends Omit<HourlyDbRow, 'hour'> {
  anomaly_score: string | number;
}

function num(value: string | number): number {
  return Number(value);
}

export class PgMetricsAggregateStore implements MetricsAggregateStore {
  constructor(private readonly pool: PgPool) {}

  async commitDeltas(hourly: HourlyAggregateRow[], daily: DailyAggregateRow[]): Promise<void> {
    if (hourly.length === 0 && daily.length === 0) return;

    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const row of hourly) {
        await client.query(HOURLY_UPSERT, [
          row.date,
          row.hour,
          row.issued_count,
          row.attested_count,
          row.revoked_count,
          row.suspended_count,
          row.verified_count,
          row.unique_issuers,
          row.unique_subjects,
          row.unique_attestors,
        ]);
      }
      for (const row of daily) {
        await client.query(DAILY_UPSERT, [
          row.date,
          row.issued_count,
          row.attested_count,
          row.revoked_count,
          row.suspended_count,
          row.verified_count,
          row.unique_issuers,
          row.unique_subjects,
          row.unique_attestors,
          row.anomaly_score,
        ]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async loadHourly(sinceDate: string): Promise<HourlyAggregateRow[]> {
    const { rows } = await this.pool.query<HourlyDbRow>(
      `SELECT to_char(bucket_date, 'YYYY-MM-DD') AS date, bucket_hour AS hour,
              ${COUNT_COLUMNS.join(', ')},
              unique_issuers, unique_subjects, unique_attestors
         FROM metrics_hourly_buckets
        WHERE bucket_date >= $1::date
        ORDER BY bucket_date, bucket_hour`,
      [sinceDate],
    );
    return rows.map((r) => ({
      date: r.date,
      hour: Number(r.hour),
      issued_count: num(r.issued_count),
      attested_count: num(r.attested_count),
      revoked_count: num(r.revoked_count),
      suspended_count: num(r.suspended_count),
      verified_count: num(r.verified_count),
      unique_issuers: r.unique_issuers,
      unique_subjects: r.unique_subjects,
      unique_attestors: r.unique_attestors,
    }));
  }

  async loadDaily(sinceDate: string): Promise<DailyAggregateRow[]> {
    const { rows } = await this.pool.query<DailyDbRow>(
      `SELECT to_char(bucket_date, 'YYYY-MM-DD') AS date,
              ${COUNT_COLUMNS.join(', ')},
              unique_issuers, unique_subjects, unique_attestors, anomaly_score
         FROM metrics_daily_buckets
        WHERE bucket_date >= $1::date
        ORDER BY bucket_date`,
      [sinceDate],
    );
    return rows.map((r) => ({
      date: r.date,
      issued_count: num(r.issued_count),
      attested_count: num(r.attested_count),
      revoked_count: num(r.revoked_count),
      suspended_count: num(r.suspended_count),
      verified_count: num(r.verified_count),
      unique_issuers: r.unique_issuers,
      unique_subjects: r.unique_subjects,
      unique_attestors: r.unique_attestors,
      anomaly_score: num(r.anomaly_score),
    }));
  }

  async prune(hourlyBeforeDate: string, dailyBeforeDate: string): Promise<{ hourly: number; daily: number }> {
    const hourly = await this.pool.query(
      'DELETE FROM metrics_hourly_buckets WHERE bucket_date < $1::date',
      [hourlyBeforeDate],
    );
    const daily = await this.pool.query(
      'DELETE FROM metrics_daily_buckets WHERE bucket_date < $1::date',
      [dailyBeforeDate],
    );
    return { hourly: hourly.rowCount ?? 0, daily: daily.rowCount ?? 0 };
  }
}

// ---------------------------------------------------------------------------
// In-memory implementation (tests and runs without DATABASE_URL)
// ---------------------------------------------------------------------------

function mergeSets(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])];
}

export class InMemoryMetricsAggregateStore implements MetricsAggregateStore {
  private hourly = new Map<string, HourlyAggregateRow>();
  private daily = new Map<string, DailyAggregateRow>();

  async commitDeltas(hourly: HourlyAggregateRow[], daily: DailyAggregateRow[]): Promise<void> {
    for (const row of hourly) {
      const key = `${row.date}:${row.hour}`;
      const prev = this.hourly.get(key);
      this.hourly.set(key, prev ? mergeHourly(prev, row) : structuredClone(row));
    }
    for (const row of daily) {
      const prev = this.daily.get(row.date);
      this.daily.set(row.date, prev ? mergeDaily(prev, row) : structuredClone(row));
    }
  }

  async loadHourly(sinceDate: string): Promise<HourlyAggregateRow[]> {
    return [...this.hourly.values()]
      .filter((r) => r.date >= sinceDate)
      .sort((a, b) => (a.date === b.date ? a.hour - b.hour : a.date < b.date ? -1 : 1))
      .map((r) => structuredClone(r));
  }

  async loadDaily(sinceDate: string): Promise<DailyAggregateRow[]> {
    return [...this.daily.values()]
      .filter((r) => r.date >= sinceDate)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .map((r) => structuredClone(r));
  }

  async prune(hourlyBeforeDate: string, dailyBeforeDate: string): Promise<{ hourly: number; daily: number }> {
    let hourly = 0;
    for (const [key, row] of this.hourly) {
      if (row.date < hourlyBeforeDate) {
        this.hourly.delete(key);
        hourly++;
      }
    }
    let daily = 0;
    for (const [key, row] of this.daily) {
      if (row.date < dailyBeforeDate) {
        this.daily.delete(key);
        daily++;
      }
    }
    return { hourly, daily };
  }
}

function mergeHourly(a: HourlyAggregateRow, b: HourlyAggregateRow): HourlyAggregateRow {
  return {
    ...a,
    issued_count: a.issued_count + b.issued_count,
    attested_count: a.attested_count + b.attested_count,
    revoked_count: a.revoked_count + b.revoked_count,
    suspended_count: a.suspended_count + b.suspended_count,
    verified_count: a.verified_count + b.verified_count,
    unique_issuers: mergeSets(a.unique_issuers, b.unique_issuers),
    unique_subjects: mergeSets(a.unique_subjects, b.unique_subjects),
    unique_attestors: mergeSets(a.unique_attestors, b.unique_attestors),
  };
}

function mergeDaily(a: DailyAggregateRow, b: DailyAggregateRow): DailyAggregateRow {
  return {
    ...a,
    issued_count: a.issued_count + b.issued_count,
    attested_count: a.attested_count + b.attested_count,
    revoked_count: a.revoked_count + b.revoked_count,
    suspended_count: a.suspended_count + b.suspended_count,
    verified_count: a.verified_count + b.verified_count,
    unique_issuers: mergeSets(a.unique_issuers, b.unique_issuers),
    unique_subjects: mergeSets(a.unique_subjects, b.unique_subjects),
    unique_attestors: mergeSets(a.unique_attestors, b.unique_attestors),
    anomaly_score: b.anomaly_score,
  };
}
