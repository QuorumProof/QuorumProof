/**
 * Durable storage for time-lock puzzles and their solutions — Issue #2128.
 *
 * Two implementations:
 *   - PgTimeLockPuzzleStore: Postgres (tables from migration 0012). Used when the
 *     shared pool is initialised.
 *   - InMemoryTimeLockPuzzleStore: process-local fallback for tests and runs
 *     without DATABASE_URL. Values are copied on read and write.
 *
 * `claimSolution` is the single write path for a solution. It flips the puzzle to
 * solved and records the solution in one step, and returns false if the puzzle
 * was already solved, so re-submission is rejected even under concurrency.
 */

import type { Pool as PgPool } from 'pg';
import type { PuzzleDifficulty, PuzzleSolution, TimeLockPuzzle } from '../services/timeLockPuzzle.js';

export interface PuzzleSummary {
  difficulty: PuzzleDifficulty;
  solved: boolean;
}

export interface TimeLockPuzzleStore {
  insertPuzzle(puzzle: TimeLockPuzzle): Promise<void>;
  getPuzzle(puzzleId: string): Promise<TimeLockPuzzle | null>;
  /**
   * Atomically marks an unsolved puzzle solved and stores its solution.
   * Returns false (and stores nothing) if the puzzle is already solved.
   */
  claimSolution(solution: PuzzleSolution, submittedAt: string): Promise<boolean>;
  getSolution(puzzleId: string): Promise<PuzzleSolution | null>;
  /** Deletes puzzles that expired before `now` (and their solutions). Returns the count. */
  deleteExpired(now: string): Promise<number>;
  listSummaries(): Promise<PuzzleSummary[]>;
}

// ---------------------------------------------------------------------------
// Postgres implementation
// ---------------------------------------------------------------------------

interface PuzzleRow {
  puzzle_id: string;
  difficulty: PuzzleDifficulty;
  challenge: string;
  created_at: Date | string;
  expires_at: Date | string;
  solved: boolean;
  solution: string | null;
}

interface SolutionRow {
  puzzle_id: string;
  solution: string;
  verification_time_ms: number;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToPuzzle(row: PuzzleRow): TimeLockPuzzle {
  return {
    puzzle_id: row.puzzle_id,
    difficulty: row.difficulty,
    challenge: row.challenge,
    created_at: toIso(row.created_at),
    expires_at: toIso(row.expires_at),
    solved: row.solved,
    solution: row.solution,
  };
}

export class PgTimeLockPuzzleStore implements TimeLockPuzzleStore {
  constructor(private readonly pool: PgPool) {}

  async insertPuzzle(puzzle: TimeLockPuzzle): Promise<void> {
    await this.pool.query(
      `INSERT INTO time_lock_puzzles
         (puzzle_id, difficulty, challenge, created_at, expires_at, solved, solution)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        puzzle.puzzle_id,
        puzzle.difficulty,
        puzzle.challenge,
        puzzle.created_at,
        puzzle.expires_at,
        puzzle.solved,
        puzzle.solution ?? null,
      ],
    );
  }

  async getPuzzle(puzzleId: string): Promise<TimeLockPuzzle | null> {
    const { rows } = await this.pool.query<PuzzleRow>(
      'SELECT * FROM time_lock_puzzles WHERE puzzle_id = $1',
      [puzzleId],
    );
    return rows[0] ? rowToPuzzle(rows[0]) : null;
  }

  async claimSolution(solution: PuzzleSolution, submittedAt: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const claimed = await client.query(
        `UPDATE time_lock_puzzles
            SET solved = true, solution = $2
          WHERE puzzle_id = $1 AND solved = false`,
        [solution.puzzle_id, solution.solution],
      );
      if ((claimed.rowCount ?? 0) !== 1) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        `INSERT INTO time_lock_solutions
           (puzzle_id, solution, verification_time_ms, submitted_at)
         VALUES ($1, $2, $3, $4)`,
        [solution.puzzle_id, solution.solution, solution.verification_time_ms, submittedAt],
      );
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getSolution(puzzleId: string): Promise<PuzzleSolution | null> {
    const { rows } = await this.pool.query<SolutionRow>(
      `SELECT puzzle_id, solution, verification_time_ms
         FROM time_lock_solutions WHERE puzzle_id = $1`,
      [puzzleId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      puzzle_id: row.puzzle_id,
      solution: row.solution,
      verification_time_ms: Number(row.verification_time_ms),
    };
  }

  async deleteExpired(now: string): Promise<number> {
    // Solutions are removed by the ON DELETE CASCADE foreign key.
    const { rowCount } = await this.pool.query(
      'DELETE FROM time_lock_puzzles WHERE expires_at < $1',
      [now],
    );
    return rowCount ?? 0;
  }

  async listSummaries(): Promise<PuzzleSummary[]> {
    const { rows } = await this.pool.query<{ difficulty: PuzzleDifficulty; solved: boolean }>(
      'SELECT difficulty, solved FROM time_lock_puzzles',
    );
    return rows.map((r) => ({ difficulty: r.difficulty, solved: r.solved }));
  }
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

const clone = <T>(value: T): T => structuredClone(value);

export class InMemoryTimeLockPuzzleStore implements TimeLockPuzzleStore {
  private puzzles = new Map<string, TimeLockPuzzle>();
  private solutions = new Map<string, PuzzleSolution & { submitted_at: string }>();

  async insertPuzzle(puzzle: TimeLockPuzzle): Promise<void> {
    this.puzzles.set(puzzle.puzzle_id, clone(puzzle));
  }

  async getPuzzle(puzzleId: string): Promise<TimeLockPuzzle | null> {
    const found = this.puzzles.get(puzzleId);
    return found ? clone(found) : null;
  }

  async claimSolution(solution: PuzzleSolution, submittedAt: string): Promise<boolean> {
    const puzzle = this.puzzles.get(solution.puzzle_id);
    if (!puzzle || puzzle.solved) return false;
    puzzle.solved = true;
    puzzle.solution = solution.solution;
    this.solutions.set(solution.puzzle_id, { ...clone(solution), submitted_at: submittedAt });
    return true;
  }

  async getSolution(puzzleId: string): Promise<PuzzleSolution | null> {
    const found = this.solutions.get(puzzleId);
    if (!found) return null;
    const { submitted_at: _submittedAt, ...solution } = found;
    return clone(solution);
  }

  async deleteExpired(now: string): Promise<number> {
    let deleted = 0;
    for (const [puzzleId, puzzle] of this.puzzles) {
      if (puzzle.expires_at < now) {
        this.puzzles.delete(puzzleId);
        this.solutions.delete(puzzleId);
        deleted++;
      }
    }
    return deleted;
  }

  async listSummaries(): Promise<PuzzleSummary[]> {
    return [...this.puzzles.values()].map((p) => ({ difficulty: p.difficulty, solved: p.solved }));
  }
}
