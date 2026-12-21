import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDashboardSessionRouter } from '../src/routes/dashboardSession.js';
import {
  SessionManager,
  _setDefaultSessionManagerForTest,
  verifyJwt,
} from '../src/services/sessionManager.js';
import { createWsServer } from '../src/ws/server.js';
import type { Server } from 'http';

let dataDir: string;
let manager: SessionManager;

beforeAll(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-for-dashboard-session';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-session-'));
  manager = new SessionManager({ dataDir });
  _setDefaultSessionManagerForTest(manager);
});

afterAll(() => {
  _setDefaultSessionManagerForTest(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/dashboard', createDashboardSessionRouter());
  return a;
}

describe('POST /api/dashboard/ws-token', () => {
  it('rejects requests without a bearer token', async () => {
    const res = await request(app()).post('/api/dashboard/ws-token');
    expect(res.status).toBe(401);
  });

  it('rejects an admin token that has not completed MFA', async () => {
    const pair = manager.createSession('admin-1', { role: 'admin', mfaVerified: false });
    const res = await request(app())
      .post('/api/dashboard/ws-token')
      .set('Authorization', `Bearer ${pair.accessToken}`);
    expect(res.status).toBe(403);
  });

  it('rejects a non-admin token even with MFA', async () => {
    const pair = manager.createSession('user-1', { role: 'user', mfaVerified: true });
    const res = await request(app())
      .post('/api/dashboard/ws-token')
      .set('Authorization', `Bearer ${pair.accessToken}`);
    expect(res.status).toBe(403);
  });

  it('issues a short-lived dashboard token to an MFA-verified admin', async () => {
    const pair = manager.createSession('admin-2', { role: 'admin', mfaVerified: true });
    const res = await request(app())
      .post('/api/dashboard/ws-token')
      .set('Authorization', `Bearer ${pair.accessToken}`);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.expires_in).toBe(60);
    expect(typeof res.body.token).toBe('string');

    const claims = verifyJwt(res.body.token);
    expect(claims?.type).toBe('dashboard_ws');
    expect(claims!.exp - claims!.iat).toBe(60);
    expect(manager.validateDashboardWsToken(res.body.token)?.sub).toBe('admin-2');
  });
});

describe('dashboard WebSocket token validation', () => {
  it('does not accept an access token for the dashboard subscription', () => {
    const pair = manager.createSession('admin-3', { role: 'admin', mfaVerified: true });
    expect(manager.validateDashboardWsToken(pair.accessToken)).toBeNull();
  });

  it('does not accept a dashboard token once its session is revoked', () => {
    const pair = manager.createSession('admin-4', { role: 'admin', mfaVerified: true });
    const issued = manager.issueDashboardWsToken(manager.validateAccessToken(pair.accessToken)!);
    expect(issued).not.toBeNull();
    expect(manager.validateDashboardWsToken(issued!.token)).not.toBeNull();

    const sessionId = manager.validateAccessToken(pair.accessToken)!.jti;
    manager.revokeSession(sessionId);
    expect(manager.validateDashboardWsToken(issued!.token)).toBeNull();
  });

  it('does not issue a dashboard token from a revoked session', () => {
    const pair = manager.createSession('admin-5', { role: 'admin', mfaVerified: true });
    const access = manager.validateAccessToken(pair.accessToken)!;
    manager.revokeSession(access.jti);
    expect(manager.issueDashboardWsToken(access)).toBeNull();
  });

  it('rejects garbage input', () => {
    expect(manager.validateDashboardWsToken('')).toBeNull();
    expect(manager.validateDashboardWsToken('not.a.jwt')).toBeNull();
  });
});

describe('ws subscribe_dashboard authorization', () => {
  it('closes the socket with 4401 when the token is missing or invalid', async () => {
    const http = await import('http');
    const { default: WebSocket } = await import('ws');
    const server: Server = http.createServer();
    const wss = createWsServer(server, '/ws');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const closeCode = await new Promise<number>((resolve, reject) => {
        socket.on('open', () => socket.send(JSON.stringify({ type: 'subscribe_dashboard', token: 'forged' })));
        socket.on('close', (code: number) => resolve(code));
        socket.on('error', reject);
        setTimeout(() => reject(new Error('timed out waiting for close')), 5000);
      });
      expect(closeCode).toBe(4401);
    } finally {
      wss.close();
      server.close();
    }
  });
});
