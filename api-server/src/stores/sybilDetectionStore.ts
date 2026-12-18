/**
 * Durable storage for Sybil detection state — Issue #2127.
 *
 * Holds account activity, Sybil scores and anomaly alerts. Two implementations:
 *   - PgSybilDetectionStore: Postgres (tables from migration 0011). Used whenever
 *     the shared pool is initialised, so state survives restarts.
 *   - InMemorySybilDetectionStore: process-local fallback for tests and for runs
 *     without DATABASE_URL. Values are copied on every read and write so callers
 *     cannot mutate stored state by reference.
 */

import type { Pool as PgPool } from 'pg';
import type {
  AccountActivity,
  AnomalyAlert,
  SybilScore,
  SybilScoreFactor,
  RiskLevel,
} from '../services/sybilDetection.js';

export interface SybilDetectionStore {
  getAccountActivity(address: string): Promise<AccountActivity | null>;
  /**
   * Atomically reads an account's activity, applies `update`, and saves the result.
   * `update` receives null for an account with no activity yet. Concurrent calls for
   * one address run one after another, so no credential event is lost.
   */
  updateAccountActivity(
    address: string,
    update: (current: AccountActivity | null) => AccountActivity,
  ): Promise<AccountActivity>;

  getSybilScore(address: string): Promise<SybilScore | null>;
  upsertSybilScore(score: SybilScore): Promise<void>;
  listHighRiskScores(): Promise<SybilScore[]>;

  insertAlert(alert: AnomalyAlert): Promise<void>;
  listActiveAlertsForAddress(address: string): Promise<AnomalyAlert[]>;
  listAllActiveAlerts(): Promise<AnomalyAlert[]>;
  /** Marks an alert dismissed. Returns false when no such alert exists. */
  dismissAlert(alertId: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Postgres implementation
// ---------------------------------------------------------------------------

interface ActivityRow {
  address: string;
  credential_count: number;
  last_credential_created: Date | string;
  creation_timestamps: Array<string | number>;
}

interface ScoreRow {
  address: string;
  score: number | string;
  risk_level: RiskLevel;
  factors: SybilScoreFactor[];
  calculated_at: Date | string;
}

interface AlertRow {
  alert_id: string;
  address: string;
  alert_type: AnomalyAlert['alert_type'];
  severity: RiskLevel;
  description: string;
  evidence: Record<string, unknown>;
  created_at: Date | string;
  dismissed: boolean;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToActivity(row: ActivityRow): AccountActivity {
  return {
    address: row.address,
    credential_count: Number(row.credential_count),
    last_credential_created: toIso(row.last_credential_created),
    creation_timestamps: row.creation_timestamps.map((ts) => Number(ts)),
  };
}

function rowToScore(row: ScoreRow): SybilScore {
  return {
    address: row.address,
    score: Number(row.score),
    risk_level: row.risk_level,
    factors: row.factors,
    calculated_at: toIso(row.calculated_at),
  };
}

function rowToAlert(row: AlertRow): AnomalyAlert {
  return {
    alert_id: row.alert_id,
    address: row.address,
    alert_type: row.alert_type,
    severity: row.severity,
    description: row.description,
    evidence: row.evidence,
    created_at: toIso(row.created_at),
    dismissed: row.dismissed,
  };
}

export class PgSybilDetectionStore implements SybilDetectionStore {
  constructor(private readonly pool: PgPool) {}

  async getAccountActivity(address: string): Promise<AccountActivity | null> {
    const { rows } = await this.pool.query<ActivityRow>(
      `SELECT address, credential_count, last_credential_created, creation_timestamps
         FROM sybil_account_activity WHERE address = $1`,
      [address],
    );
    return rows[0] ? rowToActivity(rows[0]) : null;
  }

  async updateAccountActivity(
    address: string,
    update: (current: AccountActivity | null) => AccountActivity,
  ): Promise<AccountActivity> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialises writers for this address, including the first insert, which a row lock cannot cover.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [address]);
      const { rows } = await client.query<ActivityRow>(
        `SELECT address, credential_count, last_credential_created, creation_timestamps
           FROM sybil_account_activity WHERE address = $1`,
        [address],
      );
      const next = update(rows[0] ? rowToActivity(rows[0]) : null);
      await client.query(
        `INSERT INTO sybil_account_activity
           (address, credential_count, last_credential_created, creation_timestamps)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (address) DO UPDATE SET
           credential_count = EXCLUDED.credential_count,
           last_credential_created = EXCLUDED.last_credential_created,
           creation_timestamps = EXCLUDED.creation_timestamps`,
        [next.address, next.credential_count, next.last_credential_created, next.creation_timestamps],
      );
      await client.query('COMMIT');
      return next;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getSybilScore(address: string): Promise<SybilScore | null> {
    const { rows } = await this.pool.query<ScoreRow>(
      `SELECT address, score, risk_level, factors, calculated_at
         FROM sybil_scores WHERE address = $1`,
      [address],
    );
    return rows[0] ? rowToScore(rows[0]) : null;
  }

  async upsertSybilScore(score: SybilScore): Promise<void> {
    await this.pool.query(
      `INSERT INTO sybil_scores (address, score, risk_level, factors, calculated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (address) DO UPDATE SET
         score = EXCLUDED.score,
         risk_level = EXCLUDED.risk_level,
         factors = EXCLUDED.factors,
         calculated_at = EXCLUDED.calculated_at`,
      [score.address, score.score, score.risk_level, JSON.stringify(score.factors), score.calculated_at],
    );
  }

  async listHighRiskScores(): Promise<SybilScore[]> {
    const { rows } = await this.pool.query<ScoreRow>(
      `SELECT address, score, risk_level, factors, calculated_at
         FROM sybil_scores WHERE risk_level IN ('high', 'critical')
        ORDER BY address`,
    );
    return rows.map(rowToScore);
  }

  async insertAlert(alert: AnomalyAlert): Promise<void> {
    await this.pool.query(
      `INSERT INTO sybil_anomaly_alerts
         (alert_id, address, alert_type, severity, description, evidence, created_at, dismissed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        alert.alert_id,
        alert.address,
        alert.alert_type,
        alert.severity,
        alert.description,
        JSON.stringify(alert.evidence),
        alert.created_at,
        alert.dismissed,
      ],
    );
  }

  async listActiveAlertsForAddress(address: string): Promise<AnomalyAlert[]> {
    const { rows } = await this.pool.query<AlertRow>(
      `SELECT * FROM sybil_anomaly_alerts
        WHERE address = $1 AND dismissed = false
        ORDER BY created_at, alert_id`,
      [address],
    );
    return rows.map(rowToAlert);
  }

  async listAllActiveAlerts(): Promise<AnomalyAlert[]> {
    const { rows } = await this.pool.query<AlertRow>(
      `SELECT * FROM sybil_anomaly_alerts
        WHERE dismissed = false
        ORDER BY created_at, alert_id`,
    );
    return rows.map(rowToAlert);
  }

  async dismissAlert(alertId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'UPDATE sybil_anomaly_alerts SET dismissed = true WHERE alert_id = $1',
      [alertId],
    );
    return (rowCount ?? 0) > 0;
  }
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

const clone = <T>(value: T): T => structuredClone(value);

export class InMemorySybilDetectionStore implements SybilDetectionStore {
  private activity = new Map<string, AccountActivity>();
  private scores = new Map<string, SybilScore>();
  private alerts = new Map<string, AnomalyAlert>();

  async getAccountActivity(address: string): Promise<AccountActivity | null> {
    const found = this.activity.get(address);
    return found ? clone(found) : null;
  }

  async updateAccountActivity(
    address: string,
    update: (current: AccountActivity | null) => AccountActivity,
  ): Promise<AccountActivity> {
    // No await inside: the read-modify-write is atomic on the single JS thread.
    const current = this.activity.get(address);
    const next = update(current ? clone(current) : null);
    this.activity.set(address, clone(next));
    return clone(next);
  }

  async getSybilScore(address: string): Promise<SybilScore | null> {
    const found = this.scores.get(address);
    return found ? clone(found) : null;
  }

  async upsertSybilScore(score: SybilScore): Promise<void> {
    this.scores.set(score.address, clone(score));
  }

  async listHighRiskScores(): Promise<SybilScore[]> {
    return [...this.scores.values()]
      .filter((s) => s.risk_level === 'high' || s.risk_level === 'critical')
      .sort((a, b) => a.address.localeCompare(b.address))
      .map(clone);
  }

  async insertAlert(alert: AnomalyAlert): Promise<void> {
    this.alerts.set(alert.alert_id, clone(alert));
  }

  async listActiveAlertsForAddress(address: string): Promise<AnomalyAlert[]> {
    return this.sortedActiveAlerts((a) => a.address === address);
  }

  async listAllActiveAlerts(): Promise<AnomalyAlert[]> {
    return this.sortedActiveAlerts(() => true);
  }

  async dismissAlert(alertId: string): Promise<boolean> {
    const alert = this.alerts.get(alertId);
    if (!alert) return false;
    alert.dismissed = true;
    return true;
  }

  private sortedActiveAlerts(keep: (a: AnomalyAlert) => boolean): AnomalyAlert[] {
    return [...this.alerts.values()]
      .filter((a) => !a.dismissed && keep(a))
      .sort((a, b) =>
        a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.alert_id.localeCompare(b.alert_id),
      )
      .map(clone);
  }
}
