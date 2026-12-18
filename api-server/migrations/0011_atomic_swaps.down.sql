-- Reverses 0011_atomic_swaps.up.sql. Dropping the table discards every swap record.
DROP INDEX IF EXISTS idx_atomic_swaps_state_expiry;
DROP INDEX IF EXISTS idx_atomic_swaps_responder;
DROP INDEX IF EXISTS idx_atomic_swaps_initiator;
DROP TABLE IF EXISTS atomic_swaps;
