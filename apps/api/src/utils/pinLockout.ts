/**
 * Per-phone PIN lockout shared by the loyalty portal and the mobile app's PIN sign-in.
 * In-memory per warm instance: 5 wrong PINs within 15 min → locked for 15 min.
 */
const PIN_MAX_FAILURES = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; firstAt: number; lockedUntil: number }>();

function key(phone: string): string {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

/** Seconds until the phone may try again (0 = not locked). */
export function pinLockedSeconds(phone: string): number {
  const k = key(phone);
  const e = failures.get(k);
  if (!e) return 0;
  if (e.lockedUntil > Date.now()) return Math.ceil((e.lockedUntil - Date.now()) / 1000);
  if (Date.now() - e.firstAt > PIN_LOCK_MS) failures.delete(k);
  return 0;
}

export function recordPinFailure(phone: string): void {
  const k = key(phone);
  const now = Date.now();
  const e = failures.get(k);
  if (!e || now - e.firstAt > PIN_LOCK_MS) {
    failures.set(k, { count: 1, firstAt: now, lockedUntil: 0 });
    return;
  }
  e.count += 1;
  if (e.count >= PIN_MAX_FAILURES) e.lockedUntil = now + PIN_LOCK_MS;
  if (failures.size > 20000) failures.clear();
}

export function clearPinFailures(phone: string): void {
  failures.delete(key(phone));
}

/**
 * Setting a first PIN on an EXISTING POS customer (who has points/history) proves
 * nothing about who owns the number — there is no OTP yet. Off unless explicitly enabled.
 */
export function existingCustomerClaimAllowed(): boolean {
  return process.env.PORTAL_ALLOW_CLAIM === 'true';
}

export const CLAIM_DISABLED_MESSAGE =
  'This number already has a K2 account. Ask the store to set your PIN at the counter.';
