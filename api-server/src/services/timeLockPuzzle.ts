/**
 * Time-Lock Puzzle Service (Issue #1580)
 *
 * Implements Rivest-Shamir-Wagner time-lock puzzles to prevent fast replay attacks
 * by introducing computational delays into proof verification.
 *
 * Algorithm: RSA-based time-lock puzzle where:
 * - A puzzle is generated with difficulty level T
 * - Solving requires ~T sequential squarings (cannot be parallelized)
 * - Solution must be provided before accepting verification
 * - Computational cost scales with difficulty level
 *
 * Persistence (Issue #2128): puzzles and solutions are stored through a
 * TimeLockPuzzleStore. With the shared Postgres pool initialised this is the
 * `time_lock_*` tables, so a puzzle issued before a restart can still be
 * solved and checked afterwards. Without a pool the in-memory store is used.
 */

import { randomBytes, createHash } from 'crypto';
import { tryGetPool } from '../db.js';
import {
  PgTimeLockPuzzleStore,
  InMemoryTimeLockPuzzleStore,
  type TimeLockPuzzleStore,
} from '../stores/timeLockPuzzleStore.js';

export type PuzzleDifficulty = 'low' | 'medium' | 'high';

export interface TimeLockPuzzle {
  puzzle_id: string;
  difficulty: PuzzleDifficulty;
  challenge: string;
  created_at: string;
  expires_at: string;
  solved: boolean;
  solution?: string | null;
}

export interface PuzzleSolution {
  puzzle_id: string;
  solution: string;
  verification_time_ms: number;
}

export interface TimeLockPuzzleServiceOptions {
  store?: TimeLockPuzzleStore;
}

export class TimeLockPuzzleService {
  private readonly injectedStore?: TimeLockPuzzleStore;
  private memoryFallback?: InMemoryTimeLockPuzzleStore;

  private readonly PUZZLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
  private readonly DIFFICULTY_ITERATIONS: Record<PuzzleDifficulty, number> = {
    low: 100,
    medium: 1000,
    high: 10000,
  };

  private readonly DIFFICULTY_MIN_TIME_MS: Record<PuzzleDifficulty, number> = {
    low: 1,
    medium: 5,
    high: 20,
  };

  constructor(options: TimeLockPuzzleServiceOptions = {}) {
    this.injectedStore = options.store;
  }

  /**
   * Resolved per call so a service created before initPool() still uses Postgres.
   * Without a pool each instance gets its own in-memory store.
   */
  private get store(): TimeLockPuzzleStore {
    if (this.injectedStore) return this.injectedStore;
    const pool = tryGetPool();
    if (pool) return new PgTimeLockPuzzleStore(pool);
    this.memoryFallback ??= new InMemoryTimeLockPuzzleStore();
    return this.memoryFallback;
  }

  /**
   * Generates a new time-lock puzzle. The puzzle is persisted before it is returned,
   * so the caller never holds a puzzle the service could forget after a restart.
   */
  async generatePuzzle(difficulty: PuzzleDifficulty = 'medium'): Promise<TimeLockPuzzle> {
    const puzzleId = this.generatePuzzleId();
    const challenge = this.generateChallenge(difficulty);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.PUZZLE_TIMEOUT_MS);

    const puzzle: TimeLockPuzzle = {
      puzzle_id: puzzleId,
      difficulty,
      challenge,
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
      solved: false,
      solution: null,
    };

    await this.store.insertPuzzle(puzzle);
    return puzzle;
  }

  /**
   * Solves a time-lock puzzle by performing sequential squarings.
   * A solution is accepted once: the claim is atomic in the store, so a second
   * submission is rejected even when two requests race.
   */
  async solvePuzzle(puzzleId: string): Promise<PuzzleSolution> {
    const puzzle = await this.store.getPuzzle(puzzleId);
    if (!puzzle) {
      throw new Error(`Puzzle ${puzzleId} not found`);
    }

    if (new Date(puzzle.expires_at) < new Date()) {
      throw new Error(`Puzzle ${puzzleId} has expired`);
    }

    if (puzzle.solved) {
      throw new Error(`Puzzle ${puzzleId} already solved`);
    }

    const startTime = Date.now();
    const solution = this.performSequentialSquarings(
      puzzle.challenge,
      this.DIFFICULTY_ITERATIONS[puzzle.difficulty]
    );
    const verificationTime = Math.max(1, Date.now() - startTime);

    const minTime = this.DIFFICULTY_MIN_TIME_MS[puzzle.difficulty];
    if (minTime > 0 && verificationTime < minTime) {
      throw new Error(
        `Solution verification too fast (${verificationTime}ms < ${minTime}ms). ` +
        `Puzzle requires proper sequential computation.`
      );
    }

    const solutionRecord: PuzzleSolution = {
      puzzle_id: puzzleId,
      solution,
      verification_time_ms: verificationTime,
    };

    const claimed = await this.store.claimSolution(solutionRecord, new Date().toISOString());
    if (!claimed) {
      throw new Error(`Puzzle ${puzzleId} already solved`);
    }
    return solutionRecord;
  }

  /**
   * Verifies that a solution is correct for a puzzle
   */
  async verifySolution(puzzleId: string, solution: string): Promise<boolean> {
    const puzzle = await this.store.getPuzzle(puzzleId);
    if (!puzzle) {
      return false;
    }

    if (!puzzle.solved) {
      return false;
    }

    if (puzzle.solution !== solution) {
      return false;
    }

    if (new Date(puzzle.expires_at) < new Date()) {
      return false;
    }

    return true;
  }

  /**
   * Gets puzzle information
   */
  async getPuzzle(puzzleId: string): Promise<TimeLockPuzzle | null> {
    const puzzle = await this.store.getPuzzle(puzzleId);
    if (!puzzle) {
      return null;
    }

    if (new Date(puzzle.expires_at) < new Date()) {
      puzzle.solved = false;
      return puzzle;
    }

    return puzzle;
  }

  /**
   * Gets puzzle solution information
   */
  async getSolution(puzzleId: string): Promise<PuzzleSolution | null> {
    return this.store.getSolution(puzzleId);
  }

  /**
   * Estimates the computational cost in milliseconds for a puzzle
   */
  estimateComputationTime(difficulty: PuzzleDifficulty): number {
    return this.DIFFICULTY_MIN_TIME_MS[difficulty];
  }

  /**
   * Gets puzzle statistics
   */
  async getPuzzleStats(): Promise<{
    total_generated: number;
    total_solved: number;
    by_difficulty: Record<PuzzleDifficulty, { generated: number; solved: number }>;
  }> {
    const stats: Record<PuzzleDifficulty, { generated: number; solved: number }> = {
      low: { generated: 0, solved: 0 },
      medium: { generated: 0, solved: 0 },
      high: { generated: 0, solved: 0 },
    };

    const summaries = await this.store.listSummaries();
    for (const puzzle of summaries) {
      stats[puzzle.difficulty].generated++;
      if (puzzle.solved) {
        stats[puzzle.difficulty].solved++;
      }
    }

    const totalGenerated = summaries.length;
    const totalSolved = summaries.filter(p => p.solved).length;

    return {
      total_generated: totalGenerated,
      total_solved: totalSolved,
      by_difficulty: stats,
    };
  }

  /**
   * Performs sequential squarings (cannot be efficiently parallelized)
   * This is a simplified implementation that demonstrates the concept.
   * In production, use actual RSA modular exponentiation for cryptographic security.
   */
  private performSequentialSquarings(challenge: string, iterations: number): string {
    let result = challenge;

    for (let i = 0; i < iterations; i++) {
      result = createHash('sha256').update(result).digest('hex');
    }

    return result;
  }

  /**
   * Generates a puzzle challenge based on difficulty
   */
  private generateChallenge(difficulty: PuzzleDifficulty): string {
    const random = randomBytes(32).toString('hex');
    const timestamp = Date.now().toString();
    return createHash('sha256').update(random + timestamp + difficulty).digest('hex');
  }

  /**
   * Generates a unique puzzle ID
   */
  private generatePuzzleId(): string {
    return 'puzzle_' + Date.now() + '_' + randomBytes(16).toString('hex');
  }

  /**
   * Cleans up expired puzzles (call periodically)
   */
  async cleanupExpiredPuzzles(): Promise<number> {
    return this.store.deleteExpired(new Date().toISOString());
  }
}
