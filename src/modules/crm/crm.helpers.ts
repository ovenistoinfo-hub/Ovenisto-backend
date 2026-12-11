/**
 * CRM helpers: customer groups ("segments") are computed at read time from completed orders, never stored.
 * Pure (no DB) so they can be unit-tested.
 */

export type Segment = 'new' | 'vip' | 'regular' | 'atRisk' | 'lost';

export interface CrmConfig {
  newDays: number; // a first order this recently makes a customer New
  vipOrders: number; // this many completed orders makes a customer VIP
  vipSpend: number | null; // or this much spent (optional, off by default)
  atRiskDays: number; // no order for this long: At risk
  lostDays: number; // no order for this long: Lost (must be above atRiskDays)
}

export const DEFAULT_CRM_CONFIG: CrmConfig = { newDays: 30, vipOrders: 10, vipSpend: null, atRiskDays: 30, lostDays: 60 };

const DAY_MS = 86_400_000;
const PKT_MS = 5 * 60 * 60 * 1000;

const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 3650;

/** A branch's rules from `Settings.crmConfig`. Anything missing or invalid falls back to the defaults. */
export function readCrmConfig(raw: unknown): CrmConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CRM_CONFIG;
  const cfg: CrmConfig = {
    newDays: isPositiveInt(r.newDays) ? r.newDays : d.newDays,
    vipOrders: isPositiveInt(r.vipOrders) ? r.vipOrders : d.vipOrders,
    vipSpend: typeof r.vipSpend === 'number' && Number.isFinite(r.vipSpend) && r.vipSpend > 0 ? r.vipSpend : null,
    atRiskDays: isPositiveInt(r.atRiskDays) ? r.atRiskDays : d.atRiskDays,
    lostDays: isPositiveInt(r.lostDays) ? r.lostDays : d.lostDays,
  };
  // Two saved numbers that contradict each other: use the defaults for both rather than guess.
  if (cfg.lostDays <= cfg.atRiskDays) {
    cfg.atRiskDays = d.atRiskDays;
    cfg.lostDays = d.lostDays;
  }
  return cfg;
}

/** Error message for a bad save, or null when the input is fine. */
export function validateCrmConfig(input: unknown): string | null {
  const r = (input && typeof input === 'object' ? input : null) as Record<string, unknown> | null;
  if (!r) return 'CRM rules are required';
  for (const key of ['newDays', 'vipOrders', 'atRiskDays', 'lostDays'] as const) {
    if (!isPositiveInt(r[key])) return `${key} must be a whole number from 1 to 3650`;
  }
  if (r.vipSpend !== null && r.vipSpend !== undefined && !(typeof r.vipSpend === 'number' && r.vipSpend > 0)) {
    return 'vipSpend must be a number above 0, or empty';
  }
  if ((r.lostDays as number) <= (r.atRiskDays as number)) return 'Lost days must be more than At risk days';
  return null;
}

export interface SegmentStats {
  completedOrders: number;
  completedSpent: number;
  firstCompletedAt: Date | null;
  lastCompletedAt: Date | null;
}

/** PKT calendar day number of an instant: two instants on the same Pakistan day give the same number. */
const pktDay = (d: Date): number => Math.floor((d.getTime() + PKT_MS) / DAY_MS);

/**
 * Group of one customer. Order of checks: Lost, At risk, New, VIP, Regular.
 * "N days ago" is counted in whole PKT calendar days. A customer with no completed order has no group (null).
 */
export function segmentOf(stats: SegmentStats | null | undefined, now: Date, config: CrmConfig): Segment | null {
  if (!stats || stats.completedOrders < 1 || !stats.lastCompletedAt || !stats.firstCompletedAt) return null;
  const today = pktDay(now);
  const quiet = today - pktDay(stats.lastCompletedAt);
  const age = today - pktDay(stats.firstCompletedAt);
  if (quiet > config.lostDays) return 'lost';
  if (quiet > config.atRiskDays) return 'atRisk';
  if (age <= config.newDays) return 'new';
  if (stats.completedOrders >= config.vipOrders || (config.vipSpend !== null && stats.completedSpent >= config.vipSpend)) return 'vip';
  return 'regular';
}

export const SEGMENTS: Segment[] = ['vip', 'new', 'atRisk', 'regular', 'lost'];

export const isSegment = (v: unknown): v is Segment => typeof v === 'string' && (SEGMENTS as string[]).includes(v);

/** Whole PKT calendar days from `earlier` to `later`. */
export const pktDaysBetween = (later: Date, earlier: Date): number => pktDay(later) - pktDay(earlier);

/** What a save may store: only the known keys, so junk sent by a client never lands in the settings row. An empty object means "use the defaults". */
export function normalizeCrmConfigInput(input: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(input).length === 0) return {};
  return { newDays: input.newDays, vipOrders: input.vipOrders, vipSpend: input.vipSpend ?? null, atRiskDays: input.atRiskDays, lostDays: input.lostDays };
}

/** The CRM report scans every order in its range, so a range longer than this is refused. */
export const MAX_REPORT_DAYS = 366;

export function rangeTooLong(from: string, to: string): boolean {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  return days > MAX_REPORT_DAYS;
}

/** Staff tags on a customer: trimmed, one space between words, 30 characters, 10 at most, no repeats (any case). Null when a tag is not text or too long. */
export function normalizeTags(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string') return null;
    const tag = raw.trim().replace(/\s+/g, ' ');
    if (!tag) continue;
    if (tag.length > 30) return null;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out.length > 10 ? null : out;
}

/** A follow-up is overdue when it is open and due before today (PKT day). */
export function isOverdue(dueDate: string, today: string): boolean {
  return dueDate < today;
}

export interface CallRow {
  customerId: string;
  name: string;
  phone: string | null;
  segment: Segment | null;
  daysQuiet: number | null;
  totalSpent: number;
  followUp: { id: string; reason: string; dueDate: string; overdue: boolean; assignedTo: string | null } | null;
}

/**
 * One list to work through: planned calls first (earliest due first), then the suggestions, skipping anyone who
 * already has a planned call. Planned calls are never cut; suggestions are capped.
 */
export function buildCallList(planned: CallRow[], suggestions: CallRow[], suggestionLimit = 5): CallRow[] {
  const sortedPlanned = [...planned].sort((a, b) => (a.followUp!.dueDate < b.followUp!.dueDate ? -1 : a.followUp!.dueDate > b.followUp!.dueDate ? 1 : 0));
  const has = new Set(sortedPlanned.map((r) => r.customerId));
  return [...sortedPlanned, ...suggestions.filter((s) => !has.has(s.customerId)).slice(0, suggestionLimit)];
}
