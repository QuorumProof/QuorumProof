import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { logger } from './logger.js';
import { tryGetPool } from '../db.js';
import {
  PgPrivilegeEscalationStore,
  InMemoryPrivilegeEscalationStore,
  type PrivilegeEscalationStore,
} from '../stores/privilegeEscalationStore.js';

/*
 * Persistence (Issue #2129): MFA challenges and pending approvals (with their
 * approvers) are stored through a PrivilegeEscalationStore. With the shared
 * Postgres pool initialised this is the `privilege_*` tables, so a challenge
 * issued before a restart can still be completed and a granted approval is not
 * lost. Without a pool the in-memory store is used. The audit log remains
 * in-process for now.
 */

interface PrivilegeChangeAuditLog {
  userId: string;
  previousRole: string;
  newRole: string;
  timestamp: string;
  requester: string;
  mfaVerified: boolean;
  approvals: string[];
  status: 'pending' | 'approved' | 'rejected' | 'completed';
}

interface MFAChallenge {
  userId: string;
  method: string;
  expiresAt: number;
  attempts: number;
}

interface PrivilegeChangeRequest {
  userId: string;
  newRole: string;
  reason?: string;
  mfaVerified?: boolean;
  approvalRequired?: boolean;
  approvers?: string[];
  approvedBy?: string[];
}

export interface PrivilegeEscalationManagerOptions {
  store?: PrivilegeEscalationStore;
  /** Produces MFA codes. Defaults to a random 6-digit code; tests inject fixed codes. */
  generateCode?: () => string;
}

/** Hex SHA-256 of the salted code. The code itself is never stored. */
function hashCode(salt: string, code: string): string {
  return createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

function digestsMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

class PrivilegeEscalationManager {
  private auditLog: PrivilegeChangeAuditLog[] = [];
  private readonly injectedStore?: PrivilegeEscalationStore;
  private readonly generateCode: () => string;
  private memoryFallback?: InMemoryPrivilegeEscalationStore;
  private readonly MFA_TIMEOUT = 5 * 60 * 1000; // 5 minutes
  private readonly MFA_MAX_ATTEMPTS = 3;
  private readonly ADMIN_ROLES = ['admin', 'superadmin'];

  constructor(options: PrivilegeEscalationManagerOptions = {}) {
    this.injectedStore = options.store;
    this.generateCode = options.generateCode ?? (() => String(randomInt(100000, 1000000)));
  }

  /**
   * Resolved per call so a manager created before initPool() still uses Postgres.
   * Without a pool each instance gets its own in-memory store.
   */
  private get store(): PrivilegeEscalationStore {
    if (this.injectedStore) return this.injectedStore;
    const pool = tryGetPool();
    if (pool) return new PgPrivilegeEscalationStore(pool);
    this.memoryFallback ??= new InMemoryPrivilegeEscalationStore();
    return this.memoryFallback;
  }

  logPrivilegeChange(
    userId: string,
    previousRole: string,
    newRole: string,
    requester: string,
    mfaVerified: boolean = false,
  ): PrivilegeChangeAuditLog {
    const entry: PrivilegeChangeAuditLog = {
      userId,
      previousRole,
      newRole,
      timestamp: new Date().toISOString(),
      requester,
      mfaVerified,
      approvals: [],
      status: 'pending',
    };

    this.auditLog.push(entry);

    logger.warn(
      `Privilege change requested for user ${userId}`,
      'privilege-escalation',
      {
        userId,
        previousRole,
        newRole,
        requester,
        mfaVerified,
      },
    );

    return entry;
  }

  async requireMFAForEscalation(userId: string): Promise<MFAChallenge> {
    const code = this.generateCode();
    const codeSalt = randomBytes(16).toString('hex');
    const expiresAt = Date.now() + this.MFA_TIMEOUT;

    // Replaces any earlier challenge for this user; the code is stored only as a digest.
    await this.store.saveMfaChallenge({
      userId,
      method: 'totp',
      codeSalt,
      codeHash: hashCode(codeSalt, code),
      expiresAt,
      attempts: 0,
    });

    logger.info(
      `MFA challenge issued for privilege escalation`,
      'privilege-escalation',
      { userId, expiresAt: new Date(expiresAt).toISOString() },
    );

    return { userId, method: 'totp', expiresAt, attempts: 0 };
  }

  async verifyMFACode(userId: string, code: string): Promise<boolean> {
    const challenge = await this.store.getMfaChallenge(userId);

    if (!challenge) {
      logger.warn(`MFA verification attempted without active challenge`, 'privilege-escalation', { userId });
      return false;
    }

    if (Date.now() > challenge.expiresAt) {
      await this.store.deleteMfaChallenge(userId);
      logger.warn(`MFA code expired`, 'privilege-escalation', { userId });
      return false;
    }

    // Atomic increment, so concurrent guesses cannot bypass the attempt limit.
    const attempts = await this.store.incrementMfaAttempts(userId);
    if (attempts === null) {
      return false;
    }

    if (attempts > this.MFA_MAX_ATTEMPTS) {
      await this.store.deleteMfaChallenge(userId);
      logger.error(`MFA maximum attempts exceeded`, 'privilege-escalation', { userId, attempts });
      return false;
    }

    const candidateHash = hashCode(challenge.codeSalt, code);
    const isValid = digestsMatch(candidateHash, challenge.codeHash);

    if (isValid) {
      // Single-use: only one caller can consume the challenge, even on a race.
      const consumed = await this.store.consumeMfaChallenge(userId, candidateHash, Date.now());
      if (!consumed) {
        logger.warn(`MFA challenge already used`, 'privilege-escalation', { userId });
        return false;
      }
      logger.info(`MFA verification successful`, 'privilege-escalation', { userId });
      return true;
    }

    logger.warn(`MFA verification failed`, 'privilege-escalation', { userId, attempt: attempts });
    return false;
  }

  requireApprovalForAdminRole(userId: string): boolean {
    return true; // Admin role assignment always requires approval
  }

  async submitApprovalRequest(
    userId: string,
    newRole: string,
    approvers: string[],
    reason?: string,
  ): Promise<string> {
    const requestId = `priv-${Date.now()}-${randomBytes(16).toString('hex')}`;

    await this.store.insertApproval({
      requestId,
      userId,
      newRole,
      reason,
      mfaVerified: false,
      approvalRequired: true,
      approvers,
      approvedBy: [],
      createdAt: new Date().toISOString(),
    });

    logger.info(
      `Approval request submitted for privilege change`,
      'privilege-escalation',
      {
        requestId,
        userId,
        newRole,
        approvers,
      },
    );

    return requestId;
  }

  async approvePrivilegeChange(requestId: string, approverId: string): Promise<boolean> {
    const recorded = await this.store.recordApproval(requestId, approverId);

    if (!recorded) {
      logger.warn(`Approval request not found`, 'privilege-escalation', { requestId });
      return false;
    }

    const request = await this.store.getApproval(requestId);
    logger.info(
      `Privilege change approved`,
      'privilege-escalation',
      {
        requestId,
        userId: request?.userId,
        newRole: request?.newRole,
        approverId,
      },
    );

    return true;
  }

  async rejectPrivilegeChange(requestId: string, approverId: string, reason?: string): Promise<boolean> {
    const request = await this.store.getApproval(requestId);

    if (!request) {
      logger.warn(`Approval request not found for rejection`, 'privilege-escalation', { requestId });
      return false;
    }

    await this.store.deleteApproval(requestId);

    logger.warn(
      `Privilege change rejected`,
      'privilege-escalation',
      {
        requestId,
        userId: request.userId,
        newRole: request.newRole,
        approverId,
        reason,
      },
    );

    return true;
  }

  getAuditLog(userId?: string, limit: number = 100): PrivilegeChangeAuditLog[] {
    let logs = this.auditLog;

    if (userId) {
      logs = logs.filter(log => log.userId === userId);
    }

    return logs.slice(-limit);
  }

  async getPendingApprovals(): Promise<Array<{ requestId: string; request: PrivilegeChangeRequest }>> {
    const approvals = await this.store.listApprovals();
    return approvals.map((a) => ({
      requestId: a.requestId,
      request: {
        userId: a.userId,
        newRole: a.newRole,
        reason: a.reason,
        mfaVerified: a.mfaVerified,
        approvalRequired: a.approvalRequired,
        approvers: a.approvers,
        approvedBy: a.approvedBy,
      },
    }));
  }
}

const privilegeEscalationManager = new PrivilegeEscalationManager();

export { privilegeEscalationManager, PrivilegeEscalationManager, PrivilegeChangeAuditLog, MFAChallenge };
