/**
 * Restart durability for Sybil detection state — Issue #2127.
 *
 * The in-memory store case always runs. The Postgres case runs only when
 * DATABASE_URL is set (CI's db-migrations job and local docker Postgres).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { SybilDetectionService } from '../src/services/sybilDetection.js';
import { InMemorySybilDetectionStore } from '../src/stores/sybilDetectionStore.js';
import { initPool, closePool, getPool } from '../src/db.js';
import { DEFAULT_MIGRATIONS_DIR } from '../src/migrations/runner.js';
import { readFileSync } from 'fs';
import path from 'path';

const uniqueAddress = (label: string) => `G${label}_${randomBytes(6).toString('hex')}`;

/**
 * Applies only this feature's migration. The full chain is not used here
 * because an earlier 0007 migration is not idempotent on a fresh database.
 * The file is idempotent (IF NOT EXISTS), so re-running it is safe.
 */
const SYBIL_MIGRATION = path.join(DEFAULT_MIGRATIONS_DIR, '0011_sybil_detection.up.sql');

async function flagAccount(service: SybilDetectionService, address: string): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await service.recordCredentialCreation(address);
  }
}

describe('SybilDetectionService persistence (in-memory store)', () => {
  it('keeps a flagged account flagged after a service restart', async () => {
    const store = new InMemorySybilDetectionStore();
    const address = uniqueAddress('MEM');

    await flagAccount(new SybilDetectionService({ store }), address);

    // Simulate a restart: a brand-new service instance backed by the same storage.
    const restarted = new SybilDetectionService({ store });

    const alerts = await restarted.getAlertsForAddress(address);
    expect(alerts.some((a) => a.alert_type === 'rapid_creation')).toBe(true);

    const score = await restarted.getSybilScore(address);
    expect(score).not.toBeNull();
    expect(['high', 'critical']).toContain(score?.risk_level);

    const activity = await restarted.getAccountActivity(address);
    expect(activity?.credential_count).toBe(6);
  });

  it('counts every event when they arrive concurrently', async () => {
    const store = new InMemorySybilDetectionStore();
    const address = uniqueAddress('CONC');
    const service = new SybilDetectionService({ store });

    await Promise.all(Array.from({ length: 20 }, () => service.recordCredentialCreation(address)));

    expect((await service.getAccountActivity(address))?.credential_count).toBe(20);
  });

  it('keeps dismissals across a restart', async () => {
    const store = new InMemorySybilDetectionStore();
    const address = uniqueAddress('DISMISS');
    const first = new SybilDetectionService({ store });
    await flagAccount(first, address);
    const [alert] = await first.getAlertsForAddress(address);

    await first.dismissAlert(alert.alert_id);

    const restarted = new SybilDetectionService({ store });
    const remaining = await restarted.getAlertsForAddress(address);
    expect(remaining.find((a) => a.alert_id === alert.alert_id)).toBeUndefined();
  });
});

describe.skipIf(!process.env.DATABASE_URL)('SybilDetectionService persistence (Postgres)', () => {
  beforeAll(async () => {
    const pool = await initPool(process.env.DATABASE_URL as string);
    await pool.query(readFileSync(SYBIL_MIGRATION, 'utf8'));
  });

  afterAll(async () => {
    await closePool();
  });

  it('counts every event when they arrive concurrently', async () => {
    const address = uniqueAddress('PGCONC');
    const service = new SybilDetectionService();

    await Promise.all(Array.from({ length: 20 }, () => service.recordCredentialCreation(address)));

    expect((await service.getAccountActivity(address))?.credential_count).toBe(20);
  });

  it('keeps a flagged account flagged after the pool and service are restarted', async () => {
    const address = uniqueAddress('PG');
    await flagAccount(new SybilDetectionService(), address);

    // Simulate a process restart: drop every connection, reinitialise the pool,
    // and build a new service that has no in-process state.
    await closePool();
    await initPool(process.env.DATABASE_URL as string);
    const restarted = new SybilDetectionService();

    const score = await restarted.getSybilScore(address);
    expect(score).not.toBeNull();
    expect(['high', 'critical']).toContain(score?.risk_level);

    const alerts = await restarted.getAlertsForAddress(address);
    expect(alerts.length).toBeGreaterThan(0);

    const { rows } = await getPool().query(
      'SELECT COUNT(*)::int AS n FROM sybil_anomaly_alerts WHERE address = $1',
      [address],
    );
    expect(rows[0].n).toBe(alerts.length);
  });
});
