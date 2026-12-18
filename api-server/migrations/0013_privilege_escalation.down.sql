-- Undo migration 0013_privilege_escalation.
DROP TABLE IF EXISTS privilege_pending_approvals;
DROP TABLE IF EXISTS privilege_mfa_challenges;
