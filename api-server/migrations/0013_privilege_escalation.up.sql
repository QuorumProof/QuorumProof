-- Durable storage for the privilege-escalation workflow (Issue #2129).
-- Replaces the in-memory `mfaChallenges` and `pendingApprovals` Maps in
-- src/services/privilegeEscalationPrevention.ts so an MFA challenge issued before
-- a restart can still be completed, and granted approvals are not lost.

-- One active challenge per user, matching the previous Map keyed by userId.
-- The code is stored as a salted SHA-256 digest, never in plaintext.
CREATE TABLE IF NOT EXISTS privilege_mfa_challenges (
  user_id     TEXT PRIMARY KEY,
  method      TEXT NOT NULL DEFAULT 'totp',
  code_salt   TEXT NOT NULL,
  code_hash   TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_privilege_mfa_challenges_expires_at
  ON privilege_mfa_challenges (expires_at);

CREATE TABLE IF NOT EXISTS privilege_pending_approvals (
  request_id        TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  new_role          TEXT NOT NULL,
  reason            TEXT,
  mfa_verified      BOOLEAN NOT NULL DEFAULT false,
  approval_required BOOLEAN NOT NULL DEFAULT true,
  approvers         TEXT[] NOT NULL DEFAULT '{}',
  approved_by       TEXT[] NOT NULL DEFAULT '{}',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_privilege_pending_approvals_user_id
  ON privilege_pending_approvals (user_id);

CREATE INDEX IF NOT EXISTS idx_privilege_pending_approvals_created_at
  ON privilege_pending_approvals (created_at);
