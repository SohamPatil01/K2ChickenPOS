// @ts-nocheck
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import bcrypt from 'bcryptjs';
import { prisma } from '@azela-pos/db';
import { loginSchema } from '@azela-pos/shared';
import { getUser } from '../utils/auth.js';

/**
 * Per-account lockout for staff PINs. In-memory per warm instance — not a
 * substitute for a shared store, but it stops a single instance from serving
 * an unlimited brute force against one profile.
 */
const LOGIN_MAX_FAILURES = 8;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginFailures = new Map<string, { count: number; lockedUntil: number; firstAt: number }>();

function lockKey(body: { userId?: string; phone?: string }): string {
  return body.userId ? `u:${body.userId}` : `p:${String(body.phone || '').replace(/\D/g, '').slice(-10)}`;
}

function isLocked(key: string): number {
  const entry = loginFailures.get(key);
  if (!entry) return 0;
  if (entry.lockedUntil > Date.now()) return Math.ceil((entry.lockedUntil - Date.now()) / 1000);
  if (Date.now() - entry.firstAt > LOGIN_LOCK_MS) loginFailures.delete(key);
  return 0;
}

function recordFailure(key: string) {
  const now = Date.now();
  const entry = loginFailures.get(key);
  if (!entry || now - entry.firstAt > LOGIN_LOCK_MS) {
    loginFailures.set(key, { count: 1, lockedUntil: 0, firstAt: now });
    return;
  }
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_FAILURES) entry.lockedUntil = now + LOGIN_LOCK_MS;
}

export async function authRoutes(fastify: FastifyInstance) {
  const signAccess = (user: { id: string; storeId: string; role: string }) =>
    fastify.jwt.sign(
      { userId: user.id, storeId: user.storeId, role: user.role, typ: 'access' },
      { expiresIn: process.env.JWT_EXPIRES_IN || '15m' }
    );

  const signRefresh = (user: { id: string; storeId: string; role: string }) =>
    fastify.jwt.sign(
      { userId: user.id, storeId: user.storeId, role: user.role, typ: 'refresh' },
      { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d' }
    );

  // Public endpoint for the login screen's profile picker. Returns no phone
  // numbers — login is by userId + PIN.
  fastify.get('/profiles', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const users = await prisma.user.findMany({
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          role: true,
        },
        orderBy: { name: 'asc' },
      });

      // Sort by role priority: OWNER, MANAGER, CASHIER, DRIVER
      const roleOrder = { OWNER: 0, MANAGER: 1, CASHIER: 2, DRIVER: 3 };
      const sortedUsers = users.sort((a, b) => {
        const roleDiff = (roleOrder[a.role as keyof typeof roleOrder] ?? 99) - (roleOrder[b.role as keyof typeof roleOrder] ?? 99);
        return roleDiff !== 0 ? roleDiff : a.name.localeCompare(b.name);
      });

      reply.header('Cache-Control', 'private, max-age=60');
      return sortedUsers;
    } catch (error: any) {
      console.error('[Auth] Failed to fetch profiles:', error?.message || error);
      reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
      reply.header('CDN-Cache-Control', 'no-store');
      reply.header('Vercel-CDN-Cache-Control', 'no-store');
      reply.code(500).send({ error: 'Failed to fetch profiles' });
    }
  });

  fastify.post('/login', async (request: any, reply: FastifyReply) => {
    let body;
    try {
      body = loginSchema.parse(request.body as any);
    } catch {
      reply.code(400).send({ error: 'Select a profile and enter your PIN' });
      return;
    }

    const key = lockKey(body);
    const lockedFor = isLocked(key);
    if (lockedFor > 0) {
      reply.header('Retry-After', String(lockedFor));
      reply.code(429).send({ error: `Too many incorrect attempts. Try again in ${Math.ceil(lockedFor / 60)} min.` });
      return;
    }

    try {
      const user = await prisma.user.findUnique({
        where: body.userId ? { id: body.userId } : { phone: body.phone },
        include: {
          store: {
            select: {
              id: true,
              name: true,
              type: true,
            },
          },
        },
      });

      const valid =
        !!user &&
        user.isActive &&
        !!user.passwordHash &&
        (await bcrypt.compare(body.password, user.passwordHash));

      if (!valid) {
        recordFailure(key);
        reply.code(401).send({ error: 'Invalid credentials' });
        return;
      }

      loginFailures.delete(key);

      return {
        accessToken: signAccess(user),
        refreshToken: signRefresh(user),
        user: {
          id: user.id,
          name: user.name,
          phone: user.phone,
          email: user.email,
          role: user.role,
          storeId: user.storeId,
          store: {
            id: user.store.id,
            name: user.store.name,
            type: user.store.type,
          },
        },
      };
    } catch (error: any) {
      console.error('[Auth] Login error:', error?.message || error);
      reply.code(500).send({ error: 'Login failed' });
    }
  });

  fastify.post('/refresh', async (request: any, reply: FastifyReply) => {
    try {
      const decoded = fastify.jwt.verify((request.body as any).refreshToken) as any;
      // Tokens issued before the typ claim existed have none; accept those until they expire.
      if (decoded?.typ && decoded.typ !== 'refresh') {
        reply.code(401).send({ error: 'Invalid token' });
        return;
      }
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, storeId: true, role: true, isActive: true },
      });

      if (!user || !user.isActive) {
        reply.code(401).send({ error: 'Invalid token' });
        return;
      }

      return { accessToken: signAccess(user) };
    } catch (err) {
      reply.code(401).send({ error: 'Invalid token' });
    }
  });

  fastify.post('/logout', async () => {
    // Stateless JWT: the client drops its tokens.
    return { message: 'Logged out' };
  });

  fastify.get('/me', { preHandler: [fastify.authenticate] }, async (request: any, reply: FastifyReply) => {
    const user = await prisma.user.findUnique({
      where: { id: (getUser(request) as any).userId },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        storeId: true,
        store: {
          select: {
            id: true,
            name: true,
            type: true,
          },
        },
      },
    });

    if (!user) {
      reply.code(404).send({ error: 'User not found' });
      return;
    }

    return user;
  });

  // The former POST /reset-passwords endpoint was removed: it was an
  // unauthenticated backdoor. Use scripts/reset-passwords.ts locally instead.
}
