/**
 * Dashboard WebSocket session (Issue #2123)
 *
 * The live operator dashboard used to read a long-lived operator token from a
 * VITE_ build variable, which Vite inlines into the public JavaScript bundle.
 * Instead, an authenticated admin exchanges their login access token here for
 * a short-lived, single-purpose token that is only accepted by the
 * `subscribe_dashboard` WebSocket message (see ws/server.ts).
 */

import { Router, Request, Response } from 'express';
import { requireAdmin, requireMfa } from '../middleware/auth.js';
import { getDefaultSessionManager } from '../services/sessionManager.js';

export function createDashboardSessionRouter(): Router {
  const router = Router();

  /**
   * POST /api/dashboard/ws-token
   * Requires an MFA-verified admin access token. Returns a token valid for
   * `expires_in` seconds that authorises one dashboard subscription.
   */
  router.post('/ws-token', requireMfa, requireAdmin, (req: Request, res: Response) => {
    const access = req.auth;
    if (!access) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const issued = getDefaultSessionManager().issueDashboardWsToken(access);
    if (!issued) {
      res.status(401).json({ error: 'Authentication failed', message: 'Session is no longer active' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({ token: issued.token, expires_in: issued.expiresIn, token_type: 'dashboard_ws' });
  });

  return router;
}
