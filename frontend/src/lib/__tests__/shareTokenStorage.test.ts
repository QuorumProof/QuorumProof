import { describe, it, expect, beforeEach } from 'vitest';
import {
  SHARE_TOKEN_STORAGE_KEY,
  loadStoredShareTokens,
  saveStoredShareTokens,
  type ShareToken,
} from '../shareTokenStorage';

const NOW = 1_700_000_000_000;
const HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const LINK = `https://quorumproof.example/verify?token=${HEX}&perm=full`;
const QR = 'https://api.qrserver.com/v1/create-qr-code/?data=secret';

function makeToken(overrides: Partial<ShareToken> = {}): ShareToken {
  return {
    id: 'tok-1',
    credentialId: '42',
    permission: 'read-only',
    expiresAt: NOW + 3_600_000,
    createdAt: NOW,
    revoked: false,
    link: LINK,
    qrDataUrl: QR,
    ...overrides,
  };
}

describe('share token storage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('never writes the bearer link or QR data to localStorage', () => {
    saveStoredShareTokens([makeToken()]);

    const raw = localStorage.getItem(SHARE_TOKEN_STORAGE_KEY)!;
    expect(raw).not.toContain(HEX);
    expect(raw).not.toContain('verify?token');
    expect(raw).not.toContain('qrserver');

    const [record] = JSON.parse(raw);
    expect(Object.keys(record).sort()).toEqual(
      ['createdAt', 'credentialId', 'expiresAt', 'id', 'permission', 'revoked'],
    );
  });

  it('drops revoked and expired tokens when loading', () => {
    saveStoredShareTokens([
      makeToken({ id: 'active' }),
      makeToken({ id: 'revoked', revoked: true }),
      makeToken({ id: 'expired', expiresAt: NOW - 1 }),
    ]);

    const loaded = loadStoredShareTokens(NOW);

    expect(loaded.map((t) => t.id)).toEqual(['active']);
    const persisted = JSON.parse(localStorage.getItem(SHARE_TOKEN_STORAGE_KEY)!);
    expect(persisted.map((t: { id: string }) => t.id)).toEqual(['active']);
  });

  it('strips links from legacy records written before this change', () => {
    localStorage.setItem(
      SHARE_TOKEN_STORAGE_KEY,
      JSON.stringify([{ ...makeToken(), link: LINK, qrDataUrl: QR }]),
    );

    const loaded = loadStoredShareTokens(NOW);

    expect(loaded).toHaveLength(1);
    expect(localStorage.getItem(SHARE_TOKEN_STORAGE_KEY)).not.toContain(HEX);
  });

  it('ignores malformed entries and unknown permissions', () => {
    localStorage.setItem(
      SHARE_TOKEN_STORAGE_KEY,
      JSON.stringify([
        { id: 'bad-permission', credentialId: '1', permission: 'admin', expiresAt: NOW + 1, createdAt: NOW },
        { id: 42, credentialId: '1', permission: 'full', expiresAt: NOW + 1, createdAt: NOW },
        null,
        'not-an-object',
      ]),
    );

    expect(loadStoredShareTokens(NOW)).toEqual([]);
  });

  it('treats corrupt storage as empty', () => {
    localStorage.setItem(SHARE_TOKEN_STORAGE_KEY, '{not json');
    expect(loadStoredShareTokens(NOW)).toEqual([]);
  });
});
