/**
 * Regression guard for the Dec 2026 security audit: every route below used to work
 * without a login (or with a spoofable header). Each must now refuse BEFORE touching
 * the database, so this runs without a DB.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';

process.env.JWT_SECRET ||= 'security-test-secret-security-test-secret';
process.env.CRON_SECRET = 'cron-test-secret';
process.env.BACKUP_SECRET = 'backup-test-secret';
delete process.env.PORTAL_ALLOW_CLAIM;

let app: FastifyInstance;

beforeAll(async () => {
  const { authenticate } = await import('./utils/auth.js');
  const { authRoutes } = await import('./routes/auth.js');
  const { saleRoutes } = await import('./routes/sales.js');
  const { poRoutes } = await import('./routes/po.js');
  const { storeRoutes } = await import('./routes/stores.js');
  const { franchiseHQRoutes } = await import('./routes/franchise-hq.js');
  const { productRoutes } = await import('./routes/products.js');
  const { backupRoutes } = await import('./routes/backup.js');
  const { cronRoutes } = await import('./routes/cron.js');
  const { portalRoutes } = await import('./routes/portal.js');

  app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  app.decorate('authenticate', authenticate);
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  await app.register(saleRoutes, { prefix: '/api/v1/sales' });
  await app.register(poRoutes, { prefix: '/api/v1/po' });
  await app.register(storeRoutes, { prefix: '/api/v1/stores' });
  await app.register(franchiseHQRoutes, { prefix: '/api/v1/hq' });
  await app.register(productRoutes, { prefix: '/api/v1/products' });
  await app.register(backupRoutes, { prefix: '/api/v1/backup' });
  await app.register(cronRoutes);
  await app.register(portalRoutes, { prefix: '/api/v1/portal' });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

const anonymous: Array<[string, string]> = [
  ['GET', '/api/v1/sales'],
  ['POST', '/api/v1/po'],
  ['GET', '/api/v1/po'],
  ['POST', '/api/v1/po/x/submit'],
  ['POST', '/api/v1/po/x/reject'],
  ['POST', '/api/v1/po/x/dispatch'],
  ['POST', '/api/v1/po/dispatch/x/receive'],
  ['PUT', '/api/v1/po/x/receive'],
  ['POST', '/api/v1/po/x/finalize'],
  ['POST', '/api/v1/po/x/calculate-sinkage'],
  ['GET', '/api/v1/stores/franchises'],
  ['GET', '/api/v1/stores/franchises/summary'],
  ['GET', '/api/v1/stores/franchises/x'],
  ['POST', '/api/v1/stores/franchises'],
  ['PUT', '/api/v1/stores/franchises/x'],
  ['DELETE', '/api/v1/stores/franchises/x'],
  ['GET', '/api/v1/stores/franchises/x/stats'],
  ['GET', '/api/v1/hq/dashboard'],
  ['GET', '/api/v1/hq/sales-monitoring'],
  ['GET', '/api/v1/hq/compliance'],
  ['GET', '/api/v1/hq/payments-commissions'],
  ['POST', '/api/v1/products/categories'],
  ['PUT', '/api/v1/products/categories/x'],
  ['DELETE', '/api/v1/products/categories/x'],
];

describe('routes that were open now require a staff login', () => {
  it.each(anonymous)('%s %s → 401 without a token', async (method, url) => {
    const res = await app.inject({ method: method as any, url, payload: method === 'GET' ? undefined : {} });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a refresh token used as a bearer token', async () => {
    const refresh = app.jwt.sign({ userId: 'u1', storeId: 's1', role: 'OWNER', typ: 'refresh' });
    const res = await app.inject({ method: 'GET', url: '/api/v1/sales', headers: { authorization: `Bearer ${refresh}` } });
    expect(res.statusCode).toBe(401);
  });
});

describe('password-reset backdoor is gone', () => {
  it('POST /auth/reset-passwords → 404', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/reset-passwords?secret=CHANGE_THIS_IN_PRODUCTION' });
    expect(res.statusCode).toBe(404);
  });
});

describe('backup and cron endpoints ignore spoofable headers', () => {
  const spoofed = { 'x-vercel-cron': '1', 'user-agent': 'vercel-cron/1.0' };

  it.each([
    ['GET', '/api/v1/backup/list'],
    ['POST', '/api/v1/backup/create'],
    ['GET', '/api/v1/backup/create'],
    ['POST', '/api/v1/backup/create-full'],
    ['POST', '/api/v1/backup/storage-cleanup'],
    ['GET', '/api/v1/backup/storage-cleanup-weekly'],
    ['POST', '/api/v1/backup/enable-rls'],
    ['GET', '/api/v1/cron/daily-closing'],
  ])('%s %s → 401 with x-vercel-cron / vercel UA', async (method, url) => {
    const res = await app.inject({ method: method as any, url, headers: spoofed });
    expect(res.statusCode).toBe(401);
  });

  it('rejects ?secret= in the query string', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/backup/list?secret=backup-test-secret' });
    expect(res.statusCode).toBe(401);
  });

  it('GET /backup/test-cron no longer exists', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/backup/test-cron' });
    expect(res.statusCode).toBe(404);
  });
});

describe('portal claim is off by default', () => {
  it('POST /portal/claim → 403 CLAIM_DISABLED', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/portal/claim', payload: { phone: '9876543210', pin: '1234' } });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('CLAIM_DISABLED');
  });
});
