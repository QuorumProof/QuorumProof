import { liveDashboard } from './liveDashboard.js';
import { logger } from './logger.js';
import type {
  MetricsAggregateStore,
  HourlyAggregateRow,
  DailyAggregateRow,
} from '../stores/metricsAggregateStore.js';

export interface CredentialEvent {
  type: 'issued' | 'attested' | 'revoked' | 'suspended' | 'verified' | 'disputed';
  credential_id: string;
  timestamp: string;
  issuer?: string;
  subject?: string;
  attestor?: string;
  /** For 'attested' events paired with a prior 'issued': ms elapsed since issuance */
  attestation_duration_ms?: number;
  metadata?: Record<string, unknown>;
}

export interface IssuerMetrics {
  issuer: string;
  period_days: number;
  credentials_issued: number;
  avg_attestation_time_ms: number | null;
  dispute_rate: number;
  reputation_trend: { date: string; issued: number; disputed: number }[];
}

export interface HourlyMetrics {
  date: string;
  hour: number;
  issued_count: number;
  attested_count: number;
  revoked_count: number;
  suspended_count: number;
  verified_count: number;
  unique_issuers: Set<string>;
  unique_subjects: Set<string>;
  unique_attestors: Set<string>;
}

export interface DailyMetrics {
  date: string;
  issued_count: number;
  attested_count: number;
  revoked_count: number;
  suspended_count: number;
  verified_count: number;
  unique_issuers: number;
  unique_subjects: number;
  unique_attestors: number;
  issuance_rate: number;
  revocation_rate: number;
  attestation_rate: number;
  anomaly_score: number;
}

export interface AnomalyDetectionResult {
  is_anomalous: boolean;
  score: number;
  reason?: string;
  zscore: number;
  expected_range: { min: number; max: number };
}

const RETENTION_DAYS = 730; // 2 years

/** Positive integer from the environment, or the fallback. */
function readDays(envName: string, fallback: number): number {
  const parsed = parseInt(process.env[envName] ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Hourly buckets are kept for this many days (Issue #2130). */
const HOURLY_RETENTION_DAYS = readDays('METRICS_HOURLY_RETENTION_DAYS', 30);
/** Daily buckets are kept for this many days (Issue #2130). */
const DAILY_RETENTION_DAYS = readDays('METRICS_DAILY_RETENTION_DAYS', RETENTION_DAYS);
const DEFAULT_PERSIST_INTERVAL_MS = 60 * 1000;
const DAILY_AGGREGATION_INTERVAL = 24 * 60 * 60 * 1000;
const DATA_RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface MetricsQuery {
  startDate: string;
  endDate: string;
}

export interface EventLogQuery {
  startDate: string;
  endDate: string;
  type?: CredentialEvent['type'];
}

export interface MetricsResult {
  metrics: DailyMetrics[];
  summary: {
    total_issued: number;
    total_attested: number;
    total_revoked: number;
  };
}

export interface AnomalyQuery {
  startDate: string;
  endDate: string;
  threshold?: number;
}

export function parseDateParam(value: string | undefined, defaultDaysAgo: number): string {
  if (!value) {
    return getDateDaysAgo(defaultDaysAgo);
  }
  const parsed = normalizeDateInput(value);
  if (!parsed) {
    throw new Error(`Invalid date: ${value}`);
  }
  return parsed;
}

export function buildMetricsQuery(startDate?: string, endDate?: string): MetricsQuery {
  const s = parseDateParam(startDate, 90);
  const e = parseDateParam(endDate, 0);
  if (s > e) {
    throw new Error('startDate must be before or equal to endDate');
  }
  return { startDate: s, endDate: e };
}

export function buildEventLogQuery(startDate?: string, endDate?: string, type?: string): EventLogQuery {
  const s = parseDateParam(startDate, 7);
  const e = parseDateParam(endDate, 0);
  if (s > e) {
    throw new Error('startDate must be before or equal to endDate');
  }
  const q: EventLogQuery = { startDate: s, endDate: e };
  if (type && isValidEventType(type)) {
    q.type = type as CredentialEvent['type'];
  }
  return q;
}

export function buildAnomalyQuery(startDate?: string, endDate?: string, threshold?: number): AnomalyQuery {
  const s = parseDateParam(startDate, 30);
  const e = parseDateParam(endDate, 0);
  if (s > e) {
    throw new Error('startDate must be before or equal to endDate');
  }
  return { startDate: s, endDate: e, threshold };
}

const RANGE_TO_DAYS: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90 };

/**
 * #1001: translates the `range=7d|30d|90d` query param used by the issuer
 * analytics endpoints into a `{days, startDate, endDate}` window, reusing
 * `getDateDaysAgo` the same way `buildMetricsQuery` etc. do.
 */
export function parseRangeParam(range: string | undefined): { days: number; startDate: string; endDate: string } {
  const key = range ?? '30d';
  const days = RANGE_TO_DAYS[key];
  if (days === undefined) {
    throw new Error(`range must be one of: ${Object.keys(RANGE_TO_DAYS).join(', ')}`);
  }
  return { days, startDate: getDateDaysAgo(days), endDate: getDateDaysAgo(0) };
}

function getDateDaysAgo(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().split('T')[0];
}

function normalizeDateInput(input: string): string | null {
  if (input.includes('T')) {
    const date = new Date(input);
    if (!isNaN(date.getTime())) {
      return date.toISOString().split('T')[0];
    }
  }
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (dateRegex.test(input)) {
    const date = new Date(input);
    if (!isNaN(date.getTime())) {
      return input;
    }
  }
  return null;
}

function isValidEventType(type: string): boolean {
  return ['issued', 'attested', 'revoked', 'suspended', 'verified', 'disputed'].includes(type);
}

/** UTC calendar date `days` ago, as YYYY-MM-DD; buckets dated before it are out of retention. */
function retentionCutoffDate(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
}

function emptyHourly(date: string, hour: number): HourlyMetrics {
  return {
    date,
    hour,
    issued_count: 0,
    attested_count: 0,
    revoked_count: 0,
    suspended_count: 0,
    verified_count: 0,
    unique_issuers: new Set(),
    unique_subjects: new Set(),
    unique_attestors: new Set(),
  };
}

/** Adds `bucket`'s counts and unique sets into `target[key]`. Used to merge deltas. */
function mergeBucket(target: Map<string, HourlyMetrics>, bucket: HourlyMetrics): void {
  const key = `${bucket.date}:${bucket.hour}`;
  const into = target.get(key) ?? emptyHourly(bucket.date, bucket.hour);
  into.issued_count += bucket.issued_count;
  into.attested_count += bucket.attested_count;
  into.revoked_count += bucket.revoked_count;
  into.suspended_count += bucket.suspended_count;
  into.verified_count += bucket.verified_count;
  bucket.unique_issuers.forEach((v) => into.unique_issuers.add(v));
  bucket.unique_subjects.forEach((v) => into.unique_subjects.add(v));
  bucket.unique_attestors.forEach((v) => into.unique_attestors.add(v));
  target.set(key, into);
}

function ratesFor(counts: { issued: number; attested: number; revoked: number; suspended: number; verified: number }) {
  const total = counts.issued + counts.attested + counts.revoked + counts.suspended + counts.verified;
  return {
    issuance_rate: total > 0 ? counts.issued / total : 0,
    revocation_rate: total > 0 ? counts.revoked / total : 0,
    attestation_rate: total > 0 ? counts.attested / total : 0,
  };
}

function toHourlyRow(bucket: HourlyMetrics): HourlyAggregateRow {
  return {
    date: bucket.date,
    hour: bucket.hour,
    issued_count: bucket.issued_count,
    attested_count: bucket.attested_count,
    revoked_count: bucket.revoked_count,
    suspended_count: bucket.suspended_count,
    verified_count: bucket.verified_count,
    unique_issuers: [...bucket.unique_issuers],
    unique_subjects: [...bucket.unique_subjects],
    unique_attestors: [...bucket.unique_attestors],
  };
}

function fromHourlyRow(row: HourlyAggregateRow): HourlyMetrics {
  return {
    date: row.date,
    hour: row.hour,
    issued_count: row.issued_count,
    attested_count: row.attested_count,
    revoked_count: row.revoked_count,
    suspended_count: row.suspended_count,
    verified_count: row.verified_count,
    unique_issuers: new Set(row.unique_issuers),
    unique_subjects: new Set(row.unique_subjects),
    unique_attestors: new Set(row.unique_attestors),
  };
}

function fromDailyRow(row: DailyAggregateRow): DailyMetrics {
  return {
    date: row.date,
    issued_count: row.issued_count,
    attested_count: row.attested_count,
    revoked_count: row.revoked_count,
    suspended_count: row.suspended_count,
    verified_count: row.verified_count,
    unique_issuers: row.unique_issuers.length,
    unique_subjects: row.unique_subjects.length,
    unique_attestors: row.unique_attestors.length,
    ...ratesFor({
      issued: row.issued_count,
      attested: row.attested_count,
      revoked: row.revoked_count,
      suspended: row.suspended_count,
      verified: row.verified_count,
    }),
    anomaly_score: row.anomaly_score,
  };
}

export class MetricsStore {
  private hourlyMetrics: Map<string, HourlyMetrics> = new Map();
  private dailyMetrics: Map<string, DailyMetrics> = new Map();
  private eventLog: CredentialEvent[] = [];
  /** Hourly deltas not yet written to the durable store (Issue #2130). */
  private pendingHourly: Map<string, HourlyMetrics> = new Map();
  private persistence?: MetricsAggregateStore;
  private persistTimer?: ReturnType<typeof setInterval>;

  recordEvent(event: CredentialEvent): void {
    this.eventLog.push(event);
    this.aggregateToHourly(event);
    this.aggregateToDaily(new Date(event.timestamp).toISOString().split('T')[0]);
    if (event.type === 'issued') liveDashboard.recordIssuance();
    else if (event.type === 'attested') liveDashboard.recordAttestation(true);
  }

  private aggregateToHourly(event: CredentialEvent): void {
    // Applied to the live view (reads) and to the pending delta (durable flush).
    this.applyEventToBuckets(this.hourlyMetrics, event);
    this.applyEventToBuckets(this.pendingHourly, event);
  }

  private applyEventToBuckets(buckets: Map<string, HourlyMetrics>, event: CredentialEvent): void {
    const date = new Date(event.timestamp);
    const dateStr = date.toISOString().split('T')[0];
    const hour = date.getUTCHours();
    const key = `${dateStr}:${hour}`;

    if (!buckets.has(key)) {
      buckets.set(key, emptyHourly(dateStr, hour));
    }

    const metrics = buckets.get(key)!;

    switch (event.type) {
      case 'issued':
        metrics.issued_count++;
        if (event.issuer) metrics.unique_issuers.add(event.issuer);
        if (event.subject) metrics.unique_subjects.add(event.subject);
        break;
      case 'attested':
        metrics.attested_count++;
        if (event.attestor) metrics.unique_attestors.add(event.attestor);
        break;
      case 'revoked':
        metrics.revoked_count++;
        break;
      case 'suspended':
        metrics.suspended_count++;
        break;
      case 'verified':
        metrics.verified_count++;
        break;
    }
  }

  aggregateToDaily(dateStr: string): void {
    const hourlyKeysForDate = Array.from(this.hourlyMetrics.keys()).filter((k) =>
      k.startsWith(dateStr)
    );

    if (hourlyKeysForDate.length === 0) return;

    let issued_count = 0;
    let attested_count = 0;
    let revoked_count = 0;
    let suspended_count = 0;
    let verified_count = 0;
    const issuers = new Set<string>();
    const subjects = new Set<string>();
    const attestors = new Set<string>();

    for (const key of hourlyKeysForDate) {
      const hourly = this.hourlyMetrics.get(key)!;
      issued_count += hourly.issued_count;
      attested_count += hourly.attested_count;
      revoked_count += hourly.revoked_count;
      suspended_count += hourly.suspended_count;
      verified_count += hourly.verified_count;
      hourly.unique_issuers.forEach((i) => issuers.add(i));
      hourly.unique_subjects.forEach((s) => subjects.add(s));
      hourly.unique_attestors.forEach((a) => attestors.add(a));
    }

    const total_credentials =
      issued_count + attested_count + revoked_count + suspended_count + verified_count;
    const daily: DailyMetrics = {
      date: dateStr,
      issued_count,
      attested_count,
      revoked_count,
      suspended_count,
      verified_count,
      unique_issuers: issuers.size,
      unique_subjects: subjects.size,
      unique_attestors: attestors.size,
      issuance_rate: total_credentials > 0 ? issued_count / total_credentials : 0,
      revocation_rate: total_credentials > 0 ? revoked_count / total_credentials : 0,
      attestation_rate: total_credentials > 0 ? attested_count / total_credentials : 0,
      anomaly_score: 0,
    };

    daily.anomaly_score = this.calculateAnomalyScore(daily);
    this.dailyMetrics.set(dateStr, daily);
  }

  private calculateAnomalyScore(metrics: DailyMetrics): number {
    const historical = Array.from(this.dailyMetrics.values());
    if (historical.length === 0) return 0;

    const avgIssued = historical.reduce((sum, m) => sum + m.issued_count, 0) / historical.length;
    const stdDev = Math.sqrt(
      historical.reduce((sum, m) => sum + Math.pow(m.issued_count - avgIssued, 2), 0) /
        historical.length
    );

    if (stdDev === 0) return 0;
    const zscore = Math.abs((metrics.issued_count - avgIssued) / stdDev);
    return Math.min(zscore, 5);
  }

  getMetrics(query: MetricsQuery): DailyMetrics[] {
    const start = new Date(query.startDate);
    const end = new Date(query.endDate);
    const result: DailyMetrics[] = [];

    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      const metrics = this.dailyMetrics.get(dateStr);
      if (metrics) result.push(metrics);
    }

    return result;
  }

  detectAnomalies(metrics: DailyMetrics[], threshold?: number): AnomalyDetectionResult[] {
    const anomalyThreshold = threshold ?? 2.5;
    return metrics.map((m) => {
      const historical = Array.from(this.dailyMetrics.values()).filter((h) => h.date < m.date);
      if (historical.length === 0) {
        return { is_anomalous: false, score: 0, zscore: 0, expected_range: { min: 0, max: 0 } };
      }

      const avgIssued = historical.reduce((sum, h) => sum + h.issued_count, 0) / historical.length;
      const stdDev = Math.sqrt(
        historical.reduce((sum, h) => sum + Math.pow(h.issued_count - avgIssued, 2), 0) /
          historical.length
      );

      const zscore = stdDev > 0 ? Math.abs((m.issued_count - avgIssued) / stdDev) : 0;
      const is_anomalous = zscore > anomalyThreshold;

      return {
        is_anomalous,
        score: m.anomaly_score,
        zscore,
        expected_range: {
          min: Math.max(0, avgIssued - 3 * stdDev),
          max: avgIssued + 3 * stdDev,
        },
        reason: is_anomalous ? `Z-score: ${zscore.toFixed(2)}, exceeds threshold of 2.5` : undefined,
      };
    });
  }

  cleanup(): void {
    const cutoffTime = Date.now() - DATA_RETENTION_MS;
    const dailyCutoffDate = retentionCutoffDate(DAILY_RETENTION_DAYS);
    const hourlyCutoffDate = retentionCutoffDate(HOURLY_RETENTION_DAYS);

    for (const [key] of this.dailyMetrics) {
      if (key < dailyCutoffDate) {
        this.dailyMetrics.delete(key);
      }
    }

    for (const [key] of this.hourlyMetrics) {
      if (key.split(':')[0] < hourlyCutoffDate) {
        this.hourlyMetrics.delete(key);
      }
    }

    this.eventLog = this.eventLog.filter(
      (e) => new Date(e.timestamp).getTime() > cutoffTime
    );
  }

  getEventLog(query: EventLogQuery): CredentialEvent[] {
    const start = new Date(query.startDate).getTime();
    const end = new Date(query.endDate).getTime();
    let events = this.eventLog.filter((e) => {
      const ts = new Date(e.timestamp).getTime();
      return ts >= start && ts <= end;
    });
    if (query.type) {
      events = events.filter((e) => e.type === query.type);
    }
    return events;
  }

  getSummary(): {
    total_events: number;
    total_days: number;
    retention_days: number;
  } {
    return {
      total_events: this.eventLog.length,
      total_days: this.dailyMetrics.size,
      retention_days: RETENTION_DAYS,
    };
  }

  getIssuerMetrics(issuer: string, periodDays = 30): IssuerMetrics {
    const now = Date.now();
    const windowStart = now - periodDays * 24 * 60 * 60 * 1000;

    const issuerEvents = this.eventLog.filter(
      (e) => new Date(e.timestamp).getTime() >= windowStart && e.issuer === issuer
    );

    const credentials_issued = issuerEvents.filter((e) => e.type === 'issued').length;
    const disputes = issuerEvents.filter((e) => e.type === 'disputed').length;
    const dispute_rate = credentials_issued > 0 ? disputes / credentials_issued : 0;

    // Compute avg attestation time from events that carry attestation_duration_ms
    const durations = issuerEvents
      .filter((e) => e.type === 'attested' && e.attestation_duration_ms != null)
      .map((e) => e.attestation_duration_ms as number);
    const avg_attestation_time_ms =
      durations.length > 0 ? durations.reduce((s, d) => s + d, 0) / durations.length : null;

    // Daily reputation trend: group issued/disputed by date
    const byDate: Record<string, { issued: number; disputed: number }> = {};
    for (const e of issuerEvents) {
      const date = e.timestamp.slice(0, 10);
      if (!byDate[date]) byDate[date] = { issued: 0, disputed: 0 };
      if (e.type === 'issued') byDate[date].issued++;
      if (e.type === 'disputed') byDate[date].disputed++;
    }
    const reputation_trend = Object.entries(byDate)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, counts]) => ({ date, ...counts }));

    return {
      issuer,
      period_days: periodDays,
      credentials_issued,
      avg_attestation_time_ms,
      dispute_rate,
      reputation_trend,
    };
  }

  // -------------------------------------------------------------------------
  // Durable aggregates (Issue #2130)
  // -------------------------------------------------------------------------

  /**
   * Starts writing aggregates to `store` every `intervalMs`. Call once the database
   * pool is ready. Without a store the aggregates stay process-local, as before.
   */
  attachPersistence(store: MetricsAggregateStore, intervalMs: number = DEFAULT_PERSIST_INTERVAL_MS): void {
    this.persistence = store;
    this.stopPersistence();
    this.persistTimer = setInterval(() => {
      this.persistTick().catch((err: unknown) => {
        logger.error('Metrics aggregate persistence failed', 'metrics', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, intervalMs);
    this.persistTimer.unref?.();
  }

  stopPersistence(): void {
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = undefined;
    }
  }

  /**
   * One persistence cycle: write this process's pending deltas, reload the shared
   * totals so this replica converges with the others, then apply retention.
   */
  async persistTick(): Promise<void> {
    await this.flush();
    await this.restore();
    await this.prune();
  }

  /**
   * Writes pending hourly deltas and their daily rollups in one transaction. On
   * failure the deltas go back into the pending buffer, so nothing is lost or counted twice.
   */
  async flush(): Promise<void> {
    const store = this.persistence;
    if (!store || this.pendingHourly.size === 0) return;

    const snapshot = [...this.pendingHourly.values()];
    this.pendingHourly = new Map();

    try {
      const dates = [...new Set(snapshot.map((b) => b.date))];
      const daily: DailyAggregateRow[] = dates.map((date) => {
        const delta = snapshot.filter((b) => b.date === date);
        const sum = (pick: (b: HourlyMetrics) => number) => delta.reduce((n, b) => n + pick(b), 0);
        const union = (pick: (b: HourlyMetrics) => Set<string>) => [...new Set(delta.flatMap((b) => [...pick(b)]))];
        this.aggregateToDaily(date);
        return {
          date,
          issued_count: sum((b) => b.issued_count),
          attested_count: sum((b) => b.attested_count),
          revoked_count: sum((b) => b.revoked_count),
          suspended_count: sum((b) => b.suspended_count),
          verified_count: sum((b) => b.verified_count),
          unique_issuers: union((b) => b.unique_issuers),
          unique_subjects: union((b) => b.unique_subjects),
          unique_attestors: union((b) => b.unique_attestors),
          anomaly_score: this.dailyMetrics.get(date)?.anomaly_score ?? 0,
        };
      });

      await store.commitDeltas(snapshot.map(toHourlyRow), daily);
    } catch (err) {
      for (const bucket of snapshot) {
        mergeBucket(this.pendingHourly, bucket);
      }
      throw err;
    }
  }

  /**
   * Rebuilds the live view from the shared store, then re-applies local deltas that
   * have not been flushed yet, so they are counted exactly once.
   */
  async restore(): Promise<void> {
    const store = this.persistence;
    if (!store) return;

    const [hourly, daily] = await Promise.all([
      store.loadHourly(retentionCutoffDate(HOURLY_RETENTION_DAYS)),
      store.loadDaily(retentionCutoffDate(DAILY_RETENTION_DAYS)),
    ]);

    const buckets = new Map<string, HourlyMetrics>();
    for (const row of hourly) {
      buckets.set(`${row.date}:${row.hour}`, fromHourlyRow(row));
    }
    for (const bucket of this.pendingHourly.values()) {
      mergeBucket(buckets, bucket);
    }
    this.hourlyMetrics = buckets;

    this.dailyMetrics = new Map(daily.map((row) => [row.date, fromDailyRow(row)]));
    for (const date of new Set([...buckets.values()].map((b) => b.date))) {
      this.aggregateToDaily(date);
    }
  }

  /** Deletes stored buckets outside their retention windows. */
  async prune(): Promise<void> {
    const store = this.persistence;
    if (!store) return;
    await store.prune(retentionCutoffDate(HOURLY_RETENTION_DAYS), retentionCutoffDate(DAILY_RETENTION_DAYS));
  }

  reset(): void {
    this.hourlyMetrics.clear();
    this.dailyMetrics.clear();
    this.pendingHourly.clear();
    this.eventLog = [];
  }
}

export const metricsStore = new MetricsStore();
