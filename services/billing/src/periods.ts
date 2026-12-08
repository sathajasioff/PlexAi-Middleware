import type { Plan } from '@plexai-mw/contracts';

export const PLAN_MONTHS: Record<Plan, number> = { '6_months': 6, '1_year': 12 };

/**
 * Calendar months in UTC, clamped to the last day of the target month:
 * Jan 31 + 1 month = Feb 28 (29 in leap years), Aug 31 + 6 months = Feb 28.
 */
export function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

/**
 * The period a payment buys. It starts at payment time, or when the user's current paid period
 * ends if they pay early (renewal / re-purchase), so no paid time is lost.
 */
export function periodFor(plan: Plan, paidAt: Date, currentEndsAt?: Date | null): { startsAt: Date; endsAt: Date } {
  const startsAt = currentEndsAt && currentEndsAt > paidAt ? currentEndsAt : paidAt;
  return { startsAt, endsAt: addMonths(startsAt, PLAN_MONTHS[plan]) };
}
