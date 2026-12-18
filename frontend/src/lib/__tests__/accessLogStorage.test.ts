import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ACCESS_LOG_KEY,
  ACCESS_LOG_MAX_ENTRIES,
  loadAccessLog,
  saveAccessLog,
  type AccessLogEntry,
} from '../accessLogStorage';

function entry(i: number): AccessLogEntry {
  return {
    tokenId: `tok-${i}`,
    credentialId: String(i),
    accessedAt: 1_700_000_000_000 + i,
    permission: 'read-only',
    verifier: 'self (link copied)',
  };
}

function quotaError(): DOMException {
  return new DOMException('quota', 'QuotaExceededError');
}

describe('access log storage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caps the stored log at the newest entries', () => {
    const newestFirst = Array.from({ length: ACCESS_LOG_MAX_ENTRIES + 50 }, (_, i) => entry(i));

    saveAccessLog(newestFirst);

    const stored = JSON.parse(localStorage.getItem(ACCESS_LOG_KEY)!);
    expect(stored).toHaveLength(ACCESS_LOG_MAX_ENTRIES);
    expect(stored[0].tokenId).toBe('tok-0');
    expect(stored[stored.length - 1].tokenId).toBe(`tok-${ACCESS_LOG_MAX_ENTRIES - 1}`);
  });

  it('caps a log that was written before the limit existed', () => {
    const legacy = Array.from({ length: 300 }, (_, i) => entry(i));
    localStorage.setItem(ACCESS_LOG_KEY, JSON.stringify(legacy));

    expect(loadAccessLog()).toHaveLength(ACCESS_LOG_MAX_ENTRIES);
  });

  it('drops malformed entries when loading', () => {
    localStorage.setItem(
      ACCESS_LOG_KEY,
      JSON.stringify([entry(1), { tokenId: 5 }, null, { ...entry(2), permission: 'admin' }, entry(3)]),
    );

    expect(loadAccessLog().map((e) => e.tokenId)).toEqual(['tok-1', 'tok-3']);
  });

  it('treats corrupt storage as an empty log', () => {
    localStorage.setItem(ACCESS_LOG_KEY, '{oops');
    expect(loadAccessLog()).toEqual([]);
  });

  it('on quota errors keeps the newest entries and does not throw', () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === ACCESS_LOG_KEY && JSON.parse(value).length > 10) throw quotaError();
      return original.call(this, key, value);
    });

    const newestFirst = Array.from({ length: 80 }, (_, i) => entry(i));
    expect(() => saveAccessLog(newestFirst)).not.toThrow();

    const stored: AccessLogEntry[] = JSON.parse(localStorage.getItem(ACCESS_LOG_KEY)!);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.length).toBeLessThanOrEqual(10);
    expect(stored[0].tokenId).toBe('tok-0');
  });

  it('gives up quietly when storage rejects even a single entry', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw quotaError();
    });

    expect(() => saveAccessLog([entry(1), entry(2)])).not.toThrow();
  });
});
