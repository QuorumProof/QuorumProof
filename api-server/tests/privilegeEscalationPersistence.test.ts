/**
 * Durability of MFA challenges and pending approvals — Issue #2129.
 *
 * The in-memory store cases always run. The Postgres cases run only when
 * DATABASE_URL is set (local docker Postgres or a CI database).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import { PrivilegeEscalationManager } from '../src/services/privilegeEscalationPrevention.js';
import { InMemoryPrivilegeEscalationStore } from '../src/stores/privilegeEscalationStore.js';
import { initPool, closePool, getPool } from '../src/db.js';
import { DEFAULT_MIGRATIONS_DIR } from '../src/migrations/runner.js';

const PRIVILEGE_MIGRATION = path.join(DEFAULT_MIGRATIONS_DIR, '0013_privilege_escalation.up.sql');
const uniqueUser = (label: string) => `user-${label}-${randomBytes(6).toString('hex')}`;

/**
 * The code is never returned to callers, so tests pin it with the injectable
 * code generator and then submit that same code.
 */
function managerWithCode(code: string, store?: InMemoryPrivilegeEscalationStore): PrivilegeEscalationManager {
  return new PrivilegeEscalationManager({ store, generateCode: () => code });
}

async function issueChallengeWithKnownCode(
  manager: PrivilegeEscalationManager,
  userId: string,
): Promise<void> {
  await manager.requireMFAForEscalation(userId);
}

describe('PrivilegeEscalationManager persistence (in-memory store)', () => {
  it('lets a challenge issued before a restart be completed after it', async () => {
    const store = new InMemoryPrivilegeEscalationStore();
    const userId = uniqueUser('restart');
    await issueChallengeWithKnownCode(managerWithCode('123456', store), userId);

    const restarted = new PrivilegeEscalationManager({ store });
    expect(await restarted.verifyMFACode(userId, '123456')).toBe(true);
  });

  it('accepts a challenge code only once', async () => {
    const store = new InMemoryPrivilegeEscalationStore();
    const manager = managerWithCode('654321', store);
    const userId = uniqueUser('single');
    await issueChallengeWithKnownCode(manager, userId);

    expect(await manager.verifyMFACode(userId, '654321')).toBe(true);
    expect(await new PrivilegeEscalationManager({ store }).verifyMFACode(userId, '654321')).toBe(false);
  });

  it('keeps pending approvals and their approvers across a restart', async () => {
    const store = new InMemoryPrivilegeEscalationStore();
    const manager = new PrivilegeEscalationManager({ store });
    const requestId = await manager.submitApprovalRequest('user-x', 'admin', ['approver-1', 'approver-2']);
    await manager.approvePrivilegeChange(requestId, 'approver-1');

    const restarted = new PrivilegeEscalationManager({ store });
    const pending = await restarted.getPendingApprovals();
    const entry = pending.find((p) => p.requestId === requestId);

    expect(entry?.request.approvers).toEqual(['approver-1', 'approver-2']);
    expect(entry?.request.approvedBy).toEqual(['approver-1']);
  });

  it('does not restore a rejected approval after a restart', async () => {
    const store = new InMemoryPrivilegeEscalationStore();
    const manager = new PrivilegeEscalationManager({ store });
    const requestId = await manager.submitApprovalRequest('user-y', 'admin', ['approver-1']);
    await manager.rejectPrivilegeChange(requestId, 'approver-1', 'not needed');

    const restarted = new PrivilegeEscalationManager({ store });
    const pending = await restarted.getPendingApprovals();
    expect(pending.find((p) => p.requestId === requestId)).toBeUndefined();
  });
});

describe.skipIf(!process.env.DATABASE_URL)('PrivilegeEscalationManager persistence (Postgres)', () => {
  beforeAll(async () => {
    const pool = await initPool(process.env.DATABASE_URL as string);
    await pool.query(readFileSync(PRIVILEGE_MIGRATION, 'utf8'));
  });

  afterAll(async () => {
    await closePool();
  });

  it('completes an MFA challenge issued before a pool and manager restart', async () => {
    const userId = uniqueUser('pg-restart');
    await issueChallengeWithKnownCode(managerWithCode('222333'), userId);

    await closePool();
    await initPool(process.env.DATABASE_URL as string);

    expect(await new PrivilegeEscalationManager().verifyMFACode(userId, '222333')).toBe(true);
  });

  it('expires a challenge after its window, including across a restart', async () => {
    const userId = uniqueUser('pg-expiry');
    await issueChallengeWithKnownCode(managerWithCode('444555'), userId);

    // Move the clock past the 5-minute challenge window, then "restart".
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      await closePool();
      await initPool(process.env.DATABASE_URL as string);

      expect(await new PrivilegeEscalationManager().verifyMFACode(userId, '444555')).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    const { rowCount } = await getPool().query(
      'SELECT 1 FROM privilege_mfa_challenges WHERE user_id = $1',
      [userId],
    );
    expect(rowCount).toBe(0);
  });

  it('accepts only one of two concurrent correct submissions', async () => {
    const userId = uniqueUser('pg-race');
    await issueChallengeWithKnownCode(managerWithCode('777888'), userId);

    const results = await Promise.all([
      new PrivilegeEscalationManager().verifyMFACode(userId, '777888'),
      new PrivilegeEscalationManager().verifyMFACode(userId, '777888'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('keeps a pending approval and its approvers after a restart', async () => {
    const manager = new PrivilegeEscalationManager();
    const requestId = await manager.submitApprovalRequest('user-pg', 'superadmin', ['a1', 'a2']);
    await manager.approvePrivilegeChange(requestId, 'a2');

    await closePool();
    await initPool(process.env.DATABASE_URL as string);

    const pending = await new PrivilegeEscalationManager().getPendingApprovals();
    const entry = pending.find((p) => p.requestId === requestId);
    expect(entry?.request.approvers).toEqual(['a1', 'a2']);
    expect(entry?.request.approvedBy).toEqual(['a2']);
  });
});
