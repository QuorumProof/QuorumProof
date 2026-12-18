/**
 * Dashboard WebSocket session (Issue #2123)
 *
 * The operator dashboard no longer carries a token baked in at build time
 * (Vite inlines every VITE_* variable into the public bundle). Instead it
 * reads the admin's login access token from sessionStorage at runtime and
 * exchanges it for a short-lived token scoped to one dashboard subscription.
 */

/** sessionStorage key where the signed-in admin's access token is kept. */
export const DASHBOARD_ACCESS_TOKEN_KEY = 'qp.dashboard.accessToken'

/** Raised when the API rejects the admin's credentials (not a transient failure). */
export class DashboardAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DashboardAuthError'
  }
}

export function readDashboardAccessToken(
  storage: Pick<Storage, 'getItem'> | undefined = typeof window !== 'undefined'
    ? window.sessionStorage
    : undefined,
): string | null {
  const token = storage?.getItem(DASHBOARD_ACCESS_TOKEN_KEY)?.trim()
  return token ? token : null
}

export interface RequestWsTokenOptions {
  apiBase?: string
  fetchImpl?: typeof fetch
}

/**
 * Exchange an admin access token for a dashboard WebSocket token.
 * Throws DashboardAuthError on 401/403 and a plain Error for anything else.
 */
export async function requestDashboardWsToken(
  accessToken: string,
  options: RequestWsTokenOptions = {},
): Promise<string> {
  const apiBase = options.apiBase ?? (import.meta.env.VITE_API_URL ?? '')
  const fetchImpl = options.fetchImpl ?? fetch

  const response = await fetchImpl(`${apiBase}/api/dashboard/ws-token`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    credentials: 'omit',
  })

  if (response.status === 401 || response.status === 403) {
    throw new DashboardAuthError(`Dashboard token request rejected (${response.status})`)
  }
  if (!response.ok) {
    throw new Error(`Dashboard token request failed (${response.status})`)
  }

  const body = (await response.json()) as { token?: unknown }
  if (typeof body.token !== 'string' || body.token.length === 0) {
    throw new Error('Dashboard token response did not include a token')
  }
  return body.token
}
