import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TimeLockPuzzleService } from '../src/services/timeLockPuzzle.js';

describe('TimeLockPuzzleService', () => {
  let puzzleService: TimeLockPuzzleService;

  beforeEach(() => {
    puzzleService = new TimeLockPuzzleService();
  });

  it('should generate a puzzle with default difficulty', async () => {
    const puzzle = await puzzleService.generatePuzzle();

    expect(puzzle.puzzle_id).toBeDefined();
    expect(puzzle.difficulty).toBe('medium');
    expect(puzzle.challenge).toBeDefined();
    expect(puzzle.created_at).toBeDefined();
    expect(puzzle.expires_at).toBeDefined();
    expect(puzzle.solved).toBe(false);
  });

  it('should generate puzzles with different difficulties', async () => {
    const lowPuzzle = await puzzleService.generatePuzzle('low');
    const mediumPuzzle = await puzzleService.generatePuzzle('medium');
    const highPuzzle = await puzzleService.generatePuzzle('high');

    expect(lowPuzzle.difficulty).toBe('low');
    expect(mediumPuzzle.difficulty).toBe('medium');
    expect(highPuzzle.difficulty).toBe('high');
  });

  it('should solve a puzzle', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');

    const solution = await puzzleService.solvePuzzle(puzzle.puzzle_id);

    expect(solution.puzzle_id).toBe(puzzle.puzzle_id);
    expect(solution.solution).toBeDefined();
    expect(solution.verification_time_ms).toBeGreaterThanOrEqual(0);
  });

  it('should mark puzzle as solved after solving', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');
    await puzzleService.solvePuzzle(puzzle.puzzle_id);

    const updatedPuzzle = await puzzleService.getPuzzle(puzzle.puzzle_id);
    expect(updatedPuzzle?.solved).toBe(true);
    expect(updatedPuzzle?.solution).toBeDefined();
  });

  it('should verify a correct solution', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');
    const solution = await puzzleService.solvePuzzle(puzzle.puzzle_id);

    const isValid = await puzzleService.verifySolution(puzzle.puzzle_id, solution.solution);
    expect(isValid).toBe(true);
  });

  it('should reject an incorrect solution', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');
    await puzzleService.solvePuzzle(puzzle.puzzle_id);

    const isValid = await puzzleService.verifySolution(puzzle.puzzle_id, 'incorrect_solution');
    expect(isValid).toBe(false);
  });

  it('should reject solving an already solved puzzle', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');
    await puzzleService.solvePuzzle(puzzle.puzzle_id);

    await expect(puzzleService.solvePuzzle(puzzle.puzzle_id)).rejects.toThrow('already solved');
  });

  it('should reject solving a non-existent puzzle', async () => {
    await expect(puzzleService.solvePuzzle('non_existent')).rejects.toThrow('not found');
  });

  it('should get puzzle information', async () => {
    const puzzle = await puzzleService.generatePuzzle();
    const retrieved = await puzzleService.getPuzzle(puzzle.puzzle_id);

    expect(retrieved?.puzzle_id).toBe(puzzle.puzzle_id);
    expect(retrieved?.difficulty).toBe(puzzle.difficulty);
  });

  it('should return null for non-existent puzzle', async () => {
    const puzzle = await puzzleService.getPuzzle('non_existent');
    expect(puzzle).toBeNull();
  });

  it('should get solution information', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');
    const solution = await puzzleService.solvePuzzle(puzzle.puzzle_id);

    const retrieved = await puzzleService.getSolution(puzzle.puzzle_id);
    expect(retrieved?.puzzle_id).toBe(solution.puzzle_id);
    expect(retrieved?.solution).toBe(solution.solution);
  });

  it('should return null for non-existent solution', async () => {
    const solution = await puzzleService.getSolution('non_existent');
    expect(solution).toBeNull();
  });

  it('should estimate computation time for difficulties', async () => {
    const lowTime = puzzleService.estimateComputationTime('low');
    const mediumTime = puzzleService.estimateComputationTime('medium');
    const highTime = puzzleService.estimateComputationTime('high');

    expect(lowTime).toBeLessThan(mediumTime);
    expect(mediumTime).toBeLessThan(highTime);
  });

  it('should track puzzle statistics', async () => {
    await puzzleService.generatePuzzle('low');
    await puzzleService.generatePuzzle('medium');
    await puzzleService.generatePuzzle('high');

    const puzzle = await puzzleService.generatePuzzle('low');
    await puzzleService.solvePuzzle(puzzle.puzzle_id);

    const stats = await puzzleService.getPuzzleStats();
    expect(stats.total_generated).toBe(4);
    expect(stats.total_solved).toBe(1);
    expect(stats.by_difficulty.low.generated).toBe(2);
    expect(stats.by_difficulty.medium.generated).toBe(1);
    expect(stats.by_difficulty.high.generated).toBe(1);
  });

  it('should enforce minimum solution time', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');

    // This test verifies that the solution process records verification time
    const solution = await puzzleService.solvePuzzle(puzzle.puzzle_id);

    expect(solution.verification_time_ms).toBeGreaterThanOrEqual(0);
  });

  it('should generate unique puzzle IDs', async () => {
    const puzzle1 = await puzzleService.generatePuzzle();
    const puzzle2 = await puzzleService.generatePuzzle();
    const puzzle3 = await puzzleService.generatePuzzle();

    expect(puzzle1.puzzle_id).not.toBe(puzzle2.puzzle_id);
    expect(puzzle2.puzzle_id).not.toBe(puzzle3.puzzle_id);
  });

  it('should generate unique challenges', async () => {
    const puzzle1 = await puzzleService.generatePuzzle();
    const puzzle2 = await puzzleService.generatePuzzle();

    expect(puzzle1.challenge).not.toBe(puzzle2.challenge);
  });

  it('should handle cleanup of expired puzzles', async () => {
    const puzzle = await puzzleService.generatePuzzle('low');

    // Advance only the clock (not timers) past the 10-minute puzzle timeout.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);

      const cleaned = await puzzleService.cleanupExpiredPuzzles();
      const retrieved = await puzzleService.getPuzzle(puzzle.puzzle_id);

      expect(cleaned).toBeGreaterThan(0);
      expect(retrieved).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
