import { describe, it, expect, vi } from 'vitest'
import {
  DASHBOARD_ACCESS_TOKEN_KEY,
  DashboardAuthError,
  readDashboardAccessToken,
  requestDashboardWsToken,
} from '../lib/dashboardSession'

function storageWith(value: string | null) {
  return { getItem: vi.fn((key: string) => (key === DASHBOARD_ACCESS_TOKEN_KEY ? value : null)) }
}

function jsonResponse(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response
}

describe('readDashboardAccessToken', () => {
  it('returns the stored access token, trimmed', () => {
    expect(readDashboardAccessToken(storageWith('  abc.def.ghi  '))).toBe('abc.def.ghi')
  })

  it('returns null when nothing is stored or the value is blank', () => {
    expect(readDashboardAccessToken(storageWith(null))).toBeNull()
    expect(readDashboardAccessToken(storageWith('   '))).toBeNull()
    expect(readDashboardAccessToken(undefined)).toBeNull()
  })
})

describe('requestDashboardWsToken', () => {
  it('posts the access token as a Bearer credential to the ws-token endpoint', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { token: 'short-lived' }))

    const token = await requestDashboardWsToken('access-1', {
      apiBase: 'https://api.example',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(token).toBe('short-lived')
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example/api/dashboard/ws-token',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer access-1' },
      }),
    )
  })

  it.each([401, 403])('throws DashboardAuthError on %i', async (status) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, {}))
    await expect(
      requestDashboardWsToken('access-1', { apiBase: '', fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(DashboardAuthError)
  })

  it('throws a non-auth error on server failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(500, {}))
    const request = requestDashboardWsToken('access-1', {
      apiBase: '',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    await expect(request).rejects.toThrow('500')
    await expect(request).rejects.not.toBeInstanceOf(DashboardAuthError)
  })

  it('throws when the response carries no token', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {}))
    await expect(
      requestDashboardWsToken('access-1', { apiBase: '', fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow('did not include a token')
  })
})
