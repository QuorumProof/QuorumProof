/**
 * Local access log for credential share links (issue #2145).
 *
 * The log is kept only in this browser on this device. It is capped at
 * ACCESS_LOG_MAX_ENTRIES (newest first), and a full storage quota never throws
 * into the UI: the caller keeps its in-memory copy for the session.
 */
import type { SharePermission } from './shareTokenStorage';

export const ACCESS_LOG_KEY = 'qp_access_log';
export const ACCESS_LOG_MAX_ENTRIES = 100;

export interface AccessLogEntry {
  tokenId: string;
  credentialId: string;
  accessedAt: number;
  permission: SharePermission;
  verifier: string;
}

const PERMISSIONS: readonly string[] = ['read-only', 'proof-only', 'full'];

function isAccessLogEntry(value: unknown): value is AccessLogEntry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.tokenId === 'string' &&
    typeof v.credentialId === 'string' &&
    typeof v.accessedAt === 'number' &&
    typeof v.permission === 'string' &&
    PERMISSIONS.includes(v.permission) &&
    typeof v.verifier === 'string'
  );
}

/** Read the log, dropping malformed entries and anything past the cap. */
export function loadAccessLog(): AccessLogEntry[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ACCESS_LOG_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isAccessLogEntry).slice(0, ACCESS_LOG_MAX_ENTRIES);
  } catch {
    return [];
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    ((err as { name: string }).name === 'QuotaExceededError' ||
      (err as { name: string }).name === 'NS_ERROR_DOM_QUOTA_REACHED')
  );
}

/**
 * Persist the log, keeping the newest entries. On a quota error the stored
 * list is halved and retried, so the most recent events survive. Never throws;
 * the caller keeps its in-memory copy for the session.
 */
export function saveAccessLog(entries: AccessLogEntry[]): void {
  let kept = entries.slice(0, ACCESS_LOG_MAX_ENTRIES);
  while (true) {
    try {
      localStorage.setItem(ACCESS_LOG_KEY, JSON.stringify(kept));
      return;
    } catch (err) {
      if (!isQuotaExceededError(err) || kept.length <= 1) return;
      kept = kept.slice(0, Math.floor(kept.length / 2));
    }
  }
}
