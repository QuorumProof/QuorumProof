import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { QUORUMPROOF_REPO_URL } from '../config/links';

const SRC_DIR = resolve(__dirname, '..');
const RETIRED_ORG = 'Phantomcall';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe('GitHub repository links', () => {
  it('points the shared constant at the canonical organisation', () => {
    expect(QUORUMPROOF_REPO_URL).toBe('https://github.com/QuorumProof/QuorumProof');
  });

  it('does not reference the retired Phantomcall organisation anywhere in src', () => {
    const self = resolve(__filename);
    const offenders = sourceFiles(SRC_DIR)
      .filter((file) => resolve(file) !== self)
      .filter((file) => readFileSync(file, 'utf8').includes(RETIRED_ORG))
      .map((file) => file.replace(SRC_DIR, 'src'));
    expect(offenders).toEqual([]);
  });
});
