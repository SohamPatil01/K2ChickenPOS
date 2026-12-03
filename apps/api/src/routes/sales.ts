// @ts-nocheck
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma, PaymentMethod, Prisma } from '@azela-pos/db';
import { createSaleSchema, paySaleSchema, enrichSaleWithDeliveryFee, resolveSaleDeliveryFee, LOYALTY_POINT_VALUE, businessDateForNow, parseStoreDateRange, salesInDateRangeWhere, ymdInStoreTz, ymdDaysAgoInStoreTz, tallyPaymentsFromSales } from '@azela-pos/shared';
import { linkReferredByCode, linkReferredByPhone } from '../lib/referral.js';
import { awardSaleLoyaltyEarn, reverseSaleLoyaltyEarn } from '../lib/loyalty.js';
import { requireRole } from '../utils/auth.js';
import { getUser } from '../utils/auth.js';
import { quantitiesForInventoryDeduction, ensureInventoryDeductedForSale } from '../utils/saleItemLedger.js';
import {
  customerWithAreaInclude,
  enrichSaleCustomer,
  upsertCustomerArea,
} from '../utils/customerArea.js';
import { resolveSaleItemsForCreate } from '../utils/resolveSaleItemProduct.js';
import { generateSaleNo } from '../utils/saleNo.js';
import { applyPaymentsToSale } from '../services/applySalePayment.js';
import { alertService } from '../services/alertService.js';
import { buildDashboardAlerts, storeHourNow } from '../services/dashboardAlerts.js';
import { ensureDeliveryForSale } from '../services/ensureDeliveryForSale.js';
import { applyStoreCredit } from '../services/storeCredit.js';
import { canAccessCustomerStore, canAccessStoreResource } from '../utils/storeScope.js';
import {
  PROFILE_REWARD_PERCENT,
  redeemProfileReward,
} from '../lib/profileReward.js';
import { DAY_IN_REQUIRED, requireOpenShiftId } from '../services/shiftService.js';
import {
  asPreOrderClaimError,
  PreOrderClaimError,
  completePreOrderClaimForSale,
  extractPreOrderIdsFromSaleInput,
  lockAndVerifyPreOrdersForSale,
  releasePreOrdersOnSaleVoid,
} from '../services/preOrderClaim.js';

async function loadProductUnitTypes(productIds) {
  const ids = [...new Set((productIds || []).filter(Boolean))];
  if (ids.length === 0) return new Map();
  const rows = await prisma.product.findMany({
    where: { id: { in: ids } },
    select: { id: true, unitType: true },
  });
  return new Map(rows.map((r) => [r.id, r.unitType]));
}

/** CREDIT is a promise to pay — only non-credit amounts reduce the balance owed. */
function sumPaymentAmounts(paymentList: Array<{ method?: string; amount?: number }>) {
  let actual = 0;
  let credit = 0;
  for (const p of paymentList || []) {
    const amt = Number(p.amount) || 0;
    if (String(p.method || '').toUpperCase() === 'CREDIT') {
      credit += amt;
    } else {
      actual += amt;
    }
  }
  return { actual: Math.round(actual), credit: Math.round(credit) };
}

async function fetchSaleForPayResponse(saleId: string) {
  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    include: {
      items: { include: { product: true } },
      payments: true,
      customer: customerWithAreaInclude,
      createdBy: { select: { id: true, name: true } },
      store: { select: { id: true, name: true, type: true } },
      deliveryOrder: { select: { id: true, deliveryFee: true } },
      // Points actually credited for this bill (K2 Family tier rate), for the printed bill.
      loyaltyTransactions: { where: { type: 'EARN' }, select: { points: true } },
    },
  });
  if (!sale) return null;
  const { loyaltyTransactions, ...rest } = sale;
  const loyaltyEarned = loyaltyTransactions.reduce((sum, t) => sum + Math.max(0, t.points || 0), 0);
  // Only when points were really credited. Otherwise (walk-in, credit sale, not yet earned) the field
  // is left out and the printed bill behaves exactly as it always did.
  return { ...enrichSaleResponse(rest), ...(loyaltyEarned > 0 ? { loyaltyEarned } : {}) };
}

function enrichSaleResponse(sale: any) {
  return enrichSaleWithDeliveryFee(enrichSaleCustomer(sale));
}

/** Paid total including CREDIT (matches offline replay underpaid check). */
function salePaymentsTotal(sale: { payments?: Array<{ amount?: number }> }) {
  return Math.round(
    (sale.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0)
  );
}

/**
 * On clientSaleId hit / P2002 race: if the request includes payments and the
 * sale is still underpaid, apply them so a timeout retry completes checkout.
 */
async function resolveExistingSaleForCheckout(
  existing: any,
  payments: Array<{ method: string; amount: number; txnRef?: string | null }> | null | undefined,
  actorUserId: string,
  actorStoreId: string
) {
  if (!existing) return null;
  const list = Array.isArray(payments) ? payments : null;
  if (!list?.length) {
    return enrichSaleResponse(existing);
  }
  const paid = salePaymentsTotal(existing);
  const gt = Math.round(Number(existing.grandTotal) || 0);
  if (paid >= gt - 1 || existing.status === 'PAID') {
    return enrichSaleResponse(existing);
  }
  try {
    const paidSale = await applyPaymentsToSale({
      saleId: existing.id,
      payments: list,
      actorUserId,
      actorStoreId,
      skipInventorySync: true,
    });
    return enrichSaleResponse(paidSale);
  } catch (err: any) {
    // Already fully paid / idempotent race — return current row
    if (
      String(err?.message || '').toLowerCase().includes('exceeds') ||
      String(err?.message || '').toLowerCase().includes('not open')
    ) {
      const fresh = await prisma.sale.findUnique({
        where: { id: existing.id },
        include: {
          items: { include: { product: true } },
          payments: true,
          customer: customerWithAreaInclude,
        },
      });
      return enrichSaleResponse(fresh || existing);
    }
    throw err;
  }
}

function truthyQueryFlag(value: unknown) {
  const raw = String(value || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

const saleListItemSelect = {
  id: true,
  qtyKg: true,
  qtyPcs: true,
  rate: true,
  lineTotal: true,
  taxRate: true,
  taxAmount: true,
  productId: true,
  product: {
    select: {
      id: true,
      name: true,
      unitType: true,
      sku: true,
      plu: true,
    },
  },
} as const;

function saleListSelect(includeItems: boolean) {
  return {
    id: true,
    saleNo: true,
    status: true,
    subTotal: true,
    discountTotal: true,
    taxTotal: true,
    grandTotal: true,
    createdAt: true,
    updatedAt: true,
    storeId: true,
    customerId: true,
    createdByUserId: true,
    ...(includeItems
      ? { items: { select: saleListItemSelect } }
      : { _count: { select: { items: true } } }),
    customer: {
      select: {
        id: true,
        name: true,
        phone: true,
        area: true,
      },
    },
    payments: {
      select: {
        id: true,
        method: true,
        amount: true,
        txnRef: true,
      },
    },
    store: {
      select: {
        id: true,
        name: true,
        type: true,
      },
    },
    createdBy: {
      select: {
        id: true,
        name: true,
      },
    },
    deliveryOrder: {
      select: { id: true, deliveryFee: true },
    },
  };
}

function withSaleItemCount(sale: any) {
  const itemCount =
    sale.itemCount ??
    sale._count?.items ??
    (Array.isArray(sale.items) ? sale.items.length : 0);
  const { _count, ...rest } = sale;
  return {
    ...rest,
    items: Array.isArray(sale.items) ? sale.items : [],
    itemCount,
  };
}

export async function saleRoutes(fastify: FastifyInstance) {

  // Get sales list
  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request: any, reply: FastifyReply) => {
    try {
      const limit = Math.min(Math.max(parseInt((request.query as any).limit || '50', 10) || 50, 1), 500);
      const status = (request.query as any).status;
      const startDate = (request.query as any).startDate;
      const endDate = (request.query as any).endDate;
      const businessDayStart = (request.query as any).businessDayStart;
      const businessDayEnd = (request.query as any).businessDayEnd;
      const paymentMethod = (request.query as any).paymentMethod;
      const includeItems = truthyQueryFlag((request.query as any).includeItems);

      const authUser = getUser(request) as any;
      const storeId: string = authUser.storeId;
      const userId: string = authUser.userId;
      const userRole: string = authUser.role;
      let storeIds: string[] = [];

      if (!storeId) {
        reply.code(400).send({ error: 'Store ID is required' });
        return;
      }

      // Get user's store to check if owner
      const userStore = await prisma.store.findUnique({
        where: { id: storeId },
        select: { id: true, name: true, type: true, parentOwnerStoreId: true }
      });

      if (!userStore) {
        reply.code(404).send({ error: 'Store not found' });
        return;
      }

      // For OWNER role, get sales from all franchise stores + owner store
      storeIds = [storeId];
      if (userRole === 'OWNER' && userStore.type === 'OWNER') {
        // Get all franchise stores under this owner
        const franchises = await prisma.store.findMany({
          where: {
            type: 'FRANCHISE',
            parentOwnerStoreId: storeId,
          },
          select: { id: true },
        });
        storeIds = [storeId, ...franchises.map(f => f.id)];
      }

      const where: any = {
        storeId: userRole === 'OWNER' && userStore.type === 'OWNER'
          ? { in: storeIds }
          : storeId
      };

      if (status) {
        where.status = status;
      }
      if (paymentMethod) {
        where.payments = { some: { method: String(paymentMethod).toUpperCase() } };
      }
      if (startDate || endDate) {
        const parsed = parseStoreDateRange(
          startDate ? String(startDate) : undefined,
          endDate ? String(endDate) : undefined
        );
        if (parsed) {
          Object.assign(where, salesInDateRangeWhere(parsed.gte, parsed.lte));
        } else if (startDate || endDate) {
          const parseBound = (value: string, endOfDay: boolean) => {
            if (value.includes('T')) {
              return new Date(value);
            }
            return new Date(value + (endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30'));
          };

          where.createdAt = {};
          if (startDate) {
            where.createdAt.gte = parseBound(String(startDate), false);
          }
          if (endDate) {
            where.createdAt.lte = parseBound(String(endDate), true);
          }
        }
      }

      const sales = await prisma.sale.findMany({
        where,
        select: saleListSelect(includeItems),
        orderBy: { createdAt: 'desc' },
        take: limit,
      });

      return sales.map((sale) => withSaleItemCount(enrichSaleResponse(sale)));
    } catch (error: any) {
      console.error('Failed to get sales:', error);
      reply.code(500).send({
        error: 'Failed to get sales',
        details: error.message
      });
    }
  });

  // Dashboard summary
  fastify.get('/dashboard', { preHandler: [fastify.authenticate] }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = getUser(request as any);
      let storeId = user?.storeId || '';
      let userRole = (user as any).role || '';

      if (!storeId) {
        reply.code(400).send({ error: 'Store ID is required' });
        return;
      }

      // Verify store exists
      const store = await prisma.store.findUnique({
        where: { id: storeId },
        select: { id: true, name: true, type: true, parentOwnerStoreId: true }
      });
      if (!store) {
        reply.code(404).send({ error: 'Store not found' });
        return;
      }

      // For OWNER role, get sales from all franchise stores + owner store
      let storeIds: string[] = [storeId];
      if (userRole === 'OWNER' && store.type === 'OWNER') {
        const franchises = await prisma.store.findMany({
          where: {
            type: 'FRANCHISE',
            parentOwnerStoreId: storeId,
          },
          select: { id: true },
        });
        storeIds = [storeId, ...franchises.map(f => f.id)];
        console.log('[Sales Dashboard] Owner accessing sales from stores:', storeIds);
      }

      // Use store calendar day (IST) for "today" — matches daily closing & reports.
      const todayStr = ymdInStoreTz();
      const yesterdayStr = ymdDaysAgoInStoreTz(1);
      const lastWeekStr = ymdDaysAgoInStoreTz(7);
      const todayBounds = parseStoreDateRange(todayStr, todayStr)!;
      const yesterdayBounds = parseStoreDateRange(yesterdayStr, yesterdayStr)!;
      const lastWeekBounds = parseStoreDateRange(lastWeekStr, lastWeekStr)!;
      const monthStartYmd = `${todayStr.slice(0, 8)}01`;
      const monthBounds = parseStoreDateRange(monthStartYmd, todayStr)!;
      const storeScope =
        userRole === 'OWNER' && store.type === 'OWNER' ? { in: storeIds } : storeId;

      const paidBase = { storeId: storeScope, status: 'PAID' as const };
      const todayWhere = { ...paidBase, ...salesInDateRangeWhere(todayBounds.gte, todayBounds.lte) };
      const yesterdayWhere = { ...paidBase, ...salesInDateRangeWhere(yesterdayBounds.gte, yesterdayBounds.lte) };
      const lastWeekWhere = { ...paidBase, ...salesInDateRangeWhere(lastWeekBounds.gte, lastWeekBounds.lte) };
      const monthWhere = { ...paidBase, ...salesInDateRangeWhere(monthBounds.gte, monthBounds.lte) };

      const [
        todayAgg,
        yesterdayAgg,
        lastWeekAgg,
        monthAgg,
        todaySalesLite,
        todayProductRows,
        todayStockRows,
        recentSales,
      ] = await Promise.all([
        prisma.sale.aggregate({
          where: todayWhere,
          _sum: { grandTotal: true },
          _count: { _all: true },
        }),
        prisma.sale.aggregate({
          where: yesterdayWhere,
          _sum: { grandTotal: true },
          _count: { _all: true },
        }),
        prisma.sale.aggregate({
          where: lastWeekWhere,
          _sum: { grandTotal: true },
          _count: { _all: true },
        }),
        prisma.sale.aggregate({
          where: monthWhere,
          _sum: { grandTotal: true },
          _count: { _all: true },
        }),
        // Payments only (for mix) — avoid hydrating every line item
        prisma.sale.findMany({
          where: todayWhere,
          select: {
            grandTotal: true,
            payments: { select: { method: true, amount: true } },
          },
        }),
        // Top products + weight via one grouped query
        prisma.$queryRaw<
          Array<{ productId: string; name: string; qty: number; revenue: number }>
        >`
          SELECT
            si."productId" AS "productId",
            COALESCE(p.name, 'Unknown') AS name,
            COALESCE(SUM(COALESCE(si."qtyKg", 0) + COALESCE(si."qtyPcs", 0)), 0)::float AS qty,
            COALESCE(SUM(si."lineTotal"), 0)::float AS revenue
          FROM "SaleItem" si
          INNER JOIN "Sale" s ON s.id = si."saleId"
          LEFT JOIN "Product" p ON p.id = si."productId"
          WHERE s."storeId" IN (${Prisma.join(storeIds)})
            AND s.status = 'PAID'
            AND (
              (s."businessDate" >= ${todayBounds.gte} AND s."businessDate" <= ${todayBounds.lte})
              OR (s."businessDate" IS NULL AND s."createdAt" >= ${todayBounds.gte} AND s."createdAt" <= ${todayBounds.lte})
            )
          GROUP BY si."productId", p.name
          ORDER BY revenue DESC
          LIMIT 5
        `,
        // Today's stock movement (replaces dumping full ledger on the dashboard)
        prisma.$queryRaw<Array<{ received: number; sold: number }>>`
          SELECT
            COALESCE(SUM(
              CASE WHEN type = 'IN' AND reason = 'RECEIVE'
                THEN COALESCE("qtyKg", 0) + COALESCE("qtyPcs", 0) ELSE 0 END
            ), 0)::float AS received,
            COALESCE(SUM(
              CASE WHEN type = 'OUT' AND reason = 'SALE'
                THEN COALESCE("qtyKg", 0) + COALESCE("qtyPcs", 0) ELSE 0 END
            ), 0)::float AS sold
          FROM "InventoryLedger"
          WHERE "storeId" IN (${Prisma.join(storeIds)})
            AND "createdAt" >= ${todayBounds.gte}
            AND "createdAt" <= ${todayBounds.lte}
        `,
        prisma.sale.findMany({
          where: { storeId: storeScope },
          select: {
            id: true,
            saleNo: true,
            grandTotal: true,
            status: true,
            createdAt: true,
            customer: { select: { name: true } },
            _count: { select: { items: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
        }),
      ]);

      const round3 = (n: number) => Math.round(n * 1000) / 1000;
      const todayRevenue = round3(todayAgg._sum.grandTotal || 0);
      const todayCount = todayAgg._count._all || 0;
      const todayAvgBill = todayCount > 0 ? round3(todayRevenue / todayCount) : 0;
      const monthRevenue = round3(monthAgg._sum.grandTotal || 0);
      const monthCount = monthAgg._count._all || 0;
      const yesterdayRevenue = round3(yesterdayAgg._sum.grandTotal || 0);
      const yesterdayCount = yesterdayAgg._count._all || 0;
      const lastWeekRevenue = round3(lastWeekAgg._sum.grandTotal || 0);
      const lastWeekCount = lastWeekAgg._count._all || 0;

      const tallied = tallyPaymentsFromSales(todaySalesLite as any);
      const todayWeight = (todayProductRows || []).reduce((s, row) => s + (Number(row.qty) || 0), 0);
      const stockRow = todayStockRows?.[0];
      const receivedStock = Number(stockRow?.received) || 0;
      const soldStock = Number(stockRow?.sold) || 0;

      // Stock (shared with the Alerts page) and yesterday up to this same clock time.
      const [stockSummary, sameTimeYesterdayAgg] = await Promise.all([
        alertService.stockBalances(storeId),
        prisma.sale.aggregate({
          where: {
            ...yesterdayWhere,
            createdAt: { lte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
          },
          _sum: { grandTotal: true },
          _count: { _all: true },
        }),
      ]);

      const topProducts = (todayProductRows || []).map((row) => ({
        productId: row.productId,
        productName: row.name,
        qtySold: Number(row.qty) || 0,
        revenue: Number(row.revenue) || 0,
      }));

      const dashboardAlerts = buildDashboardAlerts({
        today: { revenue: todayRevenue, count: todayCount },
        sameTimeYesterday: {
          revenue: round3(sameTimeYesterdayAgg._sum.grandTotal || 0),
          count: sameTimeYesterdayAgg._count._all || 0,
        },
        payments: { cash: tallied.cash, total: tallied.total },
        stock: { negativeProducts: stockSummary.negative.length },
        hourIst: storeHourNow(),
      });

      return {
        today: {
          revenue: todayRevenue,
          count: todayCount,
          avgBill: todayAvgBill,
        },
        yesterday: {
          revenue: yesterdayRevenue,
          count: yesterdayCount,
        },
        lastWeek: {
          revenue: lastWeekRevenue,
          count: lastWeekCount,
        },
        month: {
          revenue: monthRevenue,
          count: monthCount,
        },
        todaySales: {
          count: todayCount,
          revenue: todayRevenue,
          weightKg: todayWeight,
        },
        todayStock: {
          openingStock: 0,
          receivedStock,
          soldStock,
          currentStock: 0,
        },
        alerts: dashboardAlerts,
        paymentBreakdown: {
          cash: tallied.cash,
          upi: tallied.upi,
          card: tallied.card,
          other: tallied.other + tallied.credit,
          total: tallied.total,
        },
        topProducts,
        recentSales: recentSales.map((s) => ({
          id: s.id,
          saleNo: s.saleNo,
          grandTotal: s.grandTotal,
          status: s.status,
          createdAt: s.createdAt,
          customerName: s.customer?.name || 'Walk-in',
          itemCount: s._count?.items ?? 0,
        })),
      };
    } catch (error: any) {
      console.error('Dashboard error:', error);
      reply.code(500).send({
        error: 'Failed to load dashboard',
        details: error.message
      });
    }
  });

  fastify.get('/:id', { preHandler: [fastify.authenticate] }, async (request: any, reply: FastifyReply) => {
    try {
      const { id } = request.params as { id: string };
      // Never treat static route names as sale ids (belt-and-suspenders).
      if (!id || id === 'dashboard') {
        reply.code(404).send({ error: 'Sale not found' });
        return;
      }
      const authUser = getUser(request) as any;
      const storeId = authUser?.storeId;
      if (!storeId) {
        reply.code(400).send({ error: 'Store ID is required' });
        return;
      }

      const sale = await fetchSaleForPayResponse(id);
      if (!sale || !(await canAccessStoreResource(storeId, authUser.role, sale.storeId))) {
        reply.code(404).send({ error: 'Sale not found' });
        return;
      }

      return withSaleItemCount(sale);
    } catch (error: any) {
      console.error('Failed to get sale:', error);
      reply.code(500).send({
        error: 'Failed to get sale',
        details: error.message,
      });
    }
  });

  // Save a one-tap rating submitted from the paired customer display.
  // AuditLog keeps this additive and idempotent without requiring a schema
  // migration; the sale remains the source of truth for the checkout.
  fastify.post('/:id/feedback', { preHandler: [fastify.authenticate] }, async (request: any, reply: FastifyReply) => {
    try {
      const { id } = request.params as { id: string };
      const rating = Number((request.body as any)?.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        reply.code(400).send({ error: 'Rating must be an integer from 1 to 5' });
        return;
      }

      const user = getUser(request) as any;
      const sale = await prisma.sale.findUnique({
        where: { id },
        select: { id: true, saleNo: true, storeId: true, status: true },
      });
      if (!sale || !(await canAccessStoreResource(user.storeId, user.role, sale.storeId))) {
        reply.code(404).send({ error: 'Sale not found' });
        return;
      }
      if (sale.status !== 'PAID') {
        reply.code(400).send({ error: 'Feedback is available after payment' });
        return;
      }

      const existing = await prisma.auditLog.findFirst({
        where: { action: 'CUSTOMER_FEEDBACK', entityType: 'Sale', entityId: id },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        return { success: true, rating: (existing.metaJson as any)?.rating ?? rating };
      }

      await prisma.auditLog.create({
        data: {
          storeId: sale.storeId,
          actorUserId: user.userId,
          action: 'CUSTOMER_FEEDBACK',
          entityType: 'Sale',
          entityId: id,
          metaJson: {
            rating,
            source: String((request.body as any)?.source || 'customer_display'),
            saleNo: sale.saleNo,
          },
        },
      });
      return { success: true, rating };
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const existing = await prisma.auditLog.findFirst({
          where: { action: 'CUSTOMER_FEEDBACK', entityType: 'Sale', entityId: (request.params as any).id },
          orderBy: { createdAt: 'desc' },
        });
        if (existing) {
          return {
            success: true,
            rating: (existing.metaJson as any)?.rating ?? Number((request.body as any)?.rating),
          };
        }
      }
      console.error('[Sales] Failed to save customer feedback:', error);
      reply.code(500).send({ error: 'Failed to save customer feedback' });
    }
  });

  fastify.post('/', { preHandler: [fastify.authenticate] }, async (request: any, reply: FastifyReply) => {
    try {
      const data = createSaleSchema.parse(request.body as any);
      const user = getUser(request);
      const storeId = (user as any).storeId;
      const userId = (user as any).userId;

      if (!storeId) {
        reply.code(400).send({ error: 'Store ID is required' });
        return;
      }

      if (!userId) {
        reply.code(400).send({ error: 'User ID is required' });
        return;
      }

      // Parallel: Day In gate + store lookup (was sequential and added a full RTT)
      const [openShiftId, store] = await Promise.all([
        requireOpenShiftId(storeId),
        prisma.store.findUnique({
          where: { id: storeId },
          select: { id: true, name: true, type: true, parentOwnerStoreId: true },
        }),
      ]);

      if (!openShiftId) {
        reply.code(403).send({
          error: 'Day In required before billing',
          code: DAY_IN_REQUIRED,
        });
        return;
      }

      if (!store) {
        reply.code(404).send({ error: 'Store not found' });
        return;
      }

      const ownerStoreId =
        store.type === 'OWNER' ? store.id : store.parentOwnerStoreId;
      if (!ownerStoreId) {
        reply.code(400).send({ error: 'Owner store is not configured for this location' });
        return;
      }

      // Fast indexed idempotency (Sale.offlineIdempotencyKey) — not a JSON AuditLog scan.
      const clientSaleId = (data as any).clientSaleId
        ? String((data as any).clientSaleId).trim().slice(0, 64)
        : null;

      if (clientSaleId) {
        const existingByKey = await prisma.sale.findUnique({
          where: {
            storeId_offlineIdempotencyKey: {
              storeId,
              offlineIdempotencyKey: clientSaleId,
            },
          },
          include: {
            items: { include: { product: true } },
            payments: true,
            customer: customerWithAreaInclude,
          },
        });
        if (existingByKey) {
          const checkoutPaymentsReplay = Array.isArray((data as any).payments)
            ? (data as any).payments
            : null;
          return resolveExistingSaleForCheckout(
            existingByKey,
            checkoutPaymentsReplay,
            userId,
            storeId
          );
        }
      }

      const checkoutPaymentsEarly = Array.isArray((data as any).payments)
        ? (data as any).payments
        : null;
      const preOrderIds = extractPreOrderIdsFromSaleInput(data as any);

      // Parallel prep: line resolve + saleNo + franchise config + attached customer
      const [resolvedItems, saleNo, config, attachedCustomer] = await Promise.all([
        resolveSaleItemsForCreate(prisma, data.items, ownerStoreId),
        generateSaleNo(prisma, storeId),
        store.type === 'FRANCHISE'
          ? prisma.franchiseConfig.findUnique({ where: { franchiseStoreId: storeId } })
          : Promise.resolve(null),
        data.customerId
          ? prisma.customer.findUnique({
              where: { id: data.customerId },
              select: {
                id: true,
                storeId: true,
                phone: true,
                loyaltyPoints: true,
                storeCredit: true,
                profileRewardStatus: true,
              },
            })
          : Promise.resolve(null),
      ]);
      const { items: saleItems, unitTypeByProductId: unitMapCreate } = resolvedItems;

      // Get or create customer
      let customerId = data.customerId;
      if (customerId) {
        if (
          !attachedCustomer ||
          !(await canAccessCustomerStore(storeId, user.role, attachedCustomer.storeId))
        ) {
          reply.code(400).send({ error: 'Customer is not available in this store' });
          return;
        }
        if (
          data.customerPhone &&
          String(data.customerPhone).replace(/\D/g, '') !==
            String(attachedCustomer.phone).replace(/\D/g, '')
        ) {
          reply.code(400).send({ error: 'Customer phone does not match the selected customer' });
          return;
        }
      }
      if (!customerId && data.customerPhone) {
        const customer = await prisma.customer.upsert({
          where: {
            storeId_phone: {
              storeId,
              phone: data.customerPhone,
            },
          },
          update: {
            name: data.customerName || undefined,
            ...(data.customerArea !== undefined
              ? { area: String(data.customerArea || '').trim() || null }
              : {}),
          },
          create: {
            storeId,
            phone: data.customerPhone,
            name: data.customerName || 'Customer',
            ...(data.customerArea !== undefined
              ? { area: String(data.customerArea || '').trim() || null }
              : {}),
          },
        });
        customerId = customer.id;
        if (data.customerArea !== undefined) {
          await upsertCustomerArea(prisma, customer.id, data.customerArea);
        }
      } else if (customerId && data.customerArea !== undefined) {
        await upsertCustomerArea(prisma, customerId, data.customerArea);
      }

      // Referral linking is non-critical — don't hold Pay on it.
      if (customerId && (data.referredByPhone || data.referredByCode)) {
        void (async () => {
          try {
            if (data.referredByPhone) {
              await linkReferredByPhone(prisma, customerId!, data.referredByPhone);
            }
            if (data.referredByCode) {
              await linkReferredByCode(prisma, customerId!, data.referredByCode);
            }
          } catch (refErr) {
            console.warn('[Sales] referral link failed (non-critical):', refErr);
          }
        })();
      }

      // Calculate totals
      let subTotal = 0;
      let taxTotal = 0;

      for (const item of saleItems) {
        const lineTotal = (item.qtyKg || item.qtyPcs || 0) * item.rate;
        subTotal += lineTotal;
        taxTotal += lineTotal * (item.taxRate / 100);
      }

      // Round to 2 decimal places to avoid floating point precision issues
      subTotal = Math.round(subTotal * 100) / 100;
      taxTotal = Math.round(taxTotal * 100) / 100;
      const deliveryFee = Math.max(0, data.deliveryFee ?? 0);

      // Coupons are applied on the client (discountTotal already in the payload).
      // Server only records couponCode on the audit log — never mutates discount here,
      // or inline payments would no longer match the payable total.

      // Check discount limit and lock status
      if (config?.isDiscountLocked) {
        reply.code(403).send({
          error: 'Discount limits are locked by HQ. Discount overrides are not allowed.',
          locked: true,
        });
        return;
      }

      const allowedDiscountPercent = config?.allowedDiscountPercent || 10.0;
      const maxAllowedDiscount =
        Math.round(((subTotal * allowedDiscountPercent) / 100) * 100) / 100;
      const discountPercent = subTotal > 0 ? (data.discountTotal / subTotal) * 100 : 0;
      const requestedProfileReward =
        Boolean((data as any).profileRewardApplied) ||
        (data as any).discountSource === 'profile_reward';

      // Profile 10% is a system reward — never send the cashier through
      // manager-approval. Rounding used to push 10.00% just over the franchise
      // cap and stall every other bill (HTTP 202 + discount-approvals redirect).
      const skipLimitForProfileReward = requestedProfileReward && customerId;

      // If discount exceeds limit, require override approval
      if (!skipLimitForProfileReward && data.discountTotal > maxAllowedDiscount) {
        // Atomically lock pre-orders (if any), create the OPEN sale, deduct stock, and record the override.
        const { sale, override } = await prisma.$transaction(async (tx) => {
          await lockAndVerifyPreOrdersForSale(tx as any, { preOrderIds, storeId });

          const created = await tx.sale.create({
            data: {
              storeId,
              saleNo,
              customerId,
              status: 'OPEN',
              businessDate: businessDateForNow(),
              subTotal,
              discountTotal: 0, // Start with 0, will be updated after approval
              taxTotal,
              grandTotal: Math.round(subTotal + taxTotal + deliveryFee),
              createdByUserId: userId,
              shiftId: openShiftId,
              ...(clientSaleId ? { offlineIdempotencyKey: clientSaleId } : {}),
              items: {
                create: saleItems.map((item: any) => {
                  const qty = item.qtyKg || item.qtyPcs || 0;
                  const lineTotal = Math.round(qty * item.rate * 100) / 100;
                  const taxAmount = Math.round(lineTotal * (item.taxRate / 100) * 100) / 100;
                  return {
                    productId: item.productId,
                    qtyKg: item.qtyKg,
                    qtyPcs: item.qtyPcs,
                    rate: item.rate,
                    lineTotal,
                    taxRate: item.taxRate,
                    taxAmount,
                    metaJson: item.metaJson,
                  };
                }),
              },
            },
            include: {
              items: true,
            },
          });

          await completePreOrderClaimForSale(tx as any, {
            preOrderIds,
            saleId: created.id,
            saleNo: created.saleNo,
            actorUserId: userId,
          });

          // Deduct inventory for OPEN orders (even when discount override is required)
          await ensureInventoryDeductedForSale(
            tx,
            created.id,
            storeId,
            created.items,
            unitMapCreate
          );

          const createdOverride = await tx.discountOverride.create({
            data: {
              saleId: created.id,
              storeId,
              requestedBy: userId,
              originalDiscount: 0,
              overrideDiscount: data.discountTotal,
              reason: `Discount of ${discountPercent.toFixed(2)}% exceeds allowed limit of ${allowedDiscountPercent}%`,
              status: 'PENDING',
            },
          });

          return { sale: created, override: createdOverride };
        });

        // Create audit log
        await prisma.auditLog.create({
          data: {
            storeId,
            actorUserId: userId,
            action: 'DISCOUNT_OVERRIDE_REQUESTED',
            entityType: 'Sale',
            entityId: sale.id,
            metaJson: {
              originalDiscount: 0,
              overrideDiscount: data.discountTotal,
              discountPercent,
              allowedDiscountPercent,
              saleNo,
              ...(clientSaleId ? { clientSaleId } : {}),
            },
          },
        });

        reply.code(202).send({
          sale,
          override,
          requiresApproval: true,
          message: `Discount of ${discountPercent.toFixed(2)}% exceeds the allowed limit of ${allowedDiscountPercent}%. Manager approval required.`,
        });
        return;
      }

      // Base payable before loyalty redemption (rounded to match the frontend).
      const baseGrandTotal = Math.round((subTotal + taxTotal - data.discountTotal + deliveryFee) * 100) / 100;
      const roundedBaseGrandTotal = Math.round(baseGrandTotal);

      // Loyalty redemption at checkout (1 point = ₹LOYALTY_POINT_VALUE). Only when
      // a customer is attached; cap to their live balance and to the bill so the
      // payable can never go below zero. This mirrors the cart store calculation.
      let loyaltyPointsToRedeem = 0;
      let loyaltyRedeemValue = 0;
      const requestedRedeem = Math.max(0, Math.floor((data as any).loyaltyPointsRedeemed || 0));
      if (requestedRedeem > 0 && customerId) {
        // Reuse the attached-customer row when we already loaded it in prep.
        let available = 0;
        if (attachedCustomer && attachedCustomer.id === customerId) {
          available = Math.floor((attachedCustomer as any).loyaltyPoints || 0);
        } else {
          const redeemCustomer = await prisma.customer.findUnique({
            where: { id: customerId },
            select: { loyaltyPoints: true },
          });
          available = Math.floor(redeemCustomer?.loyaltyPoints || 0);
        }
        const maxByBill = Math.floor(roundedBaseGrandTotal / LOYALTY_POINT_VALUE);
        loyaltyPointsToRedeem = Math.max(0, Math.min(requestedRedeem, available, maxByBill));
        loyaltyRedeemValue = loyaltyPointsToRedeem * LOYALTY_POINT_VALUE;
      }

      // Store credit (surplus / prepaid) — after loyalty, before payable.
      let storeCreditToApply = 0;
      if (customerId) {
        const availableCredit = Math.round(
          attachedCustomer && attachedCustomer.id === customerId
            ? Number((attachedCustomer as any).storeCredit) || 0
            : (
                await prisma.customer.findUnique({
                  where: { id: customerId },
                  select: { storeCredit: true },
                })
              )?.storeCredit || 0
        );
        const afterLoyalty = Math.max(0, roundedBaseGrandTotal - loyaltyRedeemValue);
        const requestedCredit =
          (data as any).storeCreditToApply !== undefined &&
          (data as any).storeCreditToApply !== null
            ? Math.max(0, Math.round(Number((data as any).storeCreditToApply) || 0))
            : availableCredit; // auto-apply all available when omitted
        storeCreditToApply = Math.max(
          0,
          Math.min(requestedCredit, availableCredit, afterLoyalty)
        );
      }

      const grandTotal = baseGrandTotal - loyaltyRedeemValue - storeCreditToApply;
      const roundedGrandTotal = roundedBaseGrandTotal - loyaltyRedeemValue - storeCreditToApply;

      if (requestedProfileReward) {
        if (!customerId) {
          reply.code(400).send({ error: 'Profile reward needs an attached customer' });
          return;
        }
        // A client can send discountSource: 'profile_reward' with any 10%-shaped
        // discount regardless of whether this customer actually earned/still has
        // the reward — verify eligibility server-side, not just the discount math.
        let profileRewardStatus: string | null | undefined =
          attachedCustomer && attachedCustomer.id === customerId
            ? (attachedCustomer as any).profileRewardStatus
            : undefined;
        if (profileRewardStatus === undefined) {
          const rewardCustomer = await prisma.customer.findUnique({
            where: { id: customerId },
            select: { profileRewardStatus: true },
          });
          profileRewardStatus = rewardCustomer?.profileRewardStatus;
        }
        if (profileRewardStatus !== 'PENDING') {
          reply.code(400).send({ error: 'Profile reward is not available for this customer' });
          return;
        }
        const expectedDiscount =
          Math.floor(((subTotal * PROFILE_REWARD_PERCENT) / 100) * 100) / 100;
        const actualDiscount = Math.round((Number(data.discountTotal) || 0) * 100) / 100;
        if (Math.abs(expectedDiscount - actualDiscount) > 0.05) {
          reply.code(400).send({ error: 'Profile reward discount must be exactly 10% of subtotal' });
          return;
        }
      }

      // Light duplicate guard when no clientSaleId (indexed key covers normal Quick Pay retries)
      if (!clientSaleId && preOrderIds.length === 0) {
        const fiveSecondsAgo = new Date(Date.now() - 5000);
        const recentDuplicate = await prisma.sale.findFirst({
          where: {
            storeId,
            createdByUserId: userId,
            grandTotal: roundedGrandTotal,
            status: 'OPEN',
            createdAt: { gte: fiveSecondsAgo },
          },
          select: { id: true },
        });
        if (recentDuplicate) {
          const existing = await prisma.sale.findUnique({
            where: { id: recentDuplicate.id },
            include: {
              items: true,
              payments: true,
              customer: customerWithAreaInclude,
            },
          });
          if (existing) {
            await ensureInventoryDeductedForSale(
              prisma,
              existing.id,
              storeId,
              existing.items,
              unitMapCreate
            );
            return enrichSaleResponse(existing);
          }
        }
      }

      // Create sale, claim any pre-orders, and sync inventory atomically
      let sale;
      try {
        sale = await prisma.$transaction(async (tx) => {
        await lockAndVerifyPreOrdersForSale(tx as any, { preOrderIds, storeId });

        const created = await tx.sale.create({
          data: {
            storeId,
            saleNo,
            customerId,
            status: 'OPEN',
            businessDate: businessDateForNow(),
            subTotal,
            discountTotal: data.discountTotal,
            taxTotal,
            grandTotal: roundedGrandTotal,
            createdByUserId: userId,
            shiftId: openShiftId,
            ...(clientSaleId ? { offlineIdempotencyKey: clientSaleId } : {}),
            items: {
              create: saleItems.map((item: any) => {
                const qty = item.qtyKg || item.qtyPcs || 0;
                const lineTotal = Math.round(qty * item.rate * 100) / 100;
                const taxAmount = Math.round(lineTotal * (item.taxRate / 100) * 100) / 100;
                return {
                  productId: item.productId,
                  qtyKg: item.qtyKg,
                  qtyPcs: item.qtyPcs,
                  rate: item.rate,
                  lineTotal,
                  taxRate: item.taxRate,
                  taxAmount,
                  metaJson: item.metaJson,
                };
              }),
            },
          },
          include: {
            items: true,
            customer: customerWithAreaInclude,
          },
        });

        await completePreOrderClaimForSale(tx as any, {
          preOrderIds,
          saleId: created.id,
          saleNo: created.saleNo,
          actorUserId: userId,
        });

        await ensureInventoryDeductedForSale(
          tx,
          created.id,
          storeId,
          created.items,
          unitMapCreate
        );

        // Deduct redeemed loyalty points atomically with the sale, and record a
        // REDEEM transaction tied to this sale (so it shows in loyalty history and
        // can be restored if the sale is later voided).
        if (loyaltyPointsToRedeem > 0 && customerId) {
          const redeemCur = await tx.customer.findUnique({
            where: { id: customerId },
            select: { loyaltyPoints: true },
          });
          const curPoints = Math.floor(redeemCur?.loyaltyPoints || 0);
          const applied = Math.max(0, Math.min(loyaltyPointsToRedeem, curPoints));
          if (applied > 0) {
            const newBalance = curPoints - applied;
            await tx.customer.update({
              where: { id: customerId },
              data: { loyaltyPoints: newBalance },
            });
            await tx.loyaltyTransaction.create({
              data: {
                customerId,
                storeId,
                type: 'REDEEM',
                points: -applied,
                balance: newBalance,
                description: `Redeemed ${applied} points on ${saleNo}`,
                saleId: created.id,
                createdBy: userId,
              },
            });
          }
        }

        if (requestedProfileReward && customerId) {
          await redeemProfileReward(tx, customerId);
        }

        if (storeCreditToApply > 0 && customerId) {
          await applyStoreCredit(tx, {
            customerId,
            storeId,
            amount: storeCreditToApply,
            saleId: created.id,
            description: `Applied ₹${storeCreditToApply} store credit on ${saleNo}`,
            actorUserId: userId,
          });
        }

        return created;
      });
      } catch (txErr: any) {
        // Concurrent Pay retry: unique (storeId, offlineIdempotencyKey) — return the winner
        if (clientSaleId && txErr?.code === 'P2002') {
          const raced = await prisma.sale.findUnique({
            where: {
              storeId_offlineIdempotencyKey: {
                storeId,
                offlineIdempotencyKey: clientSaleId,
              },
            },
            include: {
              items: { include: { product: true } },
              payments: true,
              customer: customerWithAreaInclude,
            },
          });
          if (raced) {
            return resolveExistingSaleForCheckout(
              raced,
              checkoutPaymentsEarly,
              userId,
              storeId
            );
          }
        }
        throw txErr;
      }

      // Create audit log (also records clientSaleId + coupon for support)
      const couponCode = String((data as any).couponCode || '')
        .trim()
        .toUpperCase()
        .slice(0, 32);
      void prisma.auditLog
        .create({
          data: {
            storeId,
            actorUserId: userId,
            action: 'SALE_CREATED',
            entityType: 'Sale',
            entityId: sale.id,
            metaJson: {
              saleNo,
              grandTotal,
              ...(clientSaleId ? { clientSaleId } : {}),
              ...(couponCode ? { couponCode } : {}),
            },
          },
        })
        .catch((err) => console.warn('[Sales] Audit log failed (non-critical):', err));

      const checkoutPayments = checkoutPaymentsEarly;
      let finalSale = sale;
      if (checkoutPayments?.length) {
        finalSale = await applyPaymentsToSale({
          saleId: sale.id,
          payments: checkoutPayments,
          actorUserId: userId,
          actorStoreId: storeId,
          skipInventorySync: true,
          skipDiscountOverrideCheck: true,
          existingSale: {
            id: sale.id,
            status: sale.status,
            grandTotal: sale.grandTotal,
            storeId: sale.storeId,
            // Without these, applyPaymentsToSale skips EARN (pay-at-create path).
            customerId: sale.customerId,
            saleNo: sale.saleNo,
            items: sale.items,
            payments: [],
          },
        });
      }

      const fulfillmentType = String((data as any).fulfillmentType || '').toUpperCase();
      if (fulfillmentType === 'DELIVERY' && finalSale?.customerId) {
        // Don't hold the Pay response on delivery row creation.
        void ensureDeliveryForSale({
          saleId: finalSale.id,
          deliveryFee: Number((data as any).deliveryFee) || 0,
          actorUserId: userId,
          type: 'DELIVERY',
        }).catch((delErr) =>
          console.warn('[Sales] ensureDeliveryForSale failed (non-blocking):', delErr)
        );
      }

      return enrichSaleResponse(finalSale);
    } catch (error: any) {
      const claimErr = asPreOrderClaimError(error, preOrderIds);
      if (claimErr) {
        reply.code(claimErr.statusCode).send({
          error: claimErr.message,
          code: claimErr.code,
          preOrderIds: claimErr.preOrderIds,
          existingSaleId: claimErr.existingSaleId,
          existingSaleNo: claimErr.existingSaleNo,
          trackingCode: claimErr.trackingCode,
        });
        return;
      }

      console.error('Failed to create sale:', error);

      // Check for specific error types
      if (error.code === 'P2002') {
        const target = String(error?.meta?.target || '');
        const retryKey = String((request.body as any)?.clientSaleId || '').trim();
        const retryStoreId = (getUser(request) as any)?.storeId;
        if (retryKey && retryStoreId && target.includes('offlineIdempotencyKey')) {
          try {
            const raced = await prisma.sale.findUnique({
              where: {
                storeId_offlineIdempotencyKey: {
                  storeId: retryStoreId,
                  offlineIdempotencyKey: retryKey,
                },
              },
              include: {
                items: { include: { product: true } },
                payments: true,
                customer: customerWithAreaInclude,
              },
            });
            if (raced) {
              const bodyPayments = Array.isArray((request.body as any)?.payments)
                ? (request.body as any).payments
                : null;
              return resolveExistingSaleForCheckout(
                raced,
                bodyPayments,
                userId,
                retryStoreId
              );
            }
          } catch {
            /* fall through */
          }
        }
        reply.code(400).send({
          error: 'Duplicate sale number. Please try again.',
          details: error.message
        });
        return;
      }

      if (error.name === 'ZodError') {
        reply.code(400).send({
          error: 'Invalid request data',
          details: error.errors
        });
        return;
      }

      reply.code(500).send({
        error: 'Failed to create sale',
        details: error.message
      });
    }
  });

  /**
   * Correct the outstanding pending balance on a credit/open bill.
   * Sets remaining (grandTotal − non-CREDIT paid) to `newRemaining` by adjusting
   * discountTotal + grandTotal. Used when the listed pending amount is wrong.
   */
  fastify.post(
    '/:id/adjust-pending',
    { preHandler: [fastify.authenticate, requireRole('OWNER', 'MANAGER')] },
    async (request: any, reply: FastifyReply) => {
      try {
        const { id } = request.params as { id: string };
        const body = (request.body as any) || {};
        const newRemaining = Math.max(0, Math.round(Number(body.newRemaining)));
        const reason = String(body.reason || 'Manual pending correction').slice(0, 200);
        if (!Number.isFinite(newRemaining)) {
          reply.code(400).send({ error: 'newRemaining must be a number' });
          return;
        }

        const storeId = (getUser(request) as any).storeId;
        const userId = (getUser(request) as any).userId;
        const userRole = (getUser(request) as any).role || '';

        const sale = await prisma.sale.findUnique({
          where: { id },
          include: {
            payments: true,
            store: { select: { id: true, type: true, parentOwnerStoreId: true } },
          },
        });
        if (!sale) {
          reply.code(404).send({ error: 'Sale not found' });
          return;
        }

        let hasAccess = sale.storeId === storeId;
        if (
          !hasAccess &&
          userRole === 'OWNER' &&
          sale.store?.type === 'FRANCHISE' &&
          sale.store.parentOwnerStoreId === storeId
        ) {
          hasAccess = true;
        }
        if (!hasAccess) {
          reply.code(403).send({ error: 'You do not have permission to adjust this sale' });
          return;
        }
        if (sale.status === 'VOID' || sale.status === 'REFUNDED') {
          reply.code(400).send({ error: 'Cancelled sales cannot be adjusted' });
          return;
        }

        const actualPaid = Math.round(
          (sale.payments || [])
            .filter((p) => String(p.method).toUpperCase() !== 'CREDIT')
            .reduce((s, p) => s + (Number(p.amount) || 0), 0)
        );
        const previousRemaining = Math.max(0, Math.round(sale.grandTotal) - actualPaid);
        if (Math.abs(previousRemaining - newRemaining) <= 0) {
          return enrichSaleResponse(sale);
        }

        const desiredGrandTotal = actualPaid + newRemaining;
        const deliveryFee = Math.max(
          0,
          Math.round(sale.grandTotal) -
            Math.round(sale.subTotal + sale.taxTotal - sale.discountTotal)
        );
        // Keep discount/grandTotal consistent with the bill math.
        const recomputedDiscount = Math.max(
          0,
          Math.round(sale.subTotal + sale.taxTotal + deliveryFee - desiredGrandTotal)
        );
        const nextStatus =
          newRemaining <= 0 && actualPaid > 0
            ? 'PAID'
            : sale.status === 'PAID' && newRemaining > 0
              ? 'OPEN'
              : sale.status;

        const updated = await prisma.sale.update({
          where: { id: sale.id },
          data: {
            discountTotal: recomputedDiscount,
            grandTotal: desiredGrandTotal,
            status: nextStatus,
          },
          include: {
            items: { include: { product: true } },
            payments: true,
            customer: customerWithAreaInclude,
          },
        });

        await prisma.auditLog.create({
          data: {
            storeId: sale.storeId,
            actorUserId: userId,
            action: 'PENDING_BALANCE_ADJUSTED',
            entityType: 'Sale',
            entityId: sale.id,
            metaJson: {
              saleNo: sale.saleNo,
              previousRemaining,
              newRemaining,
              previousGrandTotal: sale.grandTotal,
              newGrandTotal: desiredGrandTotal,
              previousDiscount: sale.discountTotal,
              newDiscount: recomputedDiscount,
              reason,
            },
          },
        });

        return {
          ...enrichSaleResponse(updated),
          previousRemaining,
          newRemaining,
          adjustedBy: previousRemaining - newRemaining,
        };
      } catch (error: any) {
        console.error('[Sales] adjust-pending failed:', error);
        reply.code(500).send({ error: error?.message || 'Failed to adjust pending balance' });
      }
    }
  );

  fastify.post('/:id/pay', { preHandler: [fastify.authenticate] }, async (request: any, reply: FastifyReply) => {
    try {
      const { id } = (request.params as any);
      const payBody = paySaleSchema.parse(request.body as any);
      const { payments, paymentAttemptId, fulfillmentType: payFulfillmentType } = payBody;
      const storeId = (getUser(request) as any).storeId;
      const userId = (getUser(request) as any).userId;

      console.log('[Payment API] Processing payment for sale:', id, 'Store ID:', storeId, 'User ID:', userId);

      if (!storeId || !userId) {
        console.error('[Payment API] Missing storeId or userId. StoreId:', storeId, 'UserId:', userId);
        reply.code(400).send({ error: 'Store ID and User ID are required' });
        return;
      }

      const authUser = getUser(request);

      // Single fetch: sale + items + payments + store scope for access check.
      // Skip product join — inventory sync is not re-run on /pay.
      const sale = await prisma.sale.findUnique({
        where: { id },
        include: {
          items: true,
          payments: true,
          store: {
            select: { id: true, type: true, parentOwnerStoreId: true },
          },
        },
      });

      if (!sale) {
        console.error('[Payment API] Sale not found:', id);
        reply.code(404).send({ error: 'Sale not found', saleId: id });
        return;
      }

      let hasAccess = sale.storeId === storeId;
      if (
        !hasAccess &&
        authUser.role === 'OWNER' &&
        sale.store?.type === 'FRANCHISE' &&
        sale.store.parentOwnerStoreId === storeId
      ) {
        hasAccess = true;
      }

      if (!hasAccess) {
        console.error(
          '[Payment API] User does not have access to sale. Sale storeId:',
          sale.storeId,
          'User storeId:',
          storeId,
          'User role:',
          authUser.role
        );
        reply.code(403).send({
          error: 'You do not have permission to process this sale',
          saleId: id,
          saleStoreId: sale.storeId,
          userStoreId: storeId,
          userRole: authUser.role,
        });
        return;
      }

      try {
        // Inventory was already deducted when the sale was created — skip the
        // expensive ledger re-scan on every /pay (biggest win for pending settle).
        const updatedSale = await applyPaymentsToSale({
          saleId: id,
          payments,
          actorUserId: userId,
          actorStoreId: storeId,
          paymentAttemptId: paymentAttemptId || null,
          skipInventorySync: true,
          existingSale: {
            id: sale.id,
            status: sale.status,
            grandTotal: sale.grandTotal,
            storeId: sale.storeId,
            customerId: sale.customerId,
            saleNo: sale.saleNo,
            items: sale.items,
            payments: sale.payments,
          },
        });
        // Only create delivery when the client explicitly asked for DELIVERY
        // (never infer from rounding residuals on pickup bills).
        if (updatedSale?.customerId && payFulfillmentType === 'DELIVERY') {
          const fee = Math.max(
            0,
            Math.round(updatedSale.grandTotal) -
              Math.round(
                updatedSale.subTotal + updatedSale.taxTotal - updatedSale.discountTotal
              )
          );
          void ensureDeliveryForSale({
            saleId: updatedSale.id,
            deliveryFee: fee,
            actorUserId: userId,
            type: 'DELIVERY',
          }).catch((delErr) =>
            console.warn('[Payment API] ensureDeliveryForSale failed:', delErr)
          );
        }
        return enrichSaleResponse(updatedSale);
      } catch (payErr: any) {
        if (payErr?.requiresApproval) {
          reply.code(400).send({
            error: payErr.message,
            requiresApproval: true,
          });
          return;
        }
        const code = payErr?.statusCode || 500;
        reply.code(code).send({
          error: payErr?.message || 'Failed to process payment',
        });
        return;
      }
    } catch (error: any) {
      if (error?.name === 'ZodError') {
        reply.code(400).send({
          error: 'Invalid payment data',
          details: error.issues || error.errors,
        });
        return;
      }
      const message = error?.message || 'Unknown error';
      console.error('Failed to process payment:', error);
      reply.code(500).send({
        error: message,
        details: message,
        code: error?.code,
      });
    }
  });

  fastify.post('/:id/void', { preHandler: [fastify.authenticate, requireRole('MANAGER', 'OWNER')] }, async (request: any, reply: FastifyReply) => {
    try {
      const { id } = (request.params as any);
      const { reason } = (request.body as any) || {};
      const storeId = (getUser(request) as any).storeId;
      const userId = (getUser(request) as any).userId;

      console.log('[Void API] Processing void for sale:', id, 'Store ID:', storeId, 'User ID:', userId);

      if (!storeId || !userId) {
        console.error('[Void API] Missing storeId or userId. StoreId:', storeId, 'UserId:', userId);
        reply.code(400).send({ error: 'Store ID and User ID are required' });
        return;
      }

      // First check if sale exists (without storeId filter to get better error message)
      const saleExists = await prisma.sale.findUnique({
        where: { id },
        select: { id: true, storeId: true, saleNo: true, status: true },
      });

      if (!saleExists) {
        console.error('[Void API] Sale not found:', id);
        reply.code(404).send({ error: 'Sale not found', saleId: id });
        return;
      }

      // Get user's role and store to check access
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          store: {
            select: {
              id: true,
              name: true,
              type: true,
            }
          }
        },
      });

      if (!user) {
        console.error('[Void API] User not found:', userId);
        reply.code(401).send({ error: 'User not found' });
        return;
      }

      // Check if user has access to this sale's store
      let hasAccess = false;

      if (saleExists.storeId === storeId) {
        // Direct match - user's store matches sale's store
        hasAccess = true;
      } else if (user.role === 'OWNER' && user.store?.type === 'OWNER') {
        // OWNER users can access sales from their franchise stores
        const saleStore = await prisma.store.findUnique({
          where: { id: saleExists.storeId },
          select: { id: true, type: true, parentOwnerStoreId: true },
        });

        if (saleStore && saleStore.type === 'FRANCHISE' && saleStore.parentOwnerStoreId === storeId) {
          // Sale belongs to a franchise store owned by this user
          hasAccess = true;
        }
      }

      if (!hasAccess) {
        console.error('[Void API] User does not have access to sale. Sale storeId:', saleExists.storeId, 'User storeId:', storeId, 'User role:', user.role);
        reply.code(403).send({
          error: 'You do not have permission to void this sale',
          saleId: id,
          saleStoreId: saleExists.storeId,
          userStoreId: storeId,
          userRole: user.role,
        });
        return;
      }

      // Fetch full sale data with items
      const sale = await prisma.sale.findUnique({
        where: { id },
        include: {
          items: true,
        },
      });

      if (!sale) {
        console.error('[Void API] Sale not found after access check:', id);
        reply.code(404).send({ error: 'Sale not found' });
        return;
      }

      if (sale.status === 'VOID') {
        reply.code(400).send({ error: 'Sale already voided' });
        return;
      }

      // Allow voiding both PAID and OPEN sales
      if (sale.status !== 'PAID' && sale.status !== 'OPEN') {
        reply.code(400).send({ error: 'Only paid or open sales can be voided' });
        return;
      }

      // Restore inventory when voiding a sale.
      // Reverse the NET ledger impact of this sale across ALL rows tied to it
      // (SALE OUT deductions + any ADJUSTMENT IN/OUT rows written by prior edits),
      // so an edited-then-voided bill does not over-restore stock.
      const saleLedgers = await prisma.inventoryLedger.findMany({
        where: {
          refId: id,
          storeId: sale.storeId,
        },
      });

      // Net stock change still attributable to this sale, per product.
      // Negative => stock is still deducted and must be restored on void.
      const netByProduct = new Map<string, { kg: number; pcs: number }>();
      for (const ledger of saleLedgers) {
        const sign = ledger.type === 'OUT' ? -1 : 1;
        const cur = netByProduct.get(ledger.productId) || { kg: 0, pcs: 0 };
        cur.kg = Math.round((cur.kg + sign * (ledger.qtyKg || 0)) * 1000) / 1000;
        cur.pcs += sign * (ledger.qtyPcs || 0);
        netByProduct.set(ledger.productId, cur);
      }

      console.log(`[Void API] Found ${saleLedgers.length} inventory ledger entries for sale ${id}; reversing net impact for ${netByProduct.size} product(s)`);

      let restoredCount = 0;
      for (const [productId, net] of netByProduct) {
        const restoreKg = net.kg < -0.001 ? Math.round(Math.abs(net.kg) * 1000) / 1000 : null;
        const restorePcs = net.pcs < 0 ? Math.abs(Math.round(net.pcs)) : null;

        if ((restoreKg && restoreKg > 0) || (restorePcs && restorePcs > 0)) {
          await prisma.inventoryLedger.create({
            data: {
              storeId: sale.storeId,
              productId,
              type: 'IN', // Restore the net-deducted quantity
              qtyKg: restoreKg && restoreKg > 0 ? restoreKg : null,
              qtyPcs: restorePcs && restorePcs > 0 ? restorePcs : null,
              reason: 'ADJUSTMENT', // Adjusting inventory back for a voided sale
              refId: id,
            },
          });
          restoredCount += 1;
          console.log(`[Void API] Restored net inventory for product ${productId}: ${restoreKg || 0} kg, ${restorePcs || 0} pcs`);
        }
      }

      // Restore any loyalty points the customer redeemed against this sale, so a
      // voided bill doesn't cost them their points. Guarded against double-restore.
      let pointsRestored = 0;
      let pointsReversed = 0;
      if (sale.customerId) {
        try {
          const redeemTxns = await prisma.loyaltyTransaction.findMany({
            where: { saleId: id, type: 'REDEEM' },
          });
          const redeemedPoints = redeemTxns.reduce(
            (sum, t) => sum + Math.abs(t.points || 0),
            0
          );
          if (redeemedPoints > 0) {
            const alreadyRestored = await prisma.loyaltyTransaction.findFirst({
              where: { saleId: id, type: 'ADJUST', points: { gt: 0 } },
            });
            if (!alreadyRestored) {
              const cust = await prisma.customer.findUnique({
                where: { id: sale.customerId },
                select: { loyaltyPoints: true },
              });
              const newBalance = (cust?.loyaltyPoints || 0) + redeemedPoints;
              await prisma.customer.update({
                where: { id: sale.customerId },
                data: { loyaltyPoints: newBalance },
              });
              await prisma.loyaltyTransaction.create({
                data: {
                  customerId: sale.customerId,
                  storeId: sale.storeId,
                  type: 'ADJUST',
                  points: redeemedPoints,
                  balance: newBalance,
                  description: `Restored ${redeemedPoints} redeemed points from voided ${sale.saleNo}`,
                  saleId: id,
                  createdBy: userId,
                },
              });
              pointsRestored = redeemedPoints;
            }
          }
        } catch (loyaltyErr) {
          console.warn('[Void API] Could not restore redeemed loyalty points:', loyaltyErr);
        }

        // Claw back points earned on this bill (paid then voided).
        try {
          const rev = await reverseSaleLoyaltyEarn(prisma, {
            saleId: id,
            saleNo: sale.saleNo,
            customerId: sale.customerId,
            storeId: sale.storeId,
            userId,
          });
          pointsReversed = rev.pointsReversed;
        } catch (loyaltyErr) {
          console.warn('[Void API] Could not reverse earned loyalty points:', loyaltyErr);
        }
      }

      const { updatedSale, preOrdersReleased } = await prisma.$transaction(async (tx) => {
        const voided = await tx.sale.update({
          where: { id },
          data: { status: 'VOID' },
        });
        const released = await releasePreOrdersOnSaleVoid(tx as any, {
          saleId: id,
          saleNo: sale.saleNo,
          actorUserId: userId,
        });
        return { updatedSale: voided, preOrdersReleased: released };
      });

      // Use sale's storeId for audit log to track which store the sale belongs to
      await prisma.auditLog.create({
        data: {
          storeId: sale.storeId, // Use sale's storeId, not user's storeId
          actorUserId: userId,
          action: 'SALE_VOIDED',
          entityType: 'Sale',
          entityId: id,
          metaJson: {
            reason: reason || 'No reason provided',
            userStoreId: storeId,
            inventoryRestored: restoredCount,
            loyaltyPointsRestored: pointsRestored,
            loyaltyPointsReversed: pointsReversed,
            ...(preOrdersReleased > 0 ? { preOrdersReleased } : {}),
          }, // Include user's storeId in metadata
        },
      });

      return enrichSaleResponse(updatedSale);
    } catch (error: any) {
      console.error('Failed to void sale:', error);
      reply.code(500).send({ error: 'Failed to void sale', details: error.message });
    }
  });

  fastify.post('/:id/refund', { preHandler: [fastify.authenticate, requireRole('MANAGER', 'OWNER')] }, async (request: any, reply: FastifyReply) => {
    const { id } = (request.params as any);
    const user = getUser(request) as any;
    const storeId = user.storeId;
    const userId = user.userId;
    const { amount, reason } = (request.body as any) || {};

    const sale = await prisma.sale.findUnique({
      where: { id },
      include: { items: { include: { product: true } } },
    });

    if (
      !sale ||
      !(await canAccessStoreResource(storeId, user.role, sale.storeId))
    ) {
      reply.code(404).send({ error: 'Sale not found' });
      return;
    }

    if (sale.status !== 'PAID') {
      reply.code(400).send({ error: 'Sale must be paid to refund' });
      return;
    }

    const refundAmount = amount || sale.grandTotal;

    const updatedSale = await prisma.sale.update({
      where: { id },
      data: { status: 'REFUNDED' },
    });

    // Reverse inventory if full refund
    if (!amount || amount >= sale.grandTotal) {
      for (const item of sale.items) {
        const ut = item.product?.unitType || 'KG';
        const { qtyKg, qtyPcs } = quantitiesForInventoryDeduction(item, ut);
        if ((qtyKg != null && qtyKg > 0) || (qtyPcs != null && qtyPcs > 0)) {
          await prisma.inventoryLedger.create({
            data: {
              storeId: sale.storeId,
              productId: item.productId,
              type: 'IN',
              qtyKg,
              qtyPcs,
              reason: 'ADJUSTMENT',
              refId: id,
            },
          });
        }
      }
    }

    await prisma.auditLog.create({
      data: {
        storeId: sale.storeId,
        actorUserId: userId,
        action: 'SALE_REFUNDED',
        entityType: 'Sale',
        entityId: id,
        metaJson: { reason, refundAmount },
      },
    });

    return enrichSaleResponse(updatedSale);
  });

  // Update sale (for editing orders)
  fastify.put('/:id', { preHandler: [fastify.authenticate] }, async (request: any, reply: FastifyReply) => {
    try {
      const { id } = (request.params as any);
      const data = request.body as any;
      const authUser = getUser(request) as any;
      const storeId = authUser.storeId;
      const userId = authUser.userId;

      if (!storeId || !userId) {
        reply.code(400).send({ error: 'Store ID and User ID are required' });
        return;
      }

      // Check if user is OWNER, MANAGER, or CASHIER
      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user || (user.role !== 'OWNER' && user.role !== 'MANAGER' && user.role !== 'CASHIER')) {
        reply.code(403).send({ error: 'Only owners, managers, and cashiers can edit orders' });
        return;
      }

      // Fetch existing sale
      const existingSale = await prisma.sale.findUnique({
        where: { id },
        include: {
          items: true,
          payments: true,
        },
      });

      if (
        !existingSale ||
        !(await canAccessStoreResource(storeId, authUser.role, existingSale.storeId))
      ) {
        reply.code(404).send({ error: 'Sale not found' });
        return;
      }

      // Voided / refunded bills are closed — editing them would re-deduct stock
      // and silently resurrect revenue.
      if (existingSale.status === 'VOID' || existingSale.status === 'REFUNDED') {
        reply.code(409).send({ error: 'This bill is voided or refunded and can no longer be edited' });
        return;
      }

      // Validate items
      if (!data.items || !Array.isArray(data.items) || data.items.length === 0) {
        reply.code(400).send({ error: 'At least one item is required' });
        return;
      }
      for (const item of data.items) {
        const qtyKg = item.qtyKg == null ? 0 : Number(item.qtyKg);
        const qtyPcs = item.qtyPcs == null ? 0 : Number(item.qtyPcs);
        const rate = Number(item.rate);
        const taxRate = item.taxRate == null ? 0 : Number(item.taxRate);
        if (
          !item.productId ||
          typeof item.productId !== 'string' ||
          !Number.isFinite(qtyKg) || qtyKg < 0 ||
          !Number.isFinite(qtyPcs) || qtyPcs < 0 ||
          qtyKg + qtyPcs <= 0 ||
          !Number.isFinite(rate) || rate < 0 ||
          !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100
        ) {
          reply.code(400).send({ error: 'Each item needs a product, a positive quantity and a non-negative rate' });
          return;
        }
        item.taxRate = taxRate;
      }

      // Calculate totals
      let subTotal = 0;
      let taxTotal = 0;

      for (const item of data.items) {
        const qty = item.qtyKg || item.qtyPcs || 0;
        const lineTotal = qty * item.rate;
        subTotal += lineTotal;
        taxTotal += lineTotal * (item.taxRate / 100);
      }

      // Round to 2 decimal places to avoid floating point precision issues
      subTotal = Math.round(subTotal * 100) / 100;
      taxTotal = Math.round(taxTotal * 100) / 100;

      const discountTotal = Math.round((parseFloat(data.discountTotal) || 0) * 100) / 100;
      if (discountTotal < 0 || discountTotal > subTotal + taxTotal) {
        reply.code(400).send({ error: 'Discount must be between 0 and the bill amount' });
        return;
      }
      const isCashier = authUser.role === 'CASHIER';

      // Same discount ceiling as new bills. Cashiers can keep an already-approved
      // discount, but raising it past the limit needs a manager.
      if (isCashier && discountTotal > (existingSale.discountTotal || 0)) {
        const config = await prisma.franchiseConfig
          .findUnique({ where: { franchiseStoreId: existingSale.storeId } })
          .catch(() => null);
        if (config?.isDiscountLocked) {
          reply.code(403).send({ error: 'Discount limits are locked by HQ.', locked: true });
          return;
        }
        const allowedDiscountPercent = config?.allowedDiscountPercent || 10.0;
        const maxAllowedDiscount = Math.round(((subTotal * allowedDiscountPercent) / 100) * 100) / 100;
        if (discountTotal > maxAllowedDiscount) {
          reply.code(403).send({
            error: `Discount above ${allowedDiscountPercent}% needs a manager or owner to edit this bill.`,
          });
          return;
        }
      }

      const existingDelivery = await prisma.deliveryOrder.findUnique({
        where: { saleId: id },
        select: { deliveryFee: true },
      });
      const deliveryFee = resolveSaleDeliveryFee({
        ...existingSale,
        deliveryOrder: existingDelivery,
      });
      // Calculate grand total and round to nearest integer to match frontend
      const grandTotal = Math.round((subTotal + taxTotal - discountTotal + deliveryFee) * 100) / 100;
      const roundedGrandTotal = Math.round(grandTotal);

      // A cashier must not cut a bill below money already collected (cash pocketing).
      // Managers/owners can, and should then refund via the refund flow.
      const collected = (existingSale.payments || [])
        .filter((p: any) => p.method !== 'CREDIT')
        .reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0);
      if (isCashier && roundedGrandTotal + 0.5 < collected) {
        reply.code(403).send({
          error: `This bill already has ₹${Math.round(collected)} paid. Ask a manager to reduce it below that.`,
        });
        return;
      }

      const unitMapPut = await loadProductUnitTypes(data.items.map((i) => i.productId));

      const updatedSale = await prisma.$transaction(async (tx) => {
        await tx.saleItem.deleteMany({
          where: { saleId: id },
        });

        await tx.saleItem.createMany({
          data: data.items.map((item: any) => {
            const qty = item.qtyKg || item.qtyPcs || 0;
            const lineTotal = Math.round(qty * item.rate * 100) / 100;
            const taxAmount = Math.round(lineTotal * (item.taxRate / 100) * 100) / 100;
            return {
              saleId: id,
              productId: item.productId,
              qtyKg: item.qtyKg,
              qtyPcs: item.qtyPcs,
              rate: item.rate,
              lineTotal,
              taxRate: item.taxRate,
              taxAmount,
            };
          }),
        });

        await ensureInventoryDeductedForSale(
          tx,
          id,
          existingSale.storeId,
          data.items,
          unitMapPut
        );

        return tx.sale.update({
          where: { id },
          data: {
            subTotal,
            taxTotal,
            discountTotal,
            grandTotal: roundedGrandTotal,
          },
          include: {
            items: {
              include: { product: true },
            },
            customer: customerWithAreaInclude,
            payments: true,
          },
        });
      }, { timeout: 15000 });

      // Create audit log
      await prisma.auditLog.create({
        data: {
          storeId,
          actorUserId: userId,
          action: 'SALE_UPDATED',
          entityType: 'Sale',
          entityId: id,
          metaJson: {
            saleNo: updatedSale.saleNo,
            grandTotal,
            before: {
              subTotal: existingSale.subTotal,
              discountTotal: existingSale.discountTotal,
              grandTotal: existingSale.grandTotal,
              status: existingSale.status,
              itemCount: existingSale.items?.length ?? 0,
            },
          },
        },
      });

      return enrichSaleResponse(updatedSale);
    } catch (error: any) {
      console.error('Failed to update sale:', error);
      reply.code(500).send({
        error: 'Failed to update sale',
        details: error.message,
      });
    }
  });
}

