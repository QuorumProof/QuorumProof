/**
 * Sybil Attack Detection Service (Issue #1579)
 *
 * Detects and flags suspicious Sybil attack patterns including:
 * - Rapid credential creation across accounts
 * - Behavioral anomalies
 * - Credential creation scoring
 * - High-risk account alerting
 *
 * Persistence (Issue #2127): activity, scores and alerts are stored through a
 * SybilDetectionStore. With the shared Postgres pool initialised this is the
 * `sybil_*` tables, so flagged accounts stay flagged across restarts. Without a
 * pool the in-memory store is used (tests, local runs).
 */

import { randomBytes } from 'crypto';
import { tryGetPool } from '../db.js';
import { PgSybilDetectionStore, InMemorySybilDetectionStore, type SybilDetectionStore } from '../stores/sybilDetectionStore.js';

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface SybilDetectionServiceOptions {
  store?: SybilDetectionStore;
}

export interface AccountActivity {
  address: string;
  credential_count: number;
  last_credential_created: string;
  creation_timestamps: number[];
}

export interface SybilScore {
  address: string;
  score: number;
  risk_level: RiskLevel;
  factors: SybilScoreFactor[];
  calculated_at: string;
}

export interface SybilScoreFactor {
  name: string;
  weight: number;
  value: number;
  contribution: number;
}

export interface AnomalyAlert {
  alert_id: string;
  address: string;
  alert_type: 'rapid_creation' | 'unusual_pattern' | 'high_score' | 'bulk_activity';
  severity: RiskLevel;
  description: string;
  evidence: Record<string, unknown>;
  created_at: string;
  dismissed: boolean;
}

export class SybilDetectionService {
  private readonly injectedStore?: SybilDetectionStore;
  private memoryFallback?: InMemorySybilDetectionStore;

  private readonly RAPID_CREATION_THRESHOLD = 5; // credentials
  private readonly RAPID_CREATION_WINDOW = 60 * 60 * 1000; // 1 hour in ms
  private readonly ANOMALY_SCORE_THRESHOLD = 70;
  private readonly CRITICAL_SCORE_THRESHOLD = 85;

  constructor(options: SybilDetectionServiceOptions = {}) {
    this.injectedStore = options.store;
  }

  /**
   * Resolved per call so a service created before initPool() still uses Postgres.
   * Without a pool each instance gets its own in-memory store, so instances stay isolated.
   */
  private get store(): SybilDetectionStore {
    if (this.injectedStore) return this.injectedStore;
    const pool = tryGetPool();
    if (pool) return new PgSybilDetectionStore(pool);
    this.memoryFallback ??= new InMemorySybilDetectionStore();
    return this.memoryFallback;
  }

  /**
   * Records a credential creation event
   */
  async recordCredentialCreation(address: string): Promise<void> {
    const now = Date.now();

    // One atomic read-modify-write, so concurrent events for an account are all counted.
    const activity = await this.store.updateAccountActivity(address, (current) => {
      if (current) {
        // Keep only last 24 hours of timestamps
        const timestamps = [...current.creation_timestamps, now].filter(
          ts => now - ts < 24 * 60 * 60 * 1000
        );
        return {
          ...current,
          credential_count: current.credential_count + 1,
          last_credential_created: new Date().toISOString(),
          creation_timestamps: timestamps,
        };
      }
      return {
        address,
        credential_count: 1,
        last_credential_created: new Date().toISOString(),
        creation_timestamps: [now],
      };
    });

    await this.checkForAnomalies(activity);
    await this.updateSybilScore(activity);
  }

  /**
   * Analyzes behavioral patterns for Sybil indicators
   */
  private async checkForAnomalies(activity: AccountActivity): Promise<void> {
    const address = activity.address;
    const now = Date.now();
    const recentCreations = activity.creation_timestamps.filter(
      ts => now - ts < this.RAPID_CREATION_WINDOW
    );

    if (recentCreations.length >= this.RAPID_CREATION_THRESHOLD) {
      await this.createAlert(
        address,
        'rapid_creation',
        'high',
        `${recentCreations.length} credentials created in the last hour`,
        {
          creation_count: recentCreations.length,
          time_window_minutes: 60,
          threshold: this.RAPID_CREATION_THRESHOLD,
        }
      );
    }

    const timeDiffs = this.calculateTimeDifferences(recentCreations);
    if (this.detectUnusualPattern(timeDiffs)) {
      await this.createAlert(
        address,
        'unusual_pattern',
        'medium',
        'Unusual credential creation pattern detected',
        {
          time_differences: timeDiffs,
          pattern: 'automated_or_coordinated',
        }
      );
    }
  }

  /**
   * Calculates Sybil score based on multiple factors
   */
  private async updateSybilScore(activity: AccountActivity): Promise<void> {
    const address = activity.address;

    const now = Date.now();
    const factors: SybilScoreFactor[] = [];

    const creationRateFactor = this.calculateCreationRateFactor(activity);
    factors.push(creationRateFactor);

    const timingPatternFactor = this.calculateTimingPatternFactor(activity.creation_timestamps);
    factors.push(timingPatternFactor);

    const volumeFactor = this.calculateVolumeFactor(activity.credential_count);
    factors.push(volumeFactor);

    const recencyFactor = this.calculateRecencyFactor(activity.last_credential_created);
    factors.push(recencyFactor);

    const totalScore = factors.reduce((sum, f) => sum + f.contribution, 0);
    const normalizedScore = Math.min(100, Math.max(0, totalScore));

    const riskLevel = this.scoreToRiskLevel(normalizedScore);

    const sybilScore: SybilScore = {
      address,
      score: normalizedScore,
      risk_level: riskLevel,
      factors,
      calculated_at: new Date().toISOString(),
    };

    await this.store.upsertSybilScore(sybilScore);

    if (normalizedScore >= this.CRITICAL_SCORE_THRESHOLD) {
      await this.createAlert(
        address,
        'high_score',
        'critical',
        `Critical Sybil score: ${normalizedScore.toFixed(1)}`,
        { score: normalizedScore, factors }
      );
    }
  }

  /**
   * Calculates creation rate factor (how fast credentials are created)
   */
  private calculateCreationRateFactor(activity: AccountActivity): SybilScoreFactor {
    const now = Date.now();
    const oneHourAgo = now - this.RAPID_CREATION_WINDOW;
    const recentCount = activity.creation_timestamps.filter(ts => ts >= oneHourAgo).length;

    const value = Math.min(recentCount / this.RAPID_CREATION_THRESHOLD, 1);
    const weight = 0.35;

    return {
      name: 'creation_rate',
      weight,
      value,
      contribution: value * weight * 100,
    };
  }

  /**
   * Calculates timing pattern factor (unusually synchronized)
   */
  private calculateTimingPatternFactor(timestamps: number[]): SybilScoreFactor {
    if (timestamps.length < 2) {
      return { name: 'timing_pattern', weight: 0.25, value: 0, contribution: 0 };
    }

    const diffs = this.calculateTimeDifferences(timestamps);
    const avgDiff = diffs.reduce((a, b) => a + b, 0) / diffs.length;
    const stdDev = this.calculateStdDev(diffs, avgDiff);

    const isAnomalous = stdDev < 1000; // < 1 second std dev suggests automation
    const value = isAnomalous ? 1 : Math.max(0, 1 - stdDev / 10000);
    const weight = 0.25;

    return {
      name: 'timing_pattern',
      weight,
      value,
      contribution: value * weight * 100,
    };
  }

  /**
   * Calculates volume factor (total credentials created)
   */
  private calculateVolumeFactor(count: number): SybilScoreFactor {
    const weight = 0.2;
    const value = Math.min(count / 100, 1);

    return {
      name: 'credential_volume',
      weight,
      value,
      contribution: value * weight * 100,
    };
  }

  /**
   * Calculates recency factor (how recent the activity is)
   */
  private calculateRecencyFactor(lastCreated: string): SybilScoreFactor {
    const lastCreatedTime = new Date(lastCreated).getTime();
    const now = Date.now();
    const ageMs = now - lastCreatedTime;
    const oneDayMs = 24 * 60 * 60 * 1000;

    const value = Math.max(0, 1 - ageMs / oneDayMs);
    const weight = 0.2;

    return {
      name: 'recency',
      weight,
      value,
      contribution: value * weight * 100,
    };
  }

  /**
   * Gets the Sybil score for an address
   */
  async getSybilScore(address: string): Promise<SybilScore | null> {
    return this.store.getSybilScore(address);
  }

  /**
   * Gets account activity for an address
   */
  async getAccountActivity(address: string): Promise<AccountActivity | null> {
    return this.store.getAccountActivity(address);
  }

  /**
   * Creates an anomaly alert
   */
  private async createAlert(
    address: string,
    alertType: AnomalyAlert['alert_type'],
    severity: RiskLevel,
    description: string,
    evidence: Record<string, unknown>
  ): Promise<void> {
    const alertId = `alert_${Date.now()}_${randomBytes(16).toString('hex')}`;

    const alert: AnomalyAlert = {
      alert_id: alertId,
      address,
      alert_type: alertType,
      severity,
      description,
      evidence,
      created_at: new Date().toISOString(),
      dismissed: false,
    };

    await this.store.insertAlert(alert);
  }

  /**
   * Gets active alerts for an address
   */
  async getAlertsForAddress(address: string): Promise<AnomalyAlert[]> {
    return this.store.listActiveAlertsForAddress(address);
  }

  /**
   * Dismisses an alert
   */
  async dismissAlert(alertId: string): Promise<boolean> {
    return this.store.dismissAlert(alertId);
  }

  /**
   * Gets all active alerts
   */
  async getAllActiveAlerts(): Promise<AnomalyAlert[]> {
    return this.store.listAllActiveAlerts();
  }

  /**
   * Gets high-risk accounts
   */
  async getHighRiskAccounts(): Promise<SybilScore[]> {
    return this.store.listHighRiskScores();
  }

  private detectUnusualPattern(timeDiffs: number[]): boolean {
    if (timeDiffs.length < 2) return false;
    const stdDev = this.calculateStdDev(timeDiffs, this.calculateMean(timeDiffs));
    return stdDev < 1000;
  }

  private calculateTimeDifferences(timestamps: number[]): number[] {
    const sorted = [...timestamps].sort((a, b) => a - b);
    const diffs: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      diffs.push(sorted[i] - sorted[i - 1]);
    }
    return diffs;
  }

  private calculateMean(values: number[]): number {
    return values.reduce((a, b) => a + b, 0) / values.length;
  }

  private calculateStdDev(values: number[], mean: number): number {
    const variance = values.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) / values.length;
    return Math.sqrt(variance);
  }

  private scoreToRiskLevel(score: number): RiskLevel {
    if (score >= this.CRITICAL_SCORE_THRESHOLD) return 'critical';
    if (score >= this.ANOMALY_SCORE_THRESHOLD) return 'high';
    if (score >= 40) return 'medium';
    return 'low';
  }
}
