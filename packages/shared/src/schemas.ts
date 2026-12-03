import { z } from 'zod';

// Auth
// Staff sign in by picking a profile (userId) — phone is still accepted for
// older clients. The public profile list no longer exposes phone numbers.
export const loginSchema = z
  .object({
    userId: z.string().min(1).optional(),
    phone: z.string().min(10).optional(),
    password: z.string().min(4).max(20).regex(/^\d+$/, 'PIN must contain only numbers'),
  })
  .refine((v) => Boolean(v.userId || v.phone), {
    message: 'Select a profile to sign in',
    path: ['userId'],
  });

export const refreshTokenSchema = z.object({
  refreshToken: z.string(),
});

// Customer
export const customerSchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(10),
  area: z.string().optional(),
  email: z.string().email().optional(),
  staffNotes: z.string().max(2000).optional().nullable(),
});

/** Empty/missing state & PIN from POS forms → placeholder so validation always passes */
const addressPlaceField = z.preprocess(
  (v) => {
    if (v === undefined || v === null) return '—';
    const s = String(v).trim();
    return s.length > 0 ? s : '—';
  },
  z.string().min(1)
);

export const customerAddressSchema = z.object({
  label: z.preprocess(
    (v) => {
      if (v === undefined || v === null) return 'Home';
      const s = String(v).trim();
      return s.length > 0 ? s : 'Home';
    },
    z.string().min(1)
  ),
  line1: z.string().min(1),
  line2: z.string().optional(),
  city: z.string().min(1),
  state: addressPlaceField,
  zip: addressPlaceField,
  geoLat: z.number().optional(),
  geoLng: z.number().optional(),
});

export const portalProfileSchema = z.object({
  name: z.string().min(1),
  area: z.string().optional(),
  address: customerAddressSchema.extend({
    label: customerAddressSchema.shape.label.optional(),
  }),
});

// Sale
export const saleItemSchema = z.object({
  productId: z.string(),
  qtyKg: z.number().optional(),
  qtyPcs: z.number().int().optional(),
  rate: z.number().min(0),
  taxRate: z.number().default(0),
  metaJson: z.record(z.any()).optional(),
});

const paymentMethodEnum = z.enum(['CASH', 'CARD', 'UPI', 'CREDIT', 'ONLINE']);

export const paymentSchema = z.object({
  method: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
    paymentMethodEnum
  ),
  /** Coerce: JSON/clients sometimes send amounts as strings */
  amount: z.coerce.number().min(0),
  txnRef: z.string().optional(),
});

export const createSaleSchema = z.object({
  /** Client-generated idempotency key to dedupe retried/offline-replayed sales */
  clientSaleId: z.string().min(1).max(64).optional(),
  customerId: z.string().optional(),
  customerPhone: z.string().optional(),
  customerName: z.string().optional(),
  customerArea: z.string().optional(),
  items: z.array(saleItemSchema).min(1),
  discountTotal: z.number().default(0),
  deliveryFee: z.number().min(0).default(0),
  couponCode: z.string().optional(),
  /** Loyalty points the customer chooses to redeem at checkout (1 point = ₹1). */
  loyaltyPointsRedeemed: z.number().int().min(0).default(0),
  /**
   * Prepaid / surplus balance (₹) to apply on this bill.
   * Omit to auto-apply available credit; send 0 to skip.
   */
  storeCreditToApply: z.number().min(0).optional(),
  discountSource: z.enum(['profile_reward', 'manual']).optional(),
  profileRewardApplied: z.boolean().optional(),
  /** Optional: referrer's mobile number (friend naming them at the counter). */
  referredByPhone: z.string().optional(),
  /** Optional: referrer's loyalty referral code (alternate to phone at the counter). */
  referredByCode: z.string().optional(),
  /** When set, payment is applied in the same request (one round-trip checkout). */
  payments: z.array(paymentSchema).min(1).optional(),
  /** When DELIVERY and sale settles, server creates the delivery row. */
  fulfillmentType: z.enum(['PICKUP', 'DELIVERY']).optional(),
  /** App / pre-order IDs loaded into this cart — claimed atomically so an order can only be billed once. */
  preOrderIds: z.array(z.string().min(1).max(64)).max(20).optional(),
});

/** Monetary value of one loyalty point when redeemed at checkout (₹). */
export const LOYALTY_POINT_VALUE = 1;

/**
 * Base earn rate (1.25%) — the Member tier. Higher tiers earn more; see loyaltyTiers.ts.
 * Kept for callers that only need the base rate.
 */
export const LOYALTY_EARN_RATE = 0.0125;

/**
 * Points earned for a settled bill at the BASE rate: floor(grandTotal × 1.25%).
 * For a real customer use computeTierEarnPoints(grandTotal, customer.loyaltyTier).
 */
export function computeLoyaltyEarnPoints(grandTotal: number): number {
  return Math.floor(Math.max(0, Number(grandTotal) || 0) * LOYALTY_EARN_RATE);
}

/** Points awarded to each side after a referred friend's first settled bill. */
export const REFERRAL_BONUS_POINTS = 50;

export const paySaleSchema = z.object({
  payments: z.array(paymentSchema).min(1),
  /** Client retry key — stored on Payment.txnRef to make /pay idempotent. */
  paymentAttemptId: z.string().min(8).max(64).optional(),
  /** When DELIVERY, server ensures a delivery row after settle. */
  fulfillmentType: z.enum(['PICKUP', 'DELIVERY']).optional(),
});

// Scale Barcode
export const scaleBarcodeConfigSchema = z.object({
  name: z.string().min(1),
  prefix: z.string().min(1),
  pluStart: z.number().int().min(0),
  pluLength: z.number().int().min(1),
  weightStart: z.number().int().min(0),
  weightLength: z.number().int().min(0), // Allow 0 when weight is not encoded
  weightDecimal: z.number().int().min(0).default(2),
  priceStart: z.number().int().optional(),
  priceLength: z.number().int().optional(),
  priceDecimal: z.number().int().optional(),
  checksumType: z.enum(['NONE', 'MOD10', 'MOD11']).default('NONE'),
  isActive: z.boolean().default(true),
});

export const parseBarcodeSchema = z.object({
  barcode: z.string().min(1),
  configId: z.string().optional(),
});

// Inventory
export const inventoryAdjustSchema = z.object({
  productId: z.string(),
  qtyKg: z.number().optional(),
  qtyPcs: z.number().int().optional(),
  reason: z.string(),
  /** When set (e.g. by HQ owner), ledger row is written for this store after permission checks */
  ledgerStoreId: z.string().optional(),
});

export const wastageSchema = z.object({
  productId: z.string(),
  qtyKg: z.number().optional(),
  qtyPcs: z.number().int().optional(),
  reason: z.string().min(1),
});

// Purchase Order
export const poItemSchema = z.object({
  productId: z.string(),
  qtyKg: z.number().optional(),
  qtyPcs: z.number().int().optional(),
  requestedRate: z.number().optional(),
});

export const createPOSchema = z.object({
  ownerStoreId: z.string().optional(),
  items: z.array(poItemSchema).min(1),
  notes: z.string().optional(),
});

// Delivery
export const createDeliverySchema = z.object({
  saleId: z.string(),
  type: z.enum(['PICKUP', 'DELIVERY']),
  addressId: z.string().optional(),
  /** When set for DELIVERY, server creates CustomerAddress for the sale customer and links it */
  newAddress: customerAddressSchema.optional(),
  deliveryFee: z.number().default(0),
});

/** PATCH /delivery/:id — update fee, link saved address, or create + link a new customer address */
export const patchDeliverySchema = z.object({
  addressId: z.string().nullable().optional(),
  newAddress: customerAddressSchema.optional(),
  deliveryFee: z.number().optional(),
});

export const assignDriverSchema = z.object({
  driverId: z.string(),
});

export const updateDeliveryStatusSchema = z.object({
  status: z.enum([
    'CREATED',
    'READY',
    'ASSIGNED',
    'OUT_FOR_DELIVERY',
    'DELIVERED',
    'FAILED',
    'RETURNED',
  ]),
  note: z.string().optional(),
  failureReason: z.string().optional(),
});

export const verifyOTPSchema = z.object({
  otp: z.string().min(4).max(6),
});

// Sync
export const syncEventSchema = z.object({
  eventType: z.string(),
  payloadJson: z.record(z.any()),
  clientCreatedAt: z.string().datetime(),
  /** Dexie queuedEvents.id — echoed back as ackedQueueIds for client-side ack */
  clientQueueId: z.number().int().optional(),
});

export const syncEventsSchema = z.object({
  deviceId: z.string(),
  events: z.array(syncEventSchema),
});

