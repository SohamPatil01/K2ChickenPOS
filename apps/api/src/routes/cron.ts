import { FastifyInstance } from 'fastify';
import { runDailyClosing } from '../cron/dailyClosing.js';
import type { AuthUser } from '../types/fastify.js';
import { isSchedulerRequest } from '../utils/cronAuth.js';

/**
 * Cron endpoints for scheduled tasks
 * These are triggered by Vercel Cron or manually by admins
 */

export async function cronRoutes(fastify: FastifyInstance) {
  // Daily closing cron endpoint. Vercel Cron sends GET with `Authorization: Bearer $CRON_SECRET`.
  // Admins use POST /api/v1/cron/daily-closing/manual instead.
  const scheduled = async (request: any, reply: any) => {
    try {
      if (!isSchedulerRequest(request)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      console.log('[API] Daily closing cron triggered');
      const results = await runDailyClosing();

      return reply.code(200).send({
        success: true,
        message: 'Daily closing completed',
        results,
      });
    } catch (error: any) {
      console.error('[API] Daily closing cron failed:', error);
      return reply.code(500).send({
        error: 'Internal Server Error',
        message: 'Failed to run daily closing',
      });
    }
  };
  fastify.get('/api/v1/cron/daily-closing', scheduled);
  fastify.post('/api/v1/cron/daily-closing', scheduled);

  // Manual trigger endpoint (for testing or emergency use)
  fastify.post('/api/v1/cron/daily-closing/manual', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    try {
      const authUser = request.user as AuthUser;
      // Only allow OWNER or MANAGER
      if (authUser.role !== 'OWNER' && authUser.role !== 'MANAGER') {
        return reply.code(403).send({
          error: 'Forbidden',
          message: 'Only owners and managers can manually trigger daily closing',
        });
      }

      console.log(
        `[API] Manual daily closing triggered by user ${authUser.userId}`
      );
      const results = await runDailyClosing();

      return reply.code(200).send({
        success: true,
        message: 'Daily closing manually triggered',
        results,
      });
    } catch (error: any) {
      console.error('[API] Manual daily closing failed:', error);
      return reply.code(500).send({
        error: 'Internal Server Error',
        message: error.message || 'Failed to run daily closing',
      });
    }
  });
}

