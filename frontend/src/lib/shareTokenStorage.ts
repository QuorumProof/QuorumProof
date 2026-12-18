/**
 * Local persistence for credential share tokens (issue #2144).
 *
 * A share link is a bearer credential: anyone holding it can use it until it
 * expires. So the browser only keeps display metadata and the token ID. The
 * link and QR code are held in memory for the current session and are never
 * written to localStorage.
 */

export type SharePermission = 'read-only' | 'proof-only' | 'full';

const PERMISSIONS: readonly SharePermission[] = ['read-only', 'proof-only', 'full'];

export const SHARE_TOKEN_STORAGE_KEY = 'qp_share_tokens';

/** The only fields that may be written to localStorage for a share token. */
export interface StoredShareToken {
  id: string;
  credentialId: string;
  permission: SharePermission;
  expiresAt: number; // unix ms
  createdAt: number; // unix ms
  revoked: boolean;
}

/** In-memory share token. `link` is null for tokens restored from storage. */
export interface ShareToken extends StoredShareToken {
  link: string | null;
  qrDataUrl: string | null;
}

/** Keep only the fields that are safe to persist. Drops links and QR codes. */
export function toStoredShareToken(token: StoredShareToken): StoredShareToken {
  return {
    id: token.id,
    credentialId: token.credentialId,
    permission: token.permission,
    expiresAt: token.expiresAt,
    createdAt: token.createdAt,
    revoked: token.revoked,
  };
}

function isStoredShareToken(value: unknown): value is StoredShareToken {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.credentialId === 'string' &&
    typeof v.permission === 'string' &&
    (PERMISSIONS as readonly string[]).includes(v.permission) &&
    typeof v.expiresAt === 'number' &&
    typeof v.createdAt === 'number'
  );
}

/**
 * Validate raw stored data. Returns only tokens that are still usable:
 * unknown shapes, revoked tokens and expired tokens are dropped, and any
 * legacy `link` / `qrDataUrl` fields are stripped.
 */
export function pruneStoredShareTokens(raw: unknown, now: number): StoredShareToken[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isStoredShareToken)
    .map((t) => toStoredShareToken({ ...t, revoked: t.revoked === true }))
    .filter((t) => !t.revoked && t.expiresAt > now);
}

/**
 * Read share tokens from localStorage, prune them, and write the pruned list
 * back so revoked, expired and legacy link-bearing records are removed.
 */
export function loadStoredShareTokens(now: number = Date.now()): StoredShareToken[] {
  let raw: unknown = [];
  try {
    raw = JSON.parse(localStorage.getItem(SHARE_TOKEN_STORAGE_KEY) ?? '[]');
  } catch {
    raw = [];
  }
  const pruned = pruneStoredShareTokens(raw, now);
  if (JSON.stringify(pruned) !== JSON.stringify(raw)) {
    saveStoredShareTokens(pruned);
  }
  return pruned;
}

/**
 * Write tokens to localStorage. Only the safe fields are ever persisted.
 * Returns false if storage is full or unavailable; the in-memory list still works.
 */
export function saveStoredShareTokens(tokens: StoredShareToken[]): boolean {
  try {
    localStorage.setItem(
      SHARE_TOKEN_STORAGE_KEY,
      JSON.stringify(tokens.map(toStoredShareToken)),
    );
    return true;
  } catch {
    return false;
  }
}
