/**
 * Durable storage for the privilege-escalation workflow — Issue #2129.
 *
 * Holds MFA challenges and pending approvals (with their approvers). Two
 * implementations:
 *   - PgPrivilegeEscalationStore: Postgres (tables from migration 0013).
 *   - InMemoryPrivilegeEscalationStore: process-local fallback for tests and runs
 *     without DATABASE_URL. Values are copied on read and write.
 *
 * Single-use and attempt counting are atomic statements in Postgres, so two
 * concurrent requests cannot both spend the same challenge.
 */

import type { Pool as PgPool } from 'pg';

export interface MfaChallengeRecord {
  userId: string;
  method: string;
  codeSalt: string;
  codeHash: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  attempts: number;
}

export interface PendingApprovalRecord {
  requestId: string;
  userId: string;
  newRole: string;
  reason?: string;
  mfaVerified: boolean;
  approvalRequired: boolean;
  approvers: string[];
  approvedBy: string[];
  createdAt: string;
}

export interface PrivilegeEscalationStore {
  /** Inserts or replaces the challenge for `record.userId`. */
  saveMfaChallenge(record: MfaChallengeRecord): Promise<void>;
  getMfaChallenge(userId: string): Promise<MfaChallengeRecord | null>;
  /** Increments and returns the attempt count, or null when no challenge exists. */
  incrementMfaAttempts(userId: string): Promise<number | null>;
  deleteMfaChallenge(userId: string): Promise<void>;
  /**
   * Atomically removes the challenge if `codeHash` matches and it has not expired
   * at `nowMs`. Returns false when it was already consumed, so a code is single-use.
   */
  consumeMfaChallenge(userId: string, codeHash: string, nowMs: number): Promise<boolean>;

  insertApproval(record: PendingApprovalRecord): Promise<void>;
  getApproval(requestId: string): Promise<PendingApprovalRecord | null>;
  /** Records `approverId` as having approved. Returns false if the request does not exist. */
  recordApproval(requestId: string, approverId: string): Promise<boolean>;
  deleteApproval(requestId: string): Promise<boolean>;
  listApprovals(): Promise<PendingApprovalRecord[]>;
}

// ---------------------------------------------------------------------------
// Postgres implementation
// ---------------------------------------------------------------------------

interface MfaRow {
  user_id: string;
  method: string;
  code_salt: string;
  code_hash: string;
  expires_at: Date | string;
  attempts: number;
}

interface ApprovalRow {
  request_id: string;
  user_id: string;
  new_role: string;
  reason: string | null;
  mfa_verified: boolean;
  approval_required: boolean;
  approvers: string[];
  approved_by: string[];
  created_at: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToMfa(row: MfaRow): MfaChallengeRecord {
  return {
    userId: row.user_id,
    method: row.method,
    codeSalt: row.code_salt,
    codeHash: row.code_hash,
    expiresAt: new Date(row.expires_at).getTime(),
    attempts: Number(row.attempts),
  };
}

function rowToApproval(row: ApprovalRow): PendingApprovalRecord {
  return {
    requestId: row.request_id,
    userId: row.user_id,
    newRole: row.new_role,
    reason: row.reason ?? undefined,
    mfaVerified: row.mfa_verified,
    approvalRequired: row.approval_required,
    approvers: row.approvers,
    approvedBy: row.approved_by,
    createdAt: toIso(row.created_at),
  };
}

export class PgPrivilegeEscalationStore implements PrivilegeEscalationStore {
  constructor(private readonly pool: PgPool) {}

  async saveMfaChallenge(record: MfaChallengeRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO privilege_mfa_challenges
         (user_id, method, code_salt, code_hash, expires_at, attempts)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) DO UPDATE SET
         method = EXCLUDED.method,
         code_salt = EXCLUDED.code_salt,
         code_hash = EXCLUDED.code_hash,
         expires_at = EXCLUDED.expires_at,
         attempts = EXCLUDED.attempts,
         created_at = now()`,
      [
        record.userId,
        record.method,
        record.codeSalt,
        record.codeHash,
        new Date(record.expiresAt).toISOString(),
        record.attempts,
      ],
    );
  }

  async getMfaChallenge(userId: string): Promise<MfaChallengeRecord | null> {
    const { rows } = await this.pool.query<MfaRow>(
      'SELECT * FROM privilege_mfa_challenges WHERE user_id = $1',
      [userId],
    );
    return rows[0] ? rowToMfa(rows[0]) : null;
  }

  async incrementMfaAttempts(userId: string): Promise<number | null> {
    const { rows } = await this.pool.query<{ attempts: number }>(
      `UPDATE privilege_mfa_challenges SET attempts = attempts + 1
        WHERE user_id = $1 RETURNING attempts`,
      [userId],
    );
    return rows[0] ? Number(rows[0].attempts) : null;
  }

  async deleteMfaChallenge(userId: string): Promise<void> {
    await this.pool.query('DELETE FROM privilege_mfa_challenges WHERE user_id = $1', [userId]);
  }

  async consumeMfaChallenge(userId: string, codeHash: string, nowMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM privilege_mfa_challenges
        WHERE user_id = $1 AND code_hash = $2 AND expires_at > $3`,
      [userId, codeHash, new Date(nowMs).toISOString()],
    );
    return (rowCount ?? 0) === 1;
  }

  async insertApproval(record: PendingApprovalRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO privilege_pending_approvals
         (request_id, user_id, new_role, reason, mfa_verified, approval_required,
          approvers, approved_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        record.requestId,
        record.userId,
        record.newRole,
        record.reason ?? null,
        record.mfaVerified,
        record.approvalRequired,
        record.approvers,
        record.approvedBy,
        record.createdAt,
      ],
    );
  }

  async getApproval(requestId: string): Promise<PendingApprovalRecord | null> {
    const { rows } = await this.pool.query<ApprovalRow>(
      'SELECT * FROM privilege_pending_approvals WHERE request_id = $1',
      [requestId],
    );
    return rows[0] ? rowToApproval(rows[0]) : null;
  }

  async recordApproval(requestId: string, approverId: string): Promise<boolean> {
    // Appends the approver once; a repeat approval leaves the row unchanged.
    const updated = await this.pool.query(
      `UPDATE privilege_pending_approvals
          SET approved_by = array_append(approved_by, $2)
        WHERE request_id = $1 AND NOT ($2 = ANY(approved_by))`,
      [requestId, approverId],
    );
    if ((updated.rowCount ?? 0) > 0) return true;

    const exists = await this.pool.query(
      'SELECT 1 FROM privilege_pending_approvals WHERE request_id = $1',
      [requestId],
    );
    return (exists.rowCount ?? 0) > 0;
  }

  async deleteApproval(requestId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM privilege_pending_approvals WHERE request_id = $1',
      [requestId],
    );
    return (rowCount ?? 0) > 0;
  }

  async listApprovals(): Promise<PendingApprovalRecord[]> {
    const { rows } = await this.pool.query<ApprovalRow>(
      'SELECT * FROM privilege_pending_approvals ORDER BY created_at, request_id',
    );
    return rows.map(rowToApproval);
  }
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

const clone = <T>(value: T): T => structuredClone(value);

export class InMemoryPrivilegeEscalationStore implements PrivilegeEscalationStore {
  private mfa = new Map<string, MfaChallengeRecord>();
  private approvals = new Map<string, PendingApprovalRecord>();

  async saveMfaChallenge(record: MfaChallengeRecord): Promise<void> {
    this.mfa.set(record.userId, clone(record));
  }

  async getMfaChallenge(userId: string): Promise<MfaChallengeRecord | null> {
    const found = this.mfa.get(userId);
    return found ? clone(found) : null;
  }

  async incrementMfaAttempts(userId: string): Promise<number | null> {
    const found = this.mfa.get(userId);
    if (!found) return null;
    found.attempts++;
    return found.attempts;
  }

  async deleteMfaChallenge(userId: string): Promise<void> {
    this.mfa.delete(userId);
  }

  async consumeMfaChallenge(userId: string, codeHash: string, nowMs: number): Promise<boolean> {
    const found = this.mfa.get(userId);
    if (!found || found.codeHash !== codeHash || found.expiresAt <= nowMs) return false;
    this.mfa.delete(userId);
    return true;
  }

  async insertApproval(record: PendingApprovalRecord): Promise<void> {
    this.approvals.set(record.requestId, clone(record));
  }

  async getApproval(requestId: string): Promise<PendingApprovalRecord | null> {
    const found = this.approvals.get(requestId);
    return found ? clone(found) : null;
  }

  async recordApproval(requestId: string, approverId: string): Promise<boolean> {
    const found = this.approvals.get(requestId);
    if (!found) return false;
    if (!found.approvedBy.includes(approverId)) {
      found.approvedBy.push(approverId);
    }
    return true;
  }

  async deleteApproval(requestId: string): Promise<boolean> {
    return this.approvals.delete(requestId);
  }

  async listApprovals(): Promise<PendingApprovalRecord[]> {
    return [...this.approvals.values()]
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.requestId.localeCompare(b.requestId)))
      .map(clone);
  }
}
