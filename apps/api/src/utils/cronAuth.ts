import { timingSafeEqual } from 'node:crypto';

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Scheduler / admin-script authentication.
 *
 * Accepted:
 *  - `Authorization: Bearer $CRON_SECRET` — what Vercel Cron sends when CRON_SECRET is set.
 *  - `x-backup-secret: $BACKUP_SECRET` — for manual scripts (scripts/trigger-cloud-backup.sh etc.).
 *
 * NOT accepted: the `x-vercel-cron` header or a "vercel" User-Agent (both are trivially
 * spoofable), a `?secret=` query param (ends up in logs), or "no secret configured".
 */
export function isSchedulerRequest(request: { headers: Record<string, unknown> }): boolean {
  const cronSecret = process.env.CRON_SECRET;
  const auth = request.headers['authorization'];
  if (cronSecret && typeof auth === 'string' && safeEqual(auth, `Bearer ${cronSecret}`)) {
    return true;
  }
  const backupSecret = process.env.BACKUP_SECRET;
  const provided = request.headers['x-backup-secret'];
  if (backupSecret && typeof provided === 'string' && safeEqual(provided, backupSecret)) {
    return true;
  }
  return false;
}
