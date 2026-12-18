-- Durable storage for time-lock puzzles (Issue #2128).
-- Replaces the in-memory `puzzles` and `solutions` Maps in
-- src/services/timeLockPuzzle.ts so puzzle parameters and submitted
-- solutions survive restarts.

CREATE TABLE IF NOT EXISTS time_lock_puzzles (
  puzzle_id   TEXT PRIMARY KEY,
  difficulty  TEXT NOT NULL CHECK (difficulty IN ('low', 'medium', 'high')),
  challenge   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  solved      BOOLEAN NOT NULL DEFAULT false,
  solution    TEXT
);

CREATE INDEX IF NOT EXISTS idx_time_lock_puzzles_expires_at
  ON time_lock_puzzles (expires_at);

CREATE INDEX IF NOT EXISTS idx_time_lock_puzzles_difficulty
  ON time_lock_puzzles (difficulty, solved);

-- One solution per puzzle. The primary key makes a second submission
-- impossible even if two requests race past the in-process check.
CREATE TABLE IF NOT EXISTS time_lock_solutions (
  puzzle_id             TEXT PRIMARY KEY REFERENCES time_lock_puzzles (puzzle_id) ON DELETE CASCADE,
  solution              TEXT NOT NULL,
  verification_time_ms  INTEGER NOT NULL,
  submitted_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
