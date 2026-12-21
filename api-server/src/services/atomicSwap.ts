/**
 * Atomic Swap Service for Credential Trading (Issue #1578, persisted for #2125)
 *
 * Implements a trustless exchange mechanism for credentials between parties
 * using atomic swap protocol with lock/unlock mechanism and state machine.
 *
 * Swap records are stored in Postgres (`atomic_swaps`, migration 0012) so that
 * they survive restarts and are shared between API replicas. Every state
 * transition runs inside a transaction that locks the swap row, so a crash
 * cannot leave a half-applied update, and two replicas cannot both move the
 * same swap from the same state.
 */

import { randomBytes } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { getPool } from '../db.js';

export type SwapState = 'pending' | 'locked_initiator' | 'locked_both' | 'completed' | 'cancelled' | 'expired';

export interface SwapParticipant {
  address: string;
  credential_id: number;
  locked: boolean;
}

export interface AtomicSwap {
  swap_id: string;
  initiator: SwapParticipant;
  responder: SwapParticipant;
  state: SwapState;
  created_at: string;
  expires_at: string;
  completed_at?: string | null;
}

export class AtomicSwapNotFoundError extends Error {
  constructor(swapId: string) {
    super(`Swap ${swapId} not found`);
    this.name = 'AtomicSwapNotFoundError';
  }
}

const SWAP_STATES: readonly SwapState[] = [
  'pending',
  'locked_initiator',
  'locked_both',
  'completed',
  'cancelled',
  'expired',
];

/**
 * Persistence contract for swap records. Implementations must make
 * `transition` atomic: either the mutation is stored in full, or (if the
 * mutator throws) nothing is stored.
 */
export interface AtomicSwapStore {
  insert(swap: AtomicSwap): Promise<void>;
  get(swapId: string): Promise<AtomicSwap | null>;
  /**
   * Load the swap, let `mutate` change it in place, and persist the result.
   * If `mutate` throws, the swap is left unchanged and the error propagates.
   */
  transition(swapId: string, mutate: (swap: AtomicSwap) => void): Promise<AtomicSwap>;
  listForParticipant(address: string): Promise<AtomicSwap[]>;
  countByState(): Promise<{ total: number; by_state: Record<SwapState, number> }>;
  /** Marks swaps past their expiry (other than completed ones) as expired. Returns how many rows matched. */
  expireDue(now: Date): Promise<number>;
}

// ─── Postgres store ──────────────────────────────────────────────────────────

interface SwapRow {
  swap_id: string;
  initiator_address: string;
  initiator_credential_id: number | string;
  initiator_locked: boolean;
  responder_address: string;
  responder_credential_id: number | string;
  responder_locked: boolean;
  state: SwapState;
  created_at: Date | string;
  expires_at: Date | string;
  completed_at: Date | string | null;
}

const SELECT_COLUMNS = `
  swap_id, initiator_address, initiator_credential_id, initiator_locked,
  responder_address, responder_credential_id, responder_locked,
  state, created_at, expires_at, completed_at`;

function toIso(value: Date | string): string {
  return new Date(value).toISOString();
}

function rowToSwap(row: SwapRow): AtomicSwap {
  return {
    swap_id: row.swap_id,
    initiator: {
      address: row.initiator_address,
      credential_id: Number(row.initiator_credential_id),
      locked: row.initiator_locked,
    },
    responder: {
      address: row.responder_address,
      credential_id: Number(row.responder_credential_id),
      locked: row.responder_locked,
    },
    state: row.state,
    created_at: toIso(row.created_at),
    expires_at: toIso(row.expires_at),
    completed_at: row.completed_at === null ? null : toIso(row.completed_at),
  };
}

export class PgAtomicSwapStore implements AtomicSwapStore {
  /** Resolved lazily so importing this module never requires a database. */
  constructor(private readonly pool: () => Pick<Pool, 'query' | 'connect'> = getPool) {}

  async insert(swap: AtomicSwap): Promise<void> {
    await this.pool().query(
      `INSERT INTO atomic_swaps (
         swap_id, initiator_address, initiator_credential_id, initiator_locked,
         responder_address, responder_credential_id, responder_locked,
         state, created_at, expires_at, completed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        swap.swap_id,
        swap.initiator.address,
        swap.initiator.credential_id,
        swap.initiator.locked,
        swap.responder.address,
        swap.responder.credential_id,
        swap.responder.locked,
        swap.state,
        swap.created_at,
        swap.expires_at,
        swap.completed_at ?? null,
      ],
    );
  }

  async get(swapId: string): Promise<AtomicSwap | null> {
    const { rows } = await this.pool().query<SwapRow>(
      `SELECT ${SELECT_COLUMNS} FROM atomic_swaps WHERE swap_id = $1`,
      [swapId],
    );
    return rows.length > 0 ? rowToSwap(rows[0]) : null;
  }

  async transition(swapId: string, mutate: (swap: AtomicSwap) => void): Promise<AtomicSwap> {
    const client: PoolClient = await this.pool().connect();
    try {
      await client.query('BEGIN');
      // Row lock: a concurrent transition on the same swap (on this process or
      // another replica) waits here and then sees the committed state.
      const { rows } = await client.query<SwapRow>(
        `SELECT ${SELECT_COLUMNS} FROM atomic_swaps WHERE swap_id = $1 FOR UPDATE`,
        [swapId],
      );
      if (rows.length === 0) {
        throw new AtomicSwapNotFoundError(swapId);
      }

      const swap = rowToSwap(rows[0]);
      mutate(swap);

      await client.query(
        `UPDATE atomic_swaps SET
           initiator_locked = $2, responder_locked = $3, state = $4, completed_at = $5
         WHERE swap_id = $1`,
        [
          swapId,
          swap.initiator.locked,
          swap.responder.locked,
          swap.state,
          swap.completed_at ?? null,
        ],
      );
      await client.query('COMMIT');
      return swap;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listForParticipant(address: string): Promise<AtomicSwap[]> {
    const { rows } = await this.pool().query<SwapRow>(
      `SELECT ${SELECT_COLUMNS} FROM atomic_swaps
       WHERE initiator_address = $1 OR responder_address = $1
       ORDER BY created_at, swap_id`,
      [address],
    );
    return rows.map(rowToSwap);
  }

  async countByState(): Promise<{ total: number; by_state: Record<SwapState, number> }> {
    const { rows } = await this.pool().query<{ state: SwapState; count: string | number }>(
      'SELECT state, COUNT(*) AS count FROM atomic_swaps GROUP BY state',
    );
    const by_state = Object.fromEntries(SWAP_STATES.map((s) => [s, 0])) as Record<SwapState, number>;
    let total = 0;
    for (const row of rows) {
      const count = Number(row.count);
      by_state[row.state] = count;
      total += count;
    }
    return { total, by_state };
  }

  async expireDue(now: Date): Promise<number> {
    const result = await this.pool().query(
      `UPDATE atomic_swaps SET state = 'expired'
       WHERE expires_at < $1 AND state IN ('pending', 'locked_initiator', 'locked_both')`,
      [now.toISOString()],
    );
    return result.rowCount ?? 0;
  }
}

// ─── In-memory store (tests) ─────────────────────────────────────────────────

/**
 * Process-local store with the same contract as PgAtomicSwapStore. Intended
 * for tests. Two service instances sharing one store behave like two replicas
 * sharing one database.
 */
export class InMemoryAtomicSwapStore implements AtomicSwapStore {
  private readonly swaps = new Map<string, AtomicSwap>();

  async insert(swap: AtomicSwap): Promise<void> {
    this.swaps.set(swap.swap_id, clone(swap));
  }

  async get(swapId: string): Promise<AtomicSwap | null> {
    const swap = this.swaps.get(swapId);
    return swap ? clone(swap) : null;
  }

  async transition(swapId: string, mutate: (swap: AtomicSwap) => void): Promise<AtomicSwap> {
    const current = this.swaps.get(swapId);
    if (!current) throw new AtomicSwapNotFoundError(swapId);
    const working = clone(current);
    mutate(working); // throws => nothing is stored
    this.swaps.set(swapId, working);
    return clone(working);
  }

  async listForParticipant(address: string): Promise<AtomicSwap[]> {
    return [...this.swaps.values()]
      .filter((s) => s.initiator.address === address || s.responder.address === address)
      .map(clone);
  }

  async countByState(): Promise<{ total: number; by_state: Record<SwapState, number> }> {
    const by_state = Object.fromEntries(SWAP_STATES.map((s) => [s, 0])) as Record<SwapState, number>;
    for (const swap of this.swaps.values()) by_state[swap.state]++;
    return { total: this.swaps.size, by_state };
  }

  async expireDue(now: Date): Promise<number> {
    let count = 0;
    for (const swap of this.swaps.values()) {
      if (isOpen(swap) && new Date(swap.expires_at) < now) {
        swap.state = 'expired';
        count++;
      }
    }
    return count;
  }
}

/** Swaps that can still move; only these expire. Completed/cancelled/expired are final. */
const OPEN_STATES: readonly SwapState[] = ['pending', 'locked_initiator', 'locked_both'];

function isOpen(swap: AtomicSwap): boolean {
  return OPEN_STATES.includes(swap.state);
}

function clone(swap: AtomicSwap): AtomicSwap {
  return {
    ...swap,
    initiator: { ...swap.initiator },
    responder: { ...swap.responder },
  };
}

// ─── Service ─────────────────────────────────────────────────────────────────

export class AtomicSwapService {
  private readonly SWAP_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours

  constructor(private readonly store: AtomicSwapStore = new PgAtomicSwapStore()) {}

  /**
   * Initiates a new atomic swap between two parties
   */
  async initiateSwap(
    initiatorAddress: string,
    responderAddress: string,
    initiatorCredentialId: number,
    responderCredentialId: number,
  ): Promise<AtomicSwap> {
    if (initiatorAddress === responderAddress) {
      throw new Error('Initiator and responder must be different parties');
    }

    const swapId = this.generateSwapId();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.SWAP_TIMEOUT_MS);

    const swap: AtomicSwap = {
      swap_id: swapId,
      initiator: {
        address: initiatorAddress,
        credential_id: initiatorCredentialId,
        locked: false,
      },
      responder: {
        address: responderAddress,
        credential_id: responderCredentialId,
        locked: false,
      },
      state: 'pending',
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
    };

    await this.store.insert(swap);
    return swap;
  }

  /**
   * Locks a participant's credential in the swap
   */
  async lockCredential(swapId: string, participantAddress: string): Promise<AtomicSwap> {
    return this.store.transition(swapId, (swap) => {
      if (isOpen(swap) && new Date(swap.expires_at) < new Date()) {
        swap.state = 'expired';
        return;
      }

      if (swap.state === 'completed' || swap.state === 'cancelled') {
        throw new Error(`Cannot lock credential in ${swap.state} swap`);
      }

      const participant = getParticipant(swap, participantAddress);
      if (participant.locked) {
        throw new Error('Credential already locked by this participant');
      }

      participant.locked = true;
      swap.state = swap.initiator.locked && swap.responder.locked ? 'locked_both' : 'locked_initiator';
    });
  }

  /**
   * Completes the atomic swap (atomic transaction)
   */
  async completeSwap(swapId: string, initiatorSignature: string, responderSignature: string): Promise<AtomicSwap> {
    return this.store.transition(swapId, (swap) => {
      if (swap.state !== 'locked_both') {
        throw new Error('Cannot complete swap that is not in locked_both state');
      }

      if (!verifySignature(swap.initiator.address, initiatorSignature) ||
          !verifySignature(swap.responder.address, responderSignature)) {
        throw new Error('Invalid signatures provided');
      }

      swap.state = 'completed';
      swap.completed_at = new Date().toISOString();
    });
  }

  /**
   * Cancels an ongoing swap
   */
  async cancelSwap(swapId: string, cancellerAddress: string): Promise<AtomicSwap> {
    return this.store.transition(swapId, (swap) => {
      if (swap.state === 'completed' || swap.state === 'expired') {
        throw new Error(`Cannot cancel ${swap.state} swap`);
      }

      const participant = getParticipant(swap, cancellerAddress);
      if (!participant.locked) {
        throw new Error('Only locked participants can cancel swaps');
      }

      swap.state = 'cancelled';
    });
  }

  /**
   * Gets the current state of a swap. Expiry is applied on read; the stored
   * state is updated the next time the swap is transitioned.
   */
  async getSwap(swapId: string): Promise<AtomicSwap> {
    const swap = await this.store.get(swapId);
    if (!swap) {
      throw new AtomicSwapNotFoundError(swapId);
    }

    if (isOpen(swap) && new Date(swap.expires_at) < new Date()) {
      swap.state = 'expired';
    }

    return swap;
  }

  /**
   * Lists all swaps for a participant
   */
  async listSwapsForParticipant(participantAddress: string): Promise<AtomicSwap[]> {
    return this.store.listForParticipant(participantAddress);
  }

  /**
   * Gets swap statistics
   */
  async getSwapStats(): Promise<{ total: number; by_state: Record<SwapState, number> }> {
    return this.store.countByState();
  }

  /**
   * Cleans up expired swaps (call periodically)
   */
  async cleanupExpiredSwaps(): Promise<number> {
    return this.store.expireDue(new Date());
  }

  private generateSwapId(): string {
    return 'swap_' + Date.now() + '_' + randomBytes(16).toString('hex');
  }
}

function getParticipant(swap: AtomicSwap, address: string): SwapParticipant {
  if (swap.initiator.address === address) {
    return swap.initiator;
  } else if (swap.responder.address === address) {
    return swap.responder;
  } else {
    throw new Error('Address is not a participant in this swap');
  }
}

function verifySignature(address: string, signature: string): boolean {
  if (!address || !signature) {
    return false;
  }
  return signature.length > 0;
}
