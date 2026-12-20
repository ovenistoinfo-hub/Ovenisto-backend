/**
 * Deal Pricing & Eligibility Kernel
 *
 * Pure, dependency-free helpers — no Prisma, no Express. This is the single
 * source of truth for "is this deal live right now" / "what does it cost on
 * this channel" / "does this selection match the deal's real contents", reused
 * by deal.controller.ts (admin sanity checks) and deal.revalidate.ts (the
 * server-authoritative re-pricing that runs on every order). The frontend's
 * `src/lib/deals.ts` mirrors this logic for display purposes only — the server
 * copy here is what actually gets charged.
 */

import { ApiError } from '../../utils/ApiError.js';

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;

function pktNow(nowMs: number): Date {
  return new Date(nowMs + PKT_OFFSET_MS);
}

/** "YYYY-MM-DD" for the given instant, in Pakistan time (server runs UTC). */
function pktDateStr(nowMs: number): string {
  return pktNow(nowMs).toISOString().split('T')[0];
}

/** Minutes since PKT midnight for the given instant. */
function pktMinutesOfDay(nowMs: number): number {
  const d = pktNow(nowMs);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function toDateStr(d: Date | string): string {
  return typeof d === 'string' ? d.slice(0, 10) : d.toISOString().split('T')[0];
}

/** 0 = Sunday … 6 = Saturday, in Pakistan time. */
function pktWeekday(nowMs: number): number {
  return pktNow(nowMs).getUTCDay();
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Saturdays" / "Sat, Sun" / "Mon–Fri" — only used for the rejection message. */
function formatActiveDays(days: number[]): string {
  const sorted = [...new Set(days)].filter((d) => d >= 0 && d <= 6).sort((a, b) => a - b);
  if (sorted.length === 0 || sorted.length === 7) return 'every day';
  if (sorted.length === 1) return `${DAY_NAMES[sorted[0]]}s`;
  return sorted.map((d) => DAY_SHORT[d]).join(', ');
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// ── Shared shapes ──

export interface ChannelPriced {
  price: number | null | undefined;
  dineInPrice?: number | null;
  takeAwayPrice?: number | null;
  deliveryPrice?: number | null;
  foodpandaPrice?: number | null;
}

const ORDER_TYPE_TO_FIELD: Record<string, keyof ChannelPriced> = {
  'Dine In': 'dineInPrice',
  'Take Away': 'takeAwayPrice',
  'Delivery': 'deliveryPrice',
  'Foodpanda': 'foodpandaPrice',
};

/** dineIn/takeAway/delivery/foodpanda channel price, falling back to the base
 *  `price` — mirrors POS.tsx's resolvePrice. Uses `??` (not `||`) so a real
 *  channel price of 0 is honored, not treated as "unset". */
export function resolveChannelPrice(record: ChannelPriced, orderType: string | undefined): number {
  const field = orderType ? ORDER_TYPE_TO_FIELD[orderType] : undefined;
  const channelPrice = field ? record[field] : undefined;
  return channelPrice ?? record.price ?? 0;
}

/** The percentage half of the same idea, for the two deal formats that discount
 *  live menu prices instead of selling at a flat bundle price. A PERCENTAGE deal
 *  varies its discountPercent per channel; a BUY_X_GET_Y deal varies how much of
 *  the free item it covers (base 100 = genuinely free). */
export interface ChannelDiscounted {
  dineInPercent?: number | null;
  takeAwayPercent?: number | null;
  deliveryPercent?: number | null;
  foodpandaPercent?: number | null;
}

const ORDER_TYPE_TO_PERCENT_FIELD: Record<string, keyof ChannelDiscounted> = {
  'Dine In': 'dineInPercent',
  'Take Away': 'takeAwayPercent',
  'Delivery': 'deliveryPercent',
  'Foodpanda': 'foodpandaPercent',
};

/** Channel discount % for this order type, falling back to `base` when the
 *  channel has no override. `??` again, so an explicit 0 ("no discount on
 *  Foodpanda") is honored rather than falling through to the base figure.
 *  Always clamped to 0–100 — a stale row can hold anything. */
export function resolveChannelPercent(
  record: ChannelDiscounted,
  orderType: string | undefined,
  base: number,
): number {
  const field = orderType ? ORDER_TYPE_TO_PERCENT_FIELD[orderType] : undefined;
  const override = field ? record[field] : undefined;
  return Math.min(100, Math.max(0, override ?? base));
}

/** Whether a deal is orderable on this channel at all — a gate independent of
 *  price/percent overrides above. Every deal type carries these three
 *  booleans (no Foodpanda toggle — matches POS's own 3-channel order-type
 *  selector; Foodpanda deals aren't gated here). An unrecognized/missing
 *  order type is never blocked — the caller is responsible for knowing its
 *  own channel; this only rejects a channel the deal explicitly disabled. */
export interface ChannelAvailable {
  availableDineIn?: boolean;
  availableTakeaway?: boolean;
  availableDelivery?: boolean;
}

const ORDER_TYPE_TO_AVAILABILITY_FIELD: Record<string, keyof ChannelAvailable> = {
  'Dine In': 'availableDineIn',
  'Take Away': 'availableTakeaway',
  'Delivery': 'availableDelivery',
};

export function isDealAvailableForChannel(deal: ChannelAvailable, orderType: string | undefined): boolean {
  const field = orderType ? ORDER_TYPE_TO_AVAILABILITY_FIELD[orderType] : undefined;
  if (!field) return true;
  return deal[field] ?? true;
}

export interface DealComponentForPricing {
  id: string;
  menuItemId: string;
  variantId: string | null;
  qty: number;
}

export interface DealOptionItemForPricing {
  id: string;
  menuItemId: string;
  variantId: string | null;
  extraPrice: number;
}

export interface DealOptionGroupForPricing {
  id: string;
  label: string;
  minSelections: number;
  maxSelections: number;
  options: DealOptionItemForPricing[];
  /** null = an OPTION_COMBO (Customizable) group. Set = this group is one
   *  BUY_X_GET_Y side's "Customizable" mode — see resolveBogoSideMode. */
  bogoSide?: 'BUY' | 'GET' | null;
}

export interface BogoItemForPricing {
  role: 'BUY' | 'GET';
  menuItemId: string;
  variantId?: string | null;
  qty: number;
  displayOrder?: number;
}

/** One item the customer must buy, or one they get free. */
export interface BogoSideItem {
  menuItemId: string;
  variantId: string | null;
  qty: number;
}

export type DealTypeMember = 'COMBO' | 'OPTION_COMBO' | 'PERCENTAGE' | 'BUY_X_GET_Y' | 'PROMO_CODE' | 'MIN_SPEND';

export interface DealForPricing extends ChannelPriced, ChannelDiscounted, ChannelAvailable {
  id: string;
  type: DealTypeMember;
  isActive: boolean;
  status: string;
  validFrom: Date | string;
  validTo?: Date | string | null;
  startTime?: string | null;
  endTime?: string | null;
  /** 0 = Sunday … 6 = Saturday. Empty (or all seven) = every day. */
  activeDays?: number[];
  components?: DealComponentForPricing[];
  optionGroups?: DealOptionGroupForPricing[];
  // PERCENTAGE
  discountPercent?: number | null;
  applicableItems?: string[];
  applicableCategories?: string[];
  // BUY_X_GET_Y
  /** Every item on both sides of the offer, when the side is in "Fixed" mode.
   *  Empty on legacy rows, which carry their single item in the flat buy/get
   *  fields below instead. A side in "Customizable" mode instead has rows in
   *  `optionGroups` tagged with its `bogoSide` — see resolveBogoSideMode. */
  bogoItems?: BogoItemForPricing[];
  buyItemId?: string | null;
  /** Pins the "buy" side to one variant. Null = any variant qualifies (legacy rows). */
  buyVariantId?: string | null;
  buyQty?: number | null;
  getItemId?: string | null;
  /** Pins the free side to one variant. Null = any variant, capped at the cheapest one's price. */
  getVariantId?: string | null;
  getQty?: number | null;
  // PROMO_CODE / MIN_SPEND (formerly the single ORDER_DISCOUNT type)
  /** Whole-order discount floor — null/0 = no minimum spend required. */
  minSpend?: number | null;
  /** Flat Rs. off the order. Null = use discountPercent instead. */
  flatDiscount?: number | null;
  code?: string | null;
  /** Most a percentage may take off (one redemption). Null = no cap. */
  maxDiscount?: number | null;
}

export interface DealValidity {
  valid: boolean;
  reason?: string;
}

/** Is this deal sellable right now — active, not archived, inside its
 *  validFrom/validTo window and (if set) its startTime/endTime window.
 *  All date/time comparisons use Pakistan time, and the time window supports
 *  crossing midnight (e.g. 22:00–02:00). */
export function isDealCurrentlyValid(deal: DealForPricing, nowMs: number = Date.now()): DealValidity {
  if (deal.status === 'archived') return { valid: false, reason: 'This deal has been archived' };
  if (!deal.isActive) return { valid: false, reason: 'This deal is not currently active' };

  const today = pktDateStr(nowMs);
  const validFromStr = toDateStr(deal.validFrom);
  if (validFromStr > today) return { valid: false, reason: `This deal starts on ${validFromStr}` };

  if (deal.validTo) {
    const validToStr = toDateStr(deal.validTo);
    if (validToStr < today) return { valid: false, reason: 'This deal has expired' };
  }

  // Which weekday the deal is being asked about. A window that crosses midnight
  // still belongs to the day it opened on, so a "Saturday 23:00–03:00" deal is
  // the Saturday deal at 01:00 on Sunday — not a Sunday deal that was never set.
  const activeDays = deal.activeDays ?? [];
  if (activeDays.length > 0 && activeDays.length < 7) {
    const inMidnightTail =
      !!deal.startTime &&
      !!deal.endTime &&
      toMinutes(deal.startTime) > toMinutes(deal.endTime) &&
      pktMinutesOfDay(nowMs) < toMinutes(deal.endTime);
    const day = inMidnightTail ? (pktWeekday(nowMs) + 6) % 7 : pktWeekday(nowMs);
    if (!activeDays.includes(day)) {
      return { valid: false, reason: `This deal only runs on ${formatActiveDays(activeDays)}` };
    }
  }

  if (deal.startTime && deal.endTime) {
    const nowMinutes = pktMinutesOfDay(nowMs);
    const startMinutes = toMinutes(deal.startTime);
    const endMinutes = toMinutes(deal.endTime);
    const inWindow = startMinutes <= endMinutes
      ? nowMinutes >= startMinutes && nowMinutes < endMinutes
      : nowMinutes >= startMinutes || nowMinutes < endMinutes; // crosses midnight
    if (!inWindow) {
      return { valid: false, reason: `This deal is only available ${deal.startTime}–${deal.endTime}` };
    }
  }

  return { valid: true };
}

/** Splits `totalSavings` across `lineGrossAmounts` proportionally to each
 *  line's gross value, rounded to paisas, with the rounding remainder pushed
 *  onto the largest-weight line so the sum is always exactly `totalSavings`
 *  (clamped to >= 0). All-zero weights split evenly. */
export function allocateDealDiscount(totalSavings: number, lineGrossAmounts: number[]): number[] {
  if (lineGrossAmounts.length === 0) return [];
  const savings = Math.max(0, totalSavings);
  const weights = lineGrossAmounts.map((a) => Math.max(0, a));
  const totalWeight = weights.reduce((s, w) => s + w, 0);

  const shares = totalWeight > 0
    ? weights.map((w) => (savings * w) / totalWeight)
    : weights.map(() => savings / weights.length);

  const rounded = shares.map(round2);
  const remainder = round2(savings - rounded.reduce((s, v) => s + v, 0));

  let pivotIdx = 0;
  for (let i = 1; i < weights.length; i++) {
    if (weights[i] > weights[pivotIdx]) pivotIdx = i;
  }
  rounded[pivotIdx] = round2(rounded[pivotIdx] + remainder);
  return rounded;
}

export interface SubmittedDealPick {
  groupId?: string;
  menuItemId: string;
  variantId?: string | null;
  qty?: number;
}

export interface DealSelectionLine {
  menuItemId: string;
  variantId: string | null;
  qty: number;
  extraPrice: number;
}

/** Validates a client-submitted deal selection against the deal's REAL
 *  components/option groups and returns the normalized, trustworthy line
 *  list. Throws ApiError.badRequest on any tamper: an extra/missing/
 *  quantity-altered fixed-bundle component, an option pick outside its
 *  group's allow-list, or a group selection count outside min/maxSelections. */
export function validateDealSelection(deal: DealForPricing, submitted: SubmittedDealPick[]): DealSelectionLine[] {
  if (deal.type === 'COMBO') {
    const components = deal.components ?? [];
    if (submitted.length !== components.length) {
      throw ApiError.badRequest('Deal selection does not match this deal\'s fixed components');
    }
    return components.map((c) => {
      const match = submitted.find(
        (s) => s.menuItemId === c.menuItemId && (s.variantId ?? null) === (c.variantId ?? null)
      );
      if (!match) throw ApiError.badRequest('Deal selection does not match this deal\'s fixed components');
      const qty = match.qty ?? c.qty;
      if (qty !== c.qty) throw ApiError.badRequest('Deal component quantity cannot be changed');
      return { menuItemId: c.menuItemId, variantId: c.variantId ?? null, qty: c.qty, extraPrice: 0 };
    });
  }

  // OPTION_COMBO
  return validateOptionGroupSelection(deal.optionGroups ?? [], submitted);
}

/** Validates submitted picks against a set of option groups and returns the
 *  normalized, trustworthy line list — the shared primitive behind an
 *  OPTION_COMBO deal's groups (via validateDealSelection above) and a
 *  BUY_X_GET_Y side in "Customizable" mode (via deal.revalidate.ts, using
 *  resolveBogoOptionGroups's groups directly). Throws ApiError.badRequest on
 *  any tamper: a pick outside its group's allow-list, or a group selection
 *  count outside min/maxSelections. */
export function validateOptionGroupSelection(
  groups: DealOptionGroupForPricing[],
  submitted: SubmittedDealPick[],
): DealSelectionLine[] {
  const knownGroupIds = new Set(groups.map((g) => g.id));
  for (const s of submitted) {
    if (s.groupId && !knownGroupIds.has(s.groupId)) {
      throw ApiError.badRequest('Deal selection references an unknown option group');
    }
  }

  const lines: DealSelectionLine[] = [];
  for (const group of groups) {
    const picks = submitted.filter((s) => s.groupId === group.id);
    if (picks.length < group.minSelections || picks.length > group.maxSelections) {
      const need = group.minSelections === group.maxSelections
        ? `${group.minSelections}`
        : `${group.minSelections}-${group.maxSelections}`;
      throw ApiError.badRequest(`"${group.label}" requires ${need} selection(s)`);
    }
    for (const pick of picks) {
      const option = group.options.find(
        (o) => o.menuItemId === pick.menuItemId && (o.variantId ?? null) === (pick.variantId ?? null)
      );
      if (!option) throw ApiError.badRequest(`Selected item is not a valid choice for "${group.label}"`);
      const qty = Math.max(1, Math.trunc(pick.qty ?? 1));
      lines.push({ menuItemId: option.menuItemId, variantId: option.variantId ?? null, qty, extraPrice: option.extraPrice });
    }
  }
  return lines;
}

export interface CategorizedItem {
  menuItemId: string;
  categoryId: string | null;
}

/** Does this menu item/category qualify for a PERCENTAGE deal's
 *  discount? Matches if the item's id is in applicableItems, OR its category
 *  is in applicableCategories. Both lists empty never matches — an admin must
 *  explicitly scope the discount (enforced at the Zod layer too), so a
 *  misconfigured deal can't silently discount the entire menu. */
/** Flattens a Buy X Get Y deal into the two lists the rest of the code works
 *  with, regardless of which shape it was stored in.
 *
 *  A deal saved since the DealBogoItem relation existed carries every item
 *  there and may have several per side. A row written before it has exactly one
 *  item per side, held in the flat buyItemId/getItemId columns — those are read
 *  here so old deals keep working untouched. The relation wins whenever it has
 *  anything in it; the flat columns are only a mirror of its first row. */
export function resolveBogoSides(deal: DealForPricing): { buy: BogoSideItem[]; get: BogoSideItem[] } {
  const rows = deal.bogoItems ?? [];

  if (rows.length > 0) {
    const bySide = (role: 'BUY' | 'GET') =>
      rows
        .filter((r) => r.role === role)
        .slice()
        .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0))
        .map((r) => ({
          menuItemId: r.menuItemId,
          variantId: r.variantId ?? null,
          qty: Math.max(1, Math.trunc(r.qty || 1)),
        }));
    return { buy: bySide('BUY'), get: bySide('GET') };
  }

  const buy: BogoSideItem[] = deal.buyItemId
    ? [{
        menuItemId: deal.buyItemId,
        variantId: deal.buyVariantId ?? null,
        qty: Math.max(1, Math.trunc(deal.buyQty ?? 1)),
      }]
    : [];
  const get: BogoSideItem[] = deal.getItemId
    ? [{
        menuItemId: deal.getItemId,
        variantId: deal.getVariantId ?? null,
        qty: Math.max(1, Math.trunc(deal.getQty ?? 1)),
      }]
    : [];
  return { buy, get };
}

/** Is this Buy X Get Y side "Fixed" (a flat, all-required item list — today's
 *  only shape, unchanged) or "Customizable" (an option set the customer
 *  chooses from, admin-selectable per side)? A side is Customizable exactly
 *  when the deal's optionGroups relation has any row tagged with that
 *  bogoSide; every other case — DealBogoItem rows, or the legacy flat-column
 *  fallback — is Fixed, since neither existed before this feature. */
export function resolveBogoSideMode(deal: DealForPricing, side: 'BUY' | 'GET'): 'fixed' | 'customizable' {
  const groups = deal.optionGroups ?? [];
  return groups.some((g) => g.bogoSide === side) ? 'customizable' : 'fixed';
}

/** The option groups configured for a Buy X Get Y side in "Customizable"
 *  mode, sorted for stable display/validation order. Meaningless (always
 *  empty) for a side in "Fixed" mode — use resolveBogoSides for that side
 *  instead. */
export function resolveBogoOptionGroups(deal: DealForPricing, side: 'BUY' | 'GET'): DealOptionGroupForPricing[] {
  const groups = deal.optionGroups ?? [];
  return groups.filter((g) => g.bogoSide === side);
}

/** Does a submitted Buy X Get Y line satisfy the variant the deal pins it to?
 *
 *  A deal written since the *VariantId columns existed always pins both sides,
 *  so the submitted variant must match exactly. A legacy row pins nothing and
 *  means "any variant" — those pass here and are contained by capFreeUnitPrice
 *  on the giveaway side instead. */
export function matchesPinnedVariant(
  pinnedVariantId: string | null | undefined,
  submittedVariantId: string | null | undefined,
): boolean {
  if (!pinnedVariantId) return true;
  return submittedVariantId === pinnedVariantId;
}

/** How much of the free line the deal actually pays for.
 *
 *  A pinned deal gives away exactly the variant it names, so the whole line is
 *  free. An unpinned legacy deal could have meant any size, so it gives away no
 *  more than the cheapest one — a customer who takes a Large under an unpinned
 *  "get a pizza free" pays the difference over a Small rather than walking off
 *  with the priciest size at the restaurant's expense. */
export function capFreeUnitPrice(
  pinnedVariantId: string | null | undefined,
  submittedUnitPrice: number,
  cheapestVariantPrice: number,
): number {
  if (pinnedVariantId) return submittedUnitPrice;
  return Math.min(submittedUnitPrice, cheapestVariantPrice);
}

export interface OrderDiscountOutcome {
  valid: boolean;
  reason?: string;
  /** Rounded to paisas, never more than `subtotal`. Present only when valid. */
  amount?: number;
}

/** How much a PROMO_CODE or MIN_SPEND deal takes off a whole order, given the
 *  order's own (server-derived) subtotal. Agnostic to which of the two: both
 *  share the same minSpend/flatDiscount/discountPercent fields, and only
 *  differ in how resolveOrderDiscount looks them up (by code vs. auto-match).
 *  Callers check isDealCurrentlyValid and any code match/outlet-eligibility
 *  themselves — same division of labour as every other deal type in this
 *  file. Never trusts a client-sent amount. */
export function computeOrderDiscount(
  deal: DealForPricing,
  orderType: string | undefined,
  subtotal: number,
  /** What the discount is worked out on: the subtotal less any excluded dishes. */
  base: number = subtotal,
): OrderDiscountOutcome {
  const minSpend = deal.minSpend ?? 0;
  if (subtotal < minSpend) {
    return { valid: false, reason: `Spend at least Rs. ${minSpend} to use this offer` };
  }
  const amount = deal.flatDiscount != null
    ? deal.flatDiscount
    : base * (resolveChannelPercent(deal, orderType, deal.discountPercent ?? 0) / 100);
  return { valid: true, amount: round2(capDiscount(deal, Math.min(Math.max(0, amount), base))) };
}

export function capDiscount(deal: DealForPricing, amount: number): number {
  return deal.maxDiscount ? Math.min(amount, deal.maxDiscount) : amount;
}

export function isItemEligibleForDiscount(deal: DealForPricing, item: CategorizedItem): boolean {
  const items = deal.applicableItems ?? [];
  const categories = deal.applicableCategories ?? [];
  if (items.length === 0 && categories.length === 0) return false;
  if (items.includes(item.menuItemId)) return true;
  if (item.categoryId && categories.includes(item.categoryId)) return true;
  return false;
}

const DEAL_TYPE_TO_WIRE: Record<string, string> = {
  COMBO: 'combo',
  OPTION_COMBO: 'option_combo',
  PERCENTAGE: 'percentage',
  BUY_X_GET_Y: 'buy_x_get_y',
  PROMO_CODE: 'promo_code',
  MIN_SPEND: 'min_spend',
  // Legacy: ORDER_DISCOUNT was split into PROMO_CODE + MIN_SPEND.
  // Any old row still carrying the old enum value maps to promo_code so the
  // frontend's formatBadge lookup never receives an unknown type string.
  ORDER_DISCOUNT: 'promo_code',
};

/** Decimal → Number + enum-member → wire-string mapping for a Deal record
 *  (with or without nested components/optionGroups included). Prisma enums
 *  return the MEMBER name ("COMBO"), not the @map'd DB string — this is the
 *  same gotcha order.controller.ts's TYPE_TO_DISPLAY exists to fix. */
/** Why a customer may not use a tier-restricted deal, or null when they may (no restriction, or their tier is listed). */
export function dealTierBlock(dealTiers: string[] | null | undefined, customerTier: string | null | undefined): string | null {
  if (!dealTiers || dealTiers.length === 0) return null;
  if (!customerTier) return `This deal is for ${dealTiers.join(' / ')} members — add the customer first`;
  if (!dealTiers.some((t) => t.toLowerCase() === customerTier.toLowerCase())) return `This deal is for ${dealTiers.join(' / ')} members`;
  return null;
}

export function mapDealOut(deal: any): any {
  if (!deal) return deal;
  return {
    ...deal,
    type: DEAL_TYPE_TO_WIRE[deal.type] ?? deal.type,
    price: deal.price != null ? Number(deal.price) : null,
    dineInPrice: deal.dineInPrice != null ? Number(deal.dineInPrice) : null,
    takeAwayPrice: deal.takeAwayPrice != null ? Number(deal.takeAwayPrice) : null,
    deliveryPrice: deal.deliveryPrice != null ? Number(deal.deliveryPrice) : null,
    foodpandaPrice: deal.foodpandaPrice != null ? Number(deal.foodpandaPrice) : null,
    dineInPercent: deal.dineInPercent != null ? Number(deal.dineInPercent) : null,
    takeAwayPercent: deal.takeAwayPercent != null ? Number(deal.takeAwayPercent) : null,
    deliveryPercent: deal.deliveryPercent != null ? Number(deal.deliveryPercent) : null,
    foodpandaPercent: deal.foodpandaPercent != null ? Number(deal.foodpandaPercent) : null,
    discountPercent: deal.discountPercent != null ? Number(deal.discountPercent) : null,
    minSpend: deal.minSpend != null ? Number(deal.minSpend) : null,
    flatDiscount: deal.flatDiscount != null ? Number(deal.flatDiscount) : null,
    maxDiscount: deal.maxDiscount != null ? Number(deal.maxDiscount) : null,
    components: Array.isArray(deal.components)
      ? deal.components.map((c: any) => ({ ...c }))
      : undefined,
    optionGroups: Array.isArray(deal.optionGroups)
      ? deal.optionGroups.map((g: any) => ({
          ...g,
          options: Array.isArray(g.options)
            ? g.options.map((o: any) => ({ ...o, extraPrice: o.extraPrice != null ? Number(o.extraPrice) : 0 }))
            : [],
        }))
      : undefined,
  };
}

/** Public/self-order-safe mapping — strips internal channel prices
 *  (takeAway/delivery/foodpanda) and outletIds, and folds price down to a
 *  single customer-facing figure (dineIn, since self-order is always
 *  dine-in). Never expose mapDealOut()'s full shape on an unauthenticated
 *  route — mirrors self-order.controller.ts's getSelfOrderMenu warning.
 *
 *  `code`/`minSpend`/`flatDiscount` are stripped too. getSelfOrderDeals
 *  already filters PROMO_CODE/MIN_SPEND deals out entirely, so nothing
 *  carrying a real promo code should ever reach here — this is the second
 *  lock, so a future caller that forgets that filter still can't publish a
 *  working coupon code to an unauthenticated client. */
export function mapDealOutPublic(deal: any, orderType: string = 'Dine In'): any {
  const mapped = mapDealOut(deal);
  const {
    dineInPrice, takeAwayPrice, deliveryPrice, foodpandaPrice,
    dineInPercent, takeAwayPercent, deliveryPercent, foodpandaPercent,
    outletIds, status, code, minSpend, flatDiscount,
    // Limits and targeting stay private; the order itself enforces them.
    maxUses, maxUsesPerCustomer, usePeriod, customerGroups, priority, excludedCategories, excludedItems, availableWebsite, maxDiscount,
    ...rest
  } = mapped;

  const priceField = orderType ? ORDER_TYPE_TO_FIELD[orderType] : undefined;
  const channelPrice = priceField ? mapped[priceField] : undefined;

  const percentField = orderType ? ORDER_TYPE_TO_PERCENT_FIELD[orderType] : undefined;
  const channelPercent = percentField ? mapped[percentField] : undefined;

  return {
    ...rest,
    // Needed to price the cart: a minimum to show, a cap, and "Rs. off each" on a percentage-format deal.
    minOrder: minSpend ?? null,
    maxDiscount: maxDiscount ?? null,
    itemDiscount: mapped.type === 'percentage' ? (flatDiscount ?? null) : null,
    price: channelPrice ?? mapped.price,
    // The channel's percent override is folded into the single customer-facing percentage only for a PERCENTAGE deal — on a BUY_X_GET_Y row the same column means how much of the free item the deal covers.
    discountPercent:
      mapped.type === 'percentage' ? (channelPercent ?? mapped.discountPercent) : mapped.discountPercent,
  };
}
