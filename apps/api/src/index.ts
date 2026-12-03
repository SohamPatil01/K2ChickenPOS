// @ts-nocheck
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { prisma } from '@azela-pos/db';
import { APP_NAME } from '@azela-pos/shared';
import { authenticate } from './utils/auth.js';
import { authRoutes } from './routes/auth.js';
import { productRoutes } from './routes/products.js';
import { customerRoutes } from './routes/customers.js';
import { saleRoutes } from './routes/sales.js';
import { scaleRoutes } from './routes/scale.js';
import { inventoryRoutes } from './routes/inventory.js';
import { poRoutes } from './routes/po.js';
import { deliveryRoutes } from './routes/delivery.js';
import { analyticsRoutes } from './routes/analytics.js';
import { syncRoutes } from './routes/sync.js';
import { reportRoutes } from './routes/reports.js';
import { itrRoutes } from './routes/itr.js';
import { storeRoutes } from './routes/stores.js';
import { franchiseHQRoutes } from './routes/franchise-hq.js';
import { userRoutes } from './routes/users.js';
import { hqEnhancedRoutes } from './routes/hq-enhanced.js';
import { hqProcurementRoutes } from './routes/hq-procurement.js';
import { hqProductMasterRoutes } from './routes/hq-product-master.js';
import { hqPricingRoutes } from './routes/hq-pricing.js';
import { hqRoyaltyRoutes } from './routes/hq-royalty.js';
import { hqComplianceRoutes } from './routes/hq-compliance.js';
import { hqAnalyticsRoutes } from './routes/hq-analytics.js';
import { discountRoutes } from './routes/discounts.js';
import { dailyClosingRoutes } from './routes/daily-closing.js';
import { hqHealthScoreRoutes } from './routes/hq-health-score.js';
import { hqFraudAlertsRoutes } from './routes/hq-fraud-alerts.js';
import { hqYieldIntelligenceRoutes } from './routes/hq-yield-intelligence.js';
import { hqReplenishmentRoutes } from './routes/hq-replenishment.js';
import { backupRoutes } from './routes/backup.js';
import { customerDisplayRoutes } from './routes/customerDisplay.js';
import { publicBillRoutes } from './routes/publicBill.js';
import { cronRoutes } from './routes/cron.js';
import { portalRoutes } from './routes/portal.js';
import { shiftRoutes } from './routes/shifts.js';
import { publicPreOrderRoutes, preOrderRoutes } from './routes/preOrders.js';
import { heldCartRoutes } from './routes/heldCarts.js';
import { mobileRoutes } from './mobile/index.js';

const fastify = Fastify({
  logger: true,
});


/** JWT_SECRET is mandatory in production — never fall back to a public string. */
function resolveJwtSecret(): string {
  const s = process.env.JWT_SECRET;
  if (s && s.length >= 16) return s;
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
    throw new Error('JWT_SECRET must be set (16+ chars) in production');
  }
  return 'local-dev-only-jwt-secret-do-not-use-in-prod';
}

async function build() {
  await fastify.register(cors, {
    // Dev server: allow local web apps only.
    origin: (origin: string | undefined, cb: (err: Error | null, allow: boolean | string) => void) => {
      if (!origin) return cb(null, true);
      try {
        const h = new URL(origin).hostname;
        return cb(null, h === 'localhost' || h === '127.0.0.1' || /^192\.168\./.test(h) ? origin : false);
      } catch {
        return cb(null, false);
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH', 'HEAD'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'Cache-Control', 'Pragma', 'If-Modified-Since', 'Expires'],
    exposedHeaders: ['Content-Type', 'Authorization', 'X-Customer-Total'],
  });

        // Register rate limiting with higher limits to prevent blocking legitimate requests
        await fastify.register(rateLimit as any, {
          // POS fires many parallel GETs (products, HQ master, etc.) + CORS OPTIONS.
          max: process.env.NODE_ENV === 'production' ? 2000 : 10000,
          timeWindow: '1 minute',
          skipOnError: true,
          // Skip health, auth bootstrap, and CORS preflight (OPTIONS must not burn the budget).
          allowList: ((request: any): boolean => {
            if ((request as any).method === 'OPTIONS') return true;
            const u = String((request as any).url || '').split('?')[0];
            return u === '/health' || u === '/';
          }) as any,
          addHeaders: {
            'x-ratelimit-limit': true,
            'x-ratelimit-remaining': true,
            'x-ratelimit-reset': true,
          },
        } as any);

  await fastify.register(jwt, {
    secret: resolveJwtSecret(),
  });

  // Register authenticate decorator
  fastify.decorate('authenticate', authenticate);

  // Health check
  fastify.get('/health', async () => {
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  fastify.get('/', async () => ({
    name: `${APP_NAME} API`,
    ok: true,
    docs: 'REST routes are under /api/v1/…',
    health: '/health',
  }));

  // Register routes
  await fastify.register(authRoutes, { prefix: '/api/v1/auth' });
  await fastify.register(productRoutes, { prefix: '/api/v1/products' });
  await fastify.register(customerRoutes, { prefix: '/api/v1/customers' });
  await fastify.register(saleRoutes, { prefix: '/api/v1/sales' });
  await fastify.register(scaleRoutes, { prefix: '/api/v1/scale' });
  await fastify.register(inventoryRoutes, { prefix: '/api/v1/inventory' });
  await fastify.register(poRoutes, { prefix: '/api/v1/po' });
  await fastify.register(deliveryRoutes, { prefix: '/api/v1/delivery' });
  await fastify.register(analyticsRoutes, { prefix: '/api/v1/analytics' });
  await fastify.register(syncRoutes, { prefix: '/api/v1/sync' });
  await fastify.register(reportRoutes, { prefix: '/api/v1/reports' });
  await fastify.register(itrRoutes, { prefix: '/api/v1/itr' });
  await fastify.register(storeRoutes, { prefix: '/api/v1/stores' });
  await fastify.register(franchiseHQRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(userRoutes, { prefix: '/api/v1/users' });
  
  // HQ Enhanced Routes
  await fastify.register(hqEnhancedRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqProcurementRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqProductMasterRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqPricingRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqRoyaltyRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqComplianceRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqAnalyticsRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqHealthScoreRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqFraudAlertsRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqYieldIntelligenceRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(hqReplenishmentRoutes, { prefix: '/api/v1/hq' });
  await fastify.register(discountRoutes, { prefix: '/api/v1' });
  await fastify.register(dailyClosingRoutes, { prefix: '/api/v1' });
  await fastify.register(shiftRoutes, { prefix: '/api/v1/shifts' });
  await fastify.register(heldCartRoutes, { prefix: '/api/v1/held-carts' });
  await fastify.register(preOrderRoutes, { prefix: '/api/v1/pre-orders' });
  await fastify.register(publicPreOrderRoutes, { prefix: '/api/v1/public' });
  await fastify.register(backupRoutes, { prefix: '/api/v1/backup' });
  await fastify.register(customerDisplayRoutes, { prefix: '/api/v1/customer-display' });
  await fastify.register(publicBillRoutes, { prefix: '/api/v1/public' });
  await fastify.register(portalRoutes, { prefix: '/api/v1/portal' });
  await fastify.register(cronRoutes);
  // K2 Chicken customer mobile app (additive; see src/mobile/README.md)
  await fastify.register(mobileRoutes, { prefix: '/api/v1/mobile' });

  return fastify;
}

async function start() {
  try {
    const app = await build();
    const port = Number(process.env.API_PORT) || 3001;
    await app.listen({ port, host: '0.0.0.0' });
    console.log(`🚀 API server running on http://localhost:${port}`);
  } catch (err: any) {
    console.error('Failed to start API server:', err);
    fastify.log.error(err);
    const port = Number(process.env.API_PORT) || 3001;
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use`);
    } else if (err.message?.includes('DATABASE_URL')) {
      console.error('Database connection error. Please check your DATABASE_URL in .env file');
    }
    process.exit(1);
  }
}

start();

