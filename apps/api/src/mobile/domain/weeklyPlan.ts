import { addDaysYmd, istDateAt, istParts, weekdayOfYmd } from './time.js';

export type PlanSchedule = {
  dayOfWeek: number; // 0..6, IST — primary / legacy single day
  /** When set, reminders fire on every listed weekday (Mon curry + Wed boneless). */
  daysOfWeek?: number[];
  reminderMinutes: number; // minutes after midnight IST
  /** How many days before the plan day the reminder fires (0 = same day). */
  reminderLeadDays?: number;
  skipDates: string[];
  status: 'ACTIVE' | 'PAUSED';
};

export function scheduleDays(plan: Pick<PlanSchedule, 'dayOfWeek' | 'daysOfWeek'>): number[] {
  const multi = [...new Set((plan.daysOfWeek ?? []).filter((d) => d >= 0 && d <= 6))].sort((a, b) => a - b);
  return multi.length ? multi : [plan.dayOfWeek];
}

/** Days encoded on plan items (`dayOfWeek` per line); falls back to the plan’s single day. */
export function daysFromPlanItems(items: Array<{ dayOfWeek?: number | null }>, fallbackDay: number): number[] {
  const fromItems = [...new Set(items.map((i) => i.dayOfWeek).filter((d): d is number => d != null && d >= 0 && d <= 6))].sort(
    (a, b) => a - b
  );
  return fromItems.length ? fromItems : [fallbackDay];
}

/** Lines that apply on a given weekday (legacy plans: all lines belong to the plan day). */
export function itemsForWeekday<T extends { dayOfWeek?: number | null }>(items: T[], dayOfWeek: number, fallbackDay: number): T[] {
  const tagged = items.filter((i) => i.dayOfWeek != null);
  if (!tagged.length) return dayOfWeek === fallbackDay ? items : [];
  return items.filter((i) => i.dayOfWeek === dayOfWeek);
}

/** Next plan day (yyyy-MM-dd, IST) whose reminder instant is strictly after `now`. */
export function nextPlanOccurrence(plan: PlanSchedule, now: Date): { forDate: string; remindAt: Date } | null {
  if (plan.status !== 'ACTIVE') return null;
  const lead = plan.reminderLeadDays ?? 0;
  const days = scheduleDays(plan);
  const today = istParts(now).ymd;
  for (let i = 0; i < 7 * 9; i++) {
    const ymd = addDaysYmd(today, i);
    if (!days.includes(weekdayOfYmd(ymd))) continue;
    if (plan.skipDates.includes(ymd)) continue;
    const remindAt = istDateAt(addDaysYmd(ymd, -lead), plan.reminderMinutes);
    if (remindAt.getTime() > now.getTime()) return { forDate: ymd, remindAt };
  }
  return null;
}

/** Upcoming plan dates (for "skip a week" UI). */
export function upcomingPlanDates(plan: Pick<PlanSchedule, 'dayOfWeek' | 'daysOfWeek'>, now: Date, count = 4): string[] {
  const days = scheduleDays(plan);
  const today = istParts(now).ymd;
  const out: string[] = [];
  for (let i = 0; out.length < count && i < 7 * (count + 2); i++) {
    const ymd = addDaysYmd(today, i);
    if (days.includes(weekdayOfYmd(ymd))) out.push(ymd);
  }
  return out;
}

export function isValidYmd(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
