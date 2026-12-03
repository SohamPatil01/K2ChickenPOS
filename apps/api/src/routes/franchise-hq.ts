// @ts-nocheck
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '@azela-pos/db';
import { resolveStoreDateRange, salesInDateRangeWhere, tallyPaymentsFromSales, ymdInStoreTz, ymdDaysAgoInStoreTz } from '@azela-pos/shared';
import { requireRole } from '../utils/auth.js';
import { getUser } from '../utils/auth.js';

interface QueryParams {
  startDate?: string;
  endDate?: string;
  franchiseId?: string;
}

function getDateRange(startDate?: string, endDate?: string) {
  if (startDate && endDate) {
    return resolveStoreDateRange(startDate, endDate);
  }
  return resolveStoreDateRange(undefined, undefined, 30);
}

function salesInPeriodWhere(dateFilter: { gte: Date; lte: Date }) {
  return salesInDateRangeWhere(dateFilter.gte, dateFilter.lte);
}

function saleRangeWhere(storeId: string | { in: string[] }, dateFilter: { gte: Date; lte: Date }) {
  const storeClause = typeof storeId === 'string' ? { storeId } : { storeId };
  return {
    ...storeClause,
    status: 'PAID',
    ...salesInDateRangeWhere(dateFilter.gte, dateFilter.lte),
  };
}

/** The signed-in owner's own store (never "the first OWNER store in the DB"). */
async function resolveOwnerStore(request: any) {
  const storeId = (getUser(request) as any).storeId;
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: { id: true, name: true, type: true, parentOwnerStoreId: true },
  });
  return store && store.type === 'OWNER' ? store : null;
}

async function isOwnStoreOrFranchise(ownerStoreId: string, storeId: string): Promise<boolean> {
  if (storeId === ownerStoreId) return true;
  const s = await prisma.store.findUnique({ where: { id: storeId }, select: { parentOwnerStoreId: true } });
  return s?.parentOwnerStoreId === ownerStoreId;
}

export async function franchiseHQRoutes(fastify: FastifyInstance) {
  // Get overall HQ dashboard summary
  fastify.get('/dashboard', { preHandler: [fastify.authenticate, requireRole('OWNER')] }, async (request: any, reply: FastifyReply) => {
    try {
      const { startDate, endDate } = (request.query as any) || {};
      const dateFilter = getDateRange(startDate, endDate);

      const ownerStoreId = (getUser(request) as any).storeId || '';

      if (!ownerStoreId) {
        reply.code(400).send({ error: 'Owner store not found' });
        return;
      }

      const ownerStore = await prisma.store.findUnique({
        where: { id: ownerStoreId },
        select: { id: true, name: true, type: true, parentOwnerStoreId: true }
      });
      if (!ownerStore || ownerStore.type !== 'OWNER') {
        reply.code(403).send({ error: 'Access denied. Owner store not found.' });
        return;
      }

      // Get all franchises
      const franchises = await prisma.store.findMany({
        where: {
          type: 'FRANCHISE',
          parentOwnerStoreId: ownerStoreId,
        },
      });

      const franchiseIds = franchises.map(f => f.id);

      // Include owner store in the store IDs for aggregate data
      const allStoreIds = [ownerStoreId, ...franchiseIds];

      // Aggregate sales data - include owner store and all franchises
      const [totalSales, totalRevenue, totalCustomers, franchiseSales, saleItems] = await Promise.all([
        prisma.sale.count({
          where: {
            storeId: { in: allStoreIds },
            status: 'PAID',
            ...salesInPeriodWhere(dateFilter),
          },
        }),
        prisma.sale.aggregate({
          where: {
            storeId: { in: allStoreIds },
            status: 'PAID',
            ...salesInPeriodWhere(dateFilter),
          },
          _sum: { grandTotal: true },
        }),
        prisma.customer.count({
          where: {
            storeId: { in: allStoreIds },
            createdAt: dateFilter,
          },
        }),
        prisma.sale.groupBy({
          by: ['storeId'],
          where: saleRangeWhere({ in: allStoreIds }, dateFilter),
          _count: { id: true },
          _sum: { grandTotal: true },
        }),
        prisma.saleItem.findMany({
          where: {
            sale: saleRangeWhere({ in: allStoreIds }, dateFilter),
          },
          select: {
            lineTotal: true,
          },
        }),
      ]);

      // Calculate total product sales (sum of lineTotal from all sale items)
      const totalProductSales = Math.round(saleItems.reduce((sum: any, item: any) => sum + (item.lineTotal || 0), 0) * 100) / 100;

      // Get store-wise breakdown (owner store + all franchises)
      const storeBreakdown = await Promise.all(
        [
          // Include owner store first
          {
            id: ownerStoreId,
            name: ownerStore.name,
            type: 'OWNER',
          },
          // Then all franchises
          ...franchises.map((f: any) => ({
            id: f.id,
            name: f.name,
            type: 'FRANCHISE',
          })),
        ].map(async (store: any) => {
          const sales = await prisma.sale.findMany({
            where: saleRangeWhere(store.id, dateFilter),
          });

          const revenue = Math.round(sales.reduce((sum: any, s: any) => sum + (s.grandTotal || 0), 0) * 100) / 100;
          const customers = await prisma.customer.count({
            where: {
              storeId: store.id,
              createdAt: dateFilter,
            },
          });

          return {
            franchiseId: store.id,
            franchiseName: store.name,
            storeType: store.type,
            sales: sales.length,
            revenue,
            customers,
            avgBillValue: sales.length > 0 ? Math.round((revenue / sales.length) * 100) / 100 : 0,
          };
        })
      );

      return {
        summary: {
          totalFranchises: franchises.length,
          totalSales: totalSales,
          totalRevenue: Math.round((totalRevenue._sum.grandTotal || 0) * 100) / 100,
          totalProductSales: totalProductSales, // Sum of lineTotal (before discounts/taxes)
          totalCustomers: totalCustomers,
          avgRevenuePerFranchise: franchises.length > 0 ? Math.round(((totalRevenue._sum.grandTotal || 0) / franchises.length) * 100) / 100 : 0,
        },
        franchiseBreakdown: storeBreakdown.sort((a: any, b: any) => b.revenue - a.revenue),
        period: {
          startDate: startDate || ymdDaysAgoInStoreTz(30),
          endDate: endDate || ymdInStoreTz(),
        },
      };
    } catch (error: any) {
      console.error('Failed to load HQ dashboard:', error);
      console.error('Error stack:', error.stack);
      console.error('Error details:', {
        message: error.message,
        code: error.code,
        meta: error.meta,
      });
      reply.code(500).send({
        error: 'Failed to load HQ dashboard',
        details: error.message || 'Unknown error',
      });
    }
  });

  // Get sales monitoring across all franchises
  fastify.get('/sales-monitoring', { preHandler: [fastify.authenticate, requireRole('OWNER')] }, async (request: any, reply: FastifyReply) => {
    try {
      const { startDate, endDate, franchiseId } = (request.query as any) || {};
      const dateFilter = getDateRange(startDate, endDate);

      const ownerStore = await resolveOwnerStore(request);
      if (!ownerStore) {
        reply.code(404).send({ error: 'Owner store not found' });
        return;
      }

      let storeIds: string[] = [];
      if (franchiseId && franchiseId !== 'all') {
        if (!(await isOwnStoreOrFranchise(ownerStore.id, franchiseId))) {
          reply.code(403).send({ error: 'Not your franchise' });
          return;
        }
        storeIds = [franchiseId];
      } else {
        const franchises = await prisma.store.findMany({
          where: {
            type: 'FRANCHISE',
            parentOwnerStoreId: ownerStore.id,
          },
        });
        storeIds = [ownerStore.id, ...franchises.map((f) => f.id)];
      }

      const sales = await prisma.sale.findMany({
        where: saleRangeWhere({ in: storeIds }, dateFilter),
        include: {
          store: {
            select: { id: true, name: true },
          },
          customer: {
            select: { name: true, phone: true },
          },
          items: {
            include: {
              product: {
                select: { name: true, sku: true },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 100, // Limit to recent 100 sales
      });

      // Daily sales trend
      const dailySales = await prisma.sale.groupBy({
        by: ['storeId', 'createdAt'],
        where: saleRangeWhere({ in: storeIds }, dateFilter),
        _count: { id: true },
        _sum: { grandTotal: true },
      });

      return {
        recentSales: sales,
        dailyTrend: dailySales,
        totalSales: sales.length,
      };
    } catch (error: any) {
      console.error('Failed to load sales monitoring:', error);
      reply.code(500).send({ error: 'Failed to load sales monitoring' });
    }
  });

  // Get inventory monitoring across franchises
  fastify.get('/inventory-monitoring', { preHandler: [fastify.authenticate, requireRole('OWNER')] }, async (request: any, reply: FastifyReply) => {
    try {
      const { franchiseId } = (request.query as any) || {};
      const ownerStoreId = (getUser(request) as any).storeId;

      const ownerStore = await prisma.store.findUnique({
        where: { id: ownerStoreId },
        select: { id: true, name: true, type: true, parentOwnerStoreId: true }
      });
      if (!ownerStore || ownerStore.type !== 'OWNER') {
        reply.code(403).send({ error: 'Access denied. Owner store not found.' });
        return;
      }

      let storeIds: string[] = [];
      if (franchiseId && franchiseId !== 'all') {
        if (!(await isOwnStoreOrFranchise(ownerStoreId, franchiseId))) {
          reply.code(403).send({ error: 'Not your franchise' });
          return;
        }
        storeIds = [franchiseId];
      } else {
        const franchises = await prisma.store.findMany({
          where: {
            type: 'FRANCHISE',
            parentOwnerStoreId: ownerStoreId,
          },
        });
        storeIds = [ownerStore.id, ...franchises.map((f) => f.id)];
      }

      // Get all products from owner store
      const products = await prisma.product.findMany({
        where: {
          ownerStoreId: ownerStoreId,
          isActive: true,
        },
        include: {
          category: true,
        },
      });

      // Get inventory for each franchise
      const inventoryData = await Promise.all(
        storeIds.map(async (storeId) => {
          const store = await prisma.store.findUnique({
            where: { id: storeId },
            select: { id: true, name: true, type: true, parentOwnerStoreId: true }
          });
          const inventory = await Promise.all(
            products.map(async (product) => {
              const ledgers = await prisma.inventoryLedger.findMany({
                where: {
                  productId: product.id,
                  storeId: storeId,
                },
              });

              // Calculate kg and pcs separately (don't combine different units!)
              let totalQtyKg = 0;
              let totalQtyPcs = 0;

              for (const ledger of ledgers) {
                if (ledger.type === 'IN') {
                  totalQtyKg = Math.round((totalQtyKg + (ledger.qtyKg || 0)) * 100) / 100;
                  totalQtyPcs = Math.round(totalQtyPcs + (ledger.qtyPcs || 0));
                } else {
                  totalQtyKg = Math.round((totalQtyKg - (ledger.qtyKg || 0)) * 100) / 100;
                  totalQtyPcs = Math.round(totalQtyPcs - (ledger.qtyPcs || 0));
                }
              }

              // Ensure non-negative values
              totalQtyKg = Math.max(0, Math.round(totalQtyKg * 100) / 100);
              totalQtyPcs = Math.max(0, Math.round(totalQtyPcs));

              return {
                productId: product.id,
                productName: product.name,
                sku: product.sku,
                category: product.category?.name || 'Uncategorized',
                currentQtyKg: totalQtyKg,
                currentQtyPcs: totalQtyPcs,
                unitType: product.unitType,
              };
            })
          );

          return {
            storeId,
            storeName: store?.name || 'Unknown',
            inventory,
          };
        })
      );

      return inventoryData;
    } catch (error: any) {
      console.error('Failed to load inventory monitoring:', error);
      reply.code(500).send({ error: 'Failed to load inventory monitoring', details: error.message });
    }
  });

  // Get compliance status
  fastify.get('/compliance', { preHandler: [fastify.authenticate, requireRole('OWNER')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const ownerStore = await resolveOwnerStore(request);
      if (!ownerStore) {
        reply.code(404).send({ error: 'Owner store not found' });
        return;
      }

      const franchises = await prisma.store.findMany({
        where: {
          type: 'FRANCHISE',
          parentOwnerStoreId: ownerStore.id,
        },
        include: {
          users: {
            where: { isActive: true },
          },
          _count: {
            select: {
              sales: true,
              customers: true,
            },
          },
        },
      });

      const complianceData = franchises.map((franchise) => {
        // Basic compliance checks
        const hasUsers = franchise.users.length > 0;
        const hasSales = franchise._count.sales > 0;
        const hasCustomers = franchise._count.customers > 0;
        const hasManager = franchise.users.some(u => u.role === 'MANAGER');
        const hasCashier = franchise.users.some(u => u.role === 'CASHIER');

        const complianceScore = [
          hasUsers,
          hasManager,
          hasCashier,
          hasSales,
          hasCustomers,
        ].filter(Boolean).length * 20; // 0-100 score

        return {
          franchiseId: franchise.id,
          franchiseName: franchise.name,
          complianceScore,
          status: complianceScore >= 80 ? 'COMPLIANT' : complianceScore >= 60 ? 'WARNING' : 'NON_COMPLIANT',
          checks: {
            hasUsers,
            hasManager,
            hasCashier,
            hasSales,
            hasCustomers,
          },
          userCount: franchise.users.length,
        };
      });

      return complianceData;
    } catch (error: any) {
      console.error('Failed to load compliance data:', error);
      reply.code(500).send({ error: 'Failed to load compliance data' });
    }
  });

  // Get payments and commissions
  fastify.get('/payments-commissions', { preHandler: [fastify.authenticate, requireRole('OWNER')] }, async (request: any, reply: FastifyReply) => {
    try {
      const { startDate, endDate, franchiseId } = (request.query as any) || {};
      const dateFilter = getDateRange(startDate, endDate);

      const ownerStore = await resolveOwnerStore(request);
      if (!ownerStore) {
        reply.code(404).send({ error: 'Owner store not found' });
        return;
      }

      let storeIds: string[] = [];
      if (franchiseId && franchiseId !== 'all') {
        if (!(await isOwnStoreOrFranchise(ownerStore.id, franchiseId))) {
          reply.code(403).send({ error: 'Not your franchise' });
          return;
        }
        storeIds = [franchiseId];
      } else {
        const franchises = await prisma.store.findMany({
          where: {
            type: 'FRANCHISE',
            parentOwnerStoreId: ownerStore.id,
          },
        });
        storeIds = [ownerStore.id, ...franchises.map((f) => f.id)];
      }

      // Calculate commissions/royalties (example: 5% of revenue)
      const COMMISSION_RATE = 0.05; // 5%

      const franchisePayments = await Promise.all(
        storeIds.map(async (storeId) => {
          const store = await prisma.store.findUnique({
            where: { id: storeId },
            select: { id: true, name: true, type: true, parentOwnerStoreId: true }
          });
          const sales = await prisma.sale.findMany({
            where: {
              storeId,
              status: 'PAID',
              ...salesInDateRangeWhere(dateFilter.gte, dateFilter.lte),
            },
            include: {
              payments: {
                select: {
                  method: true,
                  amount: true,
                },
              },
            },
          });

          const totalRevenue = sales.reduce((sum: any, s: any) => sum + Number(s.grandTotal ?? 0), 0);
          const commission = totalRevenue * COMMISSION_RATE;
          const netPayment = totalRevenue - commission;

          // Payment method breakdown (ONLINE rolled into UPI)
          const paymentTotals = tallyPaymentsFromSales(sales);
          const paymentBreakdown: Record<string, number> = {
            CASH: paymentTotals.cash,
            UPI: paymentTotals.upi,
            CARD: paymentTotals.card,
          };
          if (paymentTotals.credit > 0) paymentBreakdown.CREDIT = paymentTotals.credit;
          if (paymentTotals.other > 0) paymentBreakdown.OTHER = paymentTotals.other;

          return {
            franchiseId: storeId,
            franchiseName: store?.name || 'Unknown',
            totalRevenue,
            commission,
            netPayment,
            salesCount: sales.length,
            paymentBreakdown,
          };
        })
      );

      const totalRevenue = franchisePayments.reduce((sum: any, p) => sum + p.totalRevenue, 0);
      const totalCommission = franchisePayments.reduce((sum: any, p) => sum + p.commission, 0);

      return {
        summary: {
          totalRevenue,
          totalCommission,
          totalNetPayment: totalRevenue - totalCommission,
          commissionRate: COMMISSION_RATE * 100,
        },
        franchisePayments: franchisePayments.sort((a: any, b: any) => b.totalRevenue - a.totalRevenue),
        period: {
          startDate: startDate || ymdDaysAgoInStoreTz(30),
          endDate: endDate || ymdInStoreTz(),
        },
      };
    } catch (error: any) {
      console.error('Failed to load payments/commissions:', error);
      reply.code(500).send({ error: 'Failed to load payments/commissions' });
    }
  });
}

