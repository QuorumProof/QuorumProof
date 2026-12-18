/**
 * Restart durability for time-lock puzzles — Issue #2128.
 *
 * The in-memory store case always runs. The Postgres case runs only when
 * DATABASE_URL is set (local docker Postgres or a CI database).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { TimeLockPuzzleService } from '../src/services/timeLockPuzzle.js';
import { InMemoryTimeLockPuzzleStore } from '../src/stores/timeLockPuzzleStore.js';
import { initPool, closePool } from '../src/db.js';
import { DEFAULT_MIGRATIONS_DIR } from '../src/migrations/runner.js';

const TIME_LOCK_MIGRATION = path.join(DEFAULT_MIGRATIONS_DIR, '0012_time_lock_puzzles.up.sql');

describe('TimeLockPuzzleService persistence (in-memory store)', () => {
  it('lets a solution submitted before a restart be checked after it', async () => {
    const store = new InMemoryTimeLockPuzzleStore();
    const before = new TimeLockPuzzleService({ store });
    const puzzle = await before.generatePuzzle('low');
    const solved = await before.solvePuzzle(puzzle.puzzle_id);

    const restarted = new TimeLockPuzzleService({ store });
    expect(await restarted.verifySolution(puzzle.puzzle_id, solved.solution)).toBe(true);
    expect((await restarted.getSolution(puzzle.puzzle_id))?.solution).toBe(solved.solution);
  });

  it('rejects re-submission after a restart', async () => {
    const store = new InMemoryTimeLockPuzzleStore();
    const puzzle = await new TimeLockPuzzleService({ store }).generatePuzzle('low');
    await new TimeLockPuzzleService({ store }).solvePuzzle(puzzle.puzzle_id);

    const restarted = new TimeLockPuzzleService({ store });
    await expect(restarted.solvePuzzle(puzzle.puzzle_id)).rejects.toThrow('already solved');
  });
});

describe.skipIf(!process.env.DATABASE_URL)('TimeLockPuzzleService persistence (Postgres)', () => {
  beforeAll(async () => {
    const pool = await initPool(process.env.DATABASE_URL as string);
    await pool.query(readFileSync(TIME_LOCK_MIGRATION, 'utf8'));
  });

  afterAll(async () => {
    await closePool();
  });

  it('keeps an issued puzzle and its solution across a pool and service restart', async () => {
    const service = new TimeLockPuzzleService();
    const puzzle = await service.generatePuzzle('low');
    const solved = await service.solvePuzzle(puzzle.puzzle_id);

    await closePool();
    await initPool(process.env.DATABASE_URL as string);
    const restarted = new TimeLockPuzzleService();

    const reloaded = await restarted.getPuzzle(puzzle.puzzle_id);
    expect(reloaded?.challenge).toBe(puzzle.challenge);
    expect(reloaded?.solved).toBe(true);
    expect(await restarted.verifySolution(puzzle.puzzle_id, solved.solution)).toBe(true);

    const stored = await restarted.getSolution(puzzle.puzzle_id);
    expect(stored?.solution).toBe(solved.solution);
    expect(stored?.verification_time_ms).toBe(solved.verification_time_ms);
  });

  it('accepts only one of two concurrent submissions for the same puzzle', async () => {
    const service = new TimeLockPuzzleService();
    const puzzle = await service.generatePuzzle('low');

    const results = await Promise.allSettled([
      service.solvePuzzle(puzzle.puzzle_id),
      new TimeLockPuzzleService().solvePuzzle(puzzle.puzzle_id),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toContain('already solved');
  });

  it('rejects re-submission after a restart', async () => {
    const service = new TimeLockPuzzleService();
    const puzzle = await service.generatePuzzle('low');
    await service.solvePuzzle(puzzle.puzzle_id);

    await closePool();
    await initPool(process.env.DATABASE_URL as string);

    await expect(new TimeLockPuzzleService().solvePuzzle(puzzle.puzzle_id)).rejects.toThrow('already solved');
  });
});
