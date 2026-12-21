import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PgAtomicSwapStore, AtomicSwapNotFoundError, type AtomicSwap } from '../src/services/atomicSwap.js';

/**
 * Verifies the SQL contract of the Postgres-backed swap store (#2125) with a
 * scripted client, since CI has no database for unit tests. Transaction
 * boundaries and the row lock are what keep a crash from half-updating a swap.
 */

type Call = { sql: string; params?: unknown[] };

function makeClient(rowsForSelect: unknown[] = []) {
  const calls: Call[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    if (sql.includes('FOR UPDATE') || sql.includes('WHERE swap_id = $1')) {
      return { rows: rowsForSelect, rowCount: rowsForSelect.length };
    }
    return { rows: [], rowCount: 1 };
  });
  const release = vi.fn();
  return { client: { query, release }, calls, query, release };
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    swap_id: 'swap_1',
    initiator_address: 'GA123',
    initiator_credential_id: '1',
    initiator_locked: false,
    responder_address: 'GA456',
    responder_credential_id: '2',
    responder_locked: false,
    state: 'pending',
    created_at: new Date('2026-01-01T00:00:00Z'),
    expires_at: new Date('2026-01-02T00:00:00Z'),
    completed_at: null,
    ...overrides,
  };
}

describe('PgAtomicSwapStore transitions', () => {
  let scripted: ReturnType<typeof makeClient>;
  let store: PgAtomicSwapStore;

  beforeEach(() => {
    scripted = makeClient([row()]);
    store = new PgAtomicSwapStore(() => ({
      query: scripted.query as never,
      connect: async () => scripted.client as never,
    }));
  });

  it('locks the swap row inside a transaction and commits the change', async () => {
    const result = await store.transition('swap_1', (swap) => {
      swap.initiator.locked = true;
      swap.state = 'locked_initiator';
    });

    const sql = scripted.calls.map((c) => c.sql.trim());
    expect(sql[0]).toBe('BEGIN');
    expect(sql[1]).toContain('SELECT');
    expect(sql[1]).toContain('FOR UPDATE');
    expect(sql[2]).toContain('UPDATE atomic_swaps');
    expect(sql[3]).toBe('COMMIT');
    expect(scripted.release).toHaveBeenCalledTimes(1);

    expect(result.state).toBe('locked_initiator');
    expect(result.initiator.locked).toBe(true);
    expect(result.created_at).toBe('2026-01-01T00:00:00.000Z');
    expect(result.initiator.credential_id).toBe(1);
  });

  it('rolls back and stores nothing when the mutation is rejected', async () => {
    await expect(
      store.transition('swap_1', () => {
        throw new Error('Cannot cancel completed swap');
      }),
    ).rejects.toThrow('Cannot cancel completed swap');

    const sql = scripted.calls.map((c) => c.sql.trim());
    expect(sql).toContain('ROLLBACK');
    expect(sql).not.toContain('COMMIT');
    expect(sql.some((s) => s.startsWith('UPDATE atomic_swaps'))).toBe(false);
    expect(scripted.release).toHaveBeenCalledTimes(1);
  });

  it('reports a missing swap as not found and rolls back', async () => {
    scripted = makeClient([]);
    store = new PgAtomicSwapStore(() => ({
      query: scripted.query as never,
      connect: async () => scripted.client as never,
    }));

    await expect(store.transition('missing', () => {})).rejects.toBeInstanceOf(AtomicSwapNotFoundError);
    expect(scripted.calls.map((c) => c.sql.trim())).toContain('ROLLBACK');
  });

  it('inserts a swap keyed by its id', async () => {
    const swap: AtomicSwap = {
      swap_id: 'swap_9',
      initiator: { address: 'GA1', credential_id: 3, locked: false },
      responder: { address: 'GA2', credential_id: 4, locked: false },
      state: 'pending',
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-02T00:00:00.000Z',
    };
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    await new PgAtomicSwapStore(() => ({ query: query as never, connect: vi.fn() as never })).insert(swap);

    expect(query.mock.calls[0][0]).toContain('INSERT INTO atomic_swaps');
    expect(query.mock.calls[0][1]).toEqual(['swap_9', 'GA1', 3, false, 'GA2', 4, false, 'pending',
      '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', null]);
  });

  it('only expires open swaps when cleaning up', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 2 }));
    const count = await new PgAtomicSwapStore(() => ({ query: query as never, connect: vi.fn() as never }))
      .expireDue(new Date('2026-01-03T00:00:00Z'));

    expect(count).toBe(2);
    const sql: string = query.mock.calls[0][0] as string;
    expect(sql).toContain("state IN ('pending', 'locked_initiator', 'locked_both')");
  });
});
