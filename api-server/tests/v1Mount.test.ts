/**
 * v1 mount (Issue #2124)
 *
 * The v1 registry used to be imported by index.ts but never mounted, and its
 * credential-holder and issuer-analytics routes lacked the auth guards that
 * their /api/* mounts apply. These tests exercise the mounted surface.
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';

// TEMPORARY: src/routes/credentials.ts is truncated on main (commit 07251f5), so
// it cannot be parsed. Stub it here so the v1 mount can be exercised in
// isolation. Remove this mock once credentials.ts is restored.
vi.mock('../src/routes/credentials.js', async () => {
  const { Router } = await import('express');
  return { default: Router() };
});
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createApiVersionMiddleware } from '../src/middleware/apiVersion.js';
import { mountV1Routes } from '../src/routes/v1/index.js';
import {
  SessionManager,
  _setDefaultSessionManagerForTest,
} from '../src/services/sessionManager.js';

let dataDir: string;
let manager: SessionManager;

beforeAll(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-for-v1-mount';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v1-mount-'));
  manager = new SessionManager({ dataDir });
  _setDefaultSessionManagerForTest(manager);
});

afterAll(() => {
  _setDefaultSessionManagerForTest(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use(createApiVersionMiddleware());
  mountV1Routes(app);
  return app;
}

describe('v1 router mount', () => {
  it('serves v1 routes under /api/v1 with the v1 envelope and compat header', async () => {
    const res = await request(buildApp()).get('/api/v1/me/summary');

    expect(res.status).toBe(401);
    expect(res.headers['x-api-compat-layer']).toBe('v1');
    expect(res.headers['api-version']).toBe('v1');
    expect(res.body).toMatchObject({ ok: false, version: 'v1' });
  });

  it('returns 400 for a malformed body on a validated v1 route', async () => {
    const res = await request(buildApp())
      .post('/api/v1/recovery/request')
      .send({ not: 'a valid recovery request' });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.version).toBe('v1');
  });

  it('does not serve the retired placeholder paths', async () => {
    const app = buildApp();
    const sybil = await request(app).post('/api/v1/sybil/check').send({});
    const bridge = await request(app).post('/api/v1/bridge/transfer').send({});
    const swap = await request(app).post('/api/v1/atomic-swap').send({});

    expect(sybil.status).toBe(404);
    expect(bridge.status).toBe(404);
    expect(swap.status).toBe(404);
  });

  it('rejects unknown API versions with 404 before reaching the router', async () => {
    const res = await request(buildApp()).get('/api/v9/me/summary');
    expect(res.status).toBe(404);
    expect(res.body.supported_versions).toEqual(expect.arrayContaining(['v1', 'v2']));
  });
});

describe('v1 auth guards match the /api/* mounts', () => {
  it('requires auth for the credential-holder dashboard', async () => {
    const res = await request(buildApp()).get('/api/v1/me/summary');
    expect(res.status).toBe(401);
  });

  it('requires auth for issuer-scoped analytics', async () => {
    const res = await request(buildApp()).get('/api/v1/analytics/credentials');
    expect(res.status).toBe(401);
  });

  it('serves the credential-holder dashboard to an authenticated user', async () => {
    const pair = manager.createSession('holder-1', { role: 'user' });
    const res = await request(buildApp())
      .get('/api/v1/me/summary')
      .set('Authorization', `Bearer ${pair.accessToken}`);

    expect(res.status).not.toBe(401);
    expect(res.body.version).toBe('v1');
  });
});
