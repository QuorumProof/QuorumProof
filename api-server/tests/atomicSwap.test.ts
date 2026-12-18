import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  AtomicSwapService,
  AtomicSwapNotFoundError,
  InMemoryAtomicSwapStore,
} from '../src/services/atomicSwap.js';

describe('AtomicSwapService', () => {
  let store: InMemoryAtomicSwapStore;
  let swapService: AtomicSwapService;

  beforeEach(() => {
    store = new InMemoryAtomicSwapStore();
    swapService = new AtomicSwapService(store);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should initiate a new atomic swap', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);

    expect(swap.swap_id).toBeDefined();
    expect(swap.initiator.address).toBe('GA123');
    expect(swap.responder.address).toBe('GA456');
    expect(swap.state).toBe('pending');
    expect(swap.created_at).toBeDefined();
    expect(swap.expires_at).toBeDefined();
  });

  it('should reject swap with same initiator and responder', async () => {
    await expect(swapService.initiateSwap('GA123', 'GA123', 1, 2))
      .rejects.toThrow('Initiator and responder must be different parties');
  });

  it('should lock credentials for both participants', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);

    let lockedSwap = await swapService.lockCredential(swap.swap_id, 'GA123');
    expect(lockedSwap.state).toBe('locked_initiator');
    expect(lockedSwap.initiator.locked).toBe(true);

    lockedSwap = await swapService.lockCredential(swap.swap_id, 'GA456');
    expect(lockedSwap.state).toBe('locked_both');
    expect(lockedSwap.responder.locked).toBe(true);
  });

  it('should complete a locked swap with valid signatures', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    await swapService.lockCredential(swap.swap_id, 'GA123');
    await swapService.lockCredential(swap.swap_id, 'GA456');

    const completedSwap = await swapService.completeSwap(swap.swap_id, 'sig_initiator', 'sig_responder');

    expect(completedSwap.state).toBe('completed');
    expect(completedSwap.completed_at).toBeDefined();
  });

  it('should reject completion without locked_both state', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);

    await expect(swapService.completeSwap(swap.swap_id, 'sig1', 'sig2'))
      .rejects.toThrow('Cannot complete swap that is not in locked_both state');
  });

  it('should leave the stored swap unchanged when a transition is rejected', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    await swapService.lockCredential(swap.swap_id, 'GA123');

    await expect(swapService.cancelSwap(swap.swap_id, 'GA999')).rejects.toThrow();

    const stored = await swapService.getSwap(swap.swap_id);
    expect(stored.state).toBe('locked_initiator');
    expect(stored.initiator.locked).toBe(true);
  });

  it('should cancel a locked swap', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    await swapService.lockCredential(swap.swap_id, 'GA123');

    const cancelledSwap = await swapService.cancelSwap(swap.swap_id, 'GA123');
    expect(cancelledSwap.state).toBe('cancelled');
  });

  it('should reject cancellation by non-participant', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    await swapService.lockCredential(swap.swap_id, 'GA123');

    await expect(swapService.cancelSwap(swap.swap_id, 'GA999'))
      .rejects.toThrow('Address is not a participant in this swap');
  });

  it('should list swaps for a participant', async () => {
    const swap1 = await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    const swap2 = await swapService.initiateSwap('GA123', 'GA789', 3, 4);
    await swapService.initiateSwap('GA999', 'GA888', 5, 6);

    const swaps = await swapService.listSwapsForParticipant('GA123');
    expect(swaps).toHaveLength(2);
    expect(swaps.some(s => s.swap_id === swap1.swap_id)).toBe(true);
    expect(swaps.some(s => s.swap_id === swap2.swap_id)).toBe(true);
  });

  it('should return swap statistics', async () => {
    await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    const swap2 = await swapService.initiateSwap('GA789', 'GA999', 3, 4);
    await swapService.lockCredential(swap2.swap_id, 'GA789');

    const stats = await swapService.getSwapStats();
    expect(stats.total).toBe(2);
    expect(stats.by_state.pending).toBe(1);
    expect(stats.by_state.locked_initiator).toBe(1);
    expect(stats.by_state.completed).toBe(0);
  });

  it('marks a swap expired once its 24h window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);

    vi.setSystemTime(new Date('2026-01-02T00:00:01Z'));
    const retrieved = await swapService.getSwap(swap.swap_id);
    expect(retrieved.state).toBe('expired');
  });

  it('persists the expired state when a locking attempt hits an expired swap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);

    vi.setSystemTime(new Date('2026-01-02T00:00:01Z'));
    const locked = await swapService.lockCredential(swap.swap_id, 'GA123');
    expect(locked.state).toBe('expired');

    const stored = await store.get(swap.swap_id);
    expect(stored?.state).toBe('expired');
    expect(stored?.initiator.locked).toBe(false);
  });

  it('counts swaps whose expiry has passed during cleanup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    const done = await swapService.initiateSwap('GA789', 'GA999', 3, 4);
    await swapService.lockCredential(done.swap_id, 'GA789');
    await swapService.lockCredential(done.swap_id, 'GA999');
    await swapService.completeSwap(done.swap_id, 'sig-a', 'sig-b');

    vi.setSystemTime(new Date('2026-01-02T00:00:01Z'));
    expect(await swapService.cleanupExpiredSwaps()).toBe(1);
    expect((await swapService.getSwap(done.swap_id)).state).toBe('completed');
  });

  it('should get swap by ID', async () => {
    const swap = await swapService.initiateSwap('GA123', 'GA456', 1, 2);
    const retrieved = await swapService.getSwap(swap.swap_id);

    expect(retrieved.swap_id).toBe(swap.swap_id);
    expect(retrieved.initiator.address).toBe('GA123');
  });

  it('should reject getting non-existent swap', async () => {
    await expect(swapService.getSwap('non_existent'))
      .rejects.toThrow('Swap non_existent not found');
    await expect(swapService.getSwap('non_existent'))
      .rejects.toBeInstanceOf(AtomicSwapNotFoundError);
  });

  it('resumes a swap after the service restarts between accept and complete (#2125)', async () => {
    // Accept and lock the initiator on the original replica.
    const before = new AtomicSwapService(store);
    const swap = await before.initiateSwap('GA123', 'GA456', 1, 2);
    await before.lockCredential(swap.swap_id, 'GA123');

    // Simulate a restart: a fresh service instance over the same durable store.
    const after = new AtomicSwapService(store);
    const resumed = await after.getSwap(swap.swap_id);
    expect(resumed.state).toBe('locked_initiator');
    expect(resumed.initiator.locked).toBe(true);

    await after.lockCredential(swap.swap_id, 'GA456');
    const completed = await after.completeSwap(swap.swap_id, 'sig-initiator', 'sig-responder');
    expect(completed.state).toBe('completed');
    expect((await before.getSwap(swap.swap_id)).state).toBe('completed');
  });
});
