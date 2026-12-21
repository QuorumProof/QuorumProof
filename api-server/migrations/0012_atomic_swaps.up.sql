-- Persistent store for atomic credential swaps (Issue #2125).
-- Replaces the process-local Map in src/services/atomicSwap.ts so that swaps
-- in progress survive API restarts and are shared across replicas. Rows are
-- keyed by swap_id and updated inside a transaction that locks the row.

CREATE TABLE IF NOT EXISTS atomic_swaps (
  swap_id                  TEXT PRIMARY KEY,
  initiator_address        TEXT NOT NULL,
  initiator_credential_id  BIGINT NOT NULL,
  initiator_locked         BOOLEAN NOT NULL DEFAULT FALSE,
  responder_address        TEXT NOT NULL,
  responder_credential_id  BIGINT NOT NULL,
  responder_locked         BOOLEAN NOT NULL DEFAULT FALSE,
  state                    TEXT NOT NULL CHECK (
    state IN ('pending', 'locked_initiator', 'locked_both', 'completed', 'cancelled', 'expired')
  ),
  created_at               TIMESTAMPTZ NOT NULL,
  expires_at               TIMESTAMPTZ NOT NULL,
  completed_at             TIMESTAMPTZ,
  CONSTRAINT atomic_swaps_distinct_parties CHECK (initiator_address <> responder_address)
);

CREATE INDEX IF NOT EXISTS idx_atomic_swaps_initiator ON atomic_swaps (initiator_address);
CREATE INDEX IF NOT EXISTS idx_atomic_swaps_responder ON atomic_swaps (responder_address);
CREATE INDEX IF NOT EXISTS idx_atomic_swaps_state_expiry ON atomic_swaps (state, expires_at);
