/** Leave: the pure rules (tested). Dates are plain "YYYY-MM-DD" strings. */
import { z } from 'zod';

export const MAX_LEAVE_DAYS = 90;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD')
  .refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s); }, 'That date does not exist');

export const leaveSchema = z.object({
  leaveType: z.enum(['casual', 'sick', 'annual', 'emergency'], { errorMap: () => ({ message: 'Invalid leave type' }) }),
  startDate: day,
  endDate: day,
  reason: z.string().trim().min(1, 'A reason is required').max(500, 'The reason can be at most 500 letters'),
}).refine((l) => l.endDate >= l.startDate, 'endDate must be >= startDate')
  .refine((l) => (Date.parse(l.endDate) - Date.parse(l.startDate)) / 86_400_000 < MAX_LEAVE_DAYS, `One request can cover at most ${MAX_LEAVE_DAYS} days`);

interface Week { weekStart: string; shifts: { dayIndex: number; shiftType: string }[] }

/**
 * Leave days per calendar year, because each year has its own balance (30 Dec to 2 Jan takes from both). Days off don't count:
 * the published schedule decides, or the person's weekly day off where there is none. All days off still counts as one day.
 */
export function leaveDaysByYear(startDate: string, endDate: string, published: Week[], defaultOffDay: number): Map<number, number> {
  const days = new Map<number, number>();
  for (let ms = Date.parse(`${startDate}T00:00:00Z`); ms <= Date.parse(`${endDate}T00:00:00Z`); ms += 86_400_000) {
    const date = new Date(ms);
    const dayIndex = (date.getUTCDay() + 6) % 7; // 0 = Monday
    const monday = new Date(ms - dayIndex * 86_400_000).toISOString().slice(0, 10);
    const week = published.find((w) => w.weekStart === monday);
    const off = week
      ? week.shifts.find((s) => s.dayIndex === dayIndex)?.shiftType === 'off'
      : date.getUTCDay() === defaultOffDay;
    if (!off) days.set(date.getUTCFullYear(), (days.get(date.getUTCFullYear()) ?? 0) + 1);
  }
  if (days.size === 0) days.set(Number(startDate.slice(0, 4)), 1);
  return days;
}
