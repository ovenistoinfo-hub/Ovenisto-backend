import { describe, it, expect } from 'vitest';
import { billLines, orderDueAt, isOpenAt, computeDeliveryFee, normalizePkPhone, toWebsiteOrderStatus, WebsiteConfig, readWebsiteConfig, isAcceptingOrders, validateReservationSlot, toWebsiteReservationStatus, resolveBranchContact, parseLocation, resolveDeliveryLocation, parseWebsiteBookingType, attachDealTags, preOrderSignature, parseBearerToken, isUnverifiedEmailAccount, parseHours, parseMealHours, inHoursWindow, isServedAt, format12h, pktMinuteNow, listMealTimes, parseFirstOrderDiscount, firstOrderDiscountAmount, firstOrderLabel, pktSlotToMs, advanceBlock, validateEventDate, pktDateStr } from '../website.helpers.js';

describe('website.helpers.ts', () => {
  const dummyConfig: WebsiteConfig = {
    enabled: true,
    deliveryFee: 150,
    freeDeliveryAbove: 1000,
    minOrder: 500,
    prepTimeMinutes: 30,
    travelTimeMinutes: 20,
    reservationsEnabled: true,
    location: null,
    hours: null,
    mealHours: {},
    onlinePayment: false,
    firstOrderDiscount: { enabled: false, percent: 0 },
  };

  describe('computeDeliveryFee', () => {
    it('returns 0 for Take Away', () => {
      expect(computeDeliveryFee('Take Away', dummyConfig, 500)).toBe(0);
    });

  describe('customer bill', () => {
    it('charges each line after its deal saving', () => {
      expect(billLines([{ name: 'Pizza', qty: 2, price: 1000, discount: 250.5, modifiers: ['Cheese'], dealName: 'Duo' }, { name: 'Cola', qty: 1, price: '120' }])).toEqual([
        { name: 'Pizza', qty: 2, amount: 1749.5, modifiers: ['Cheese'], dealName: 'Duo' },
        { name: 'Cola', qty: 1, amount: 120, modifiers: [], dealName: null },
      ]);
    });
    it('promises cooking plus travel, then shows the real delivery time', () => {
      const createdAt = new Date('2026-12-29T14:00:00Z');
      const at = (type: string, status: string, delivered?: Date) => orderDueAt({ type, status, createdAt }, delivered, dummyConfig);
      expect(at('DELIVERY', 'PENDING')).toEqual({ at: new Date('2026-12-29T14:50:00Z'), estimated: true });
      expect(at('TAKE_AWAY', 'PREPARING')).toEqual({ at: new Date('2026-12-29T14:30:00Z'), estimated: true });
      const done = new Date('2026-12-29T14:41:00Z');
      expect(at('DELIVERY', 'COMPLETED', done)).toEqual({ at: done, estimated: false });
      expect(at('TAKE_AWAY', 'COMPLETED')).toBeNull();
      expect(at('DELIVERY', 'CANCELLED')).toBeNull();
    });
  });

  describe('resolveBranchContact', () => {
    const out = { address: 'Out Addr', phone: 'Out Phone', email: 'out@email', city: 'Out City' };
    const set = { outletId: 'o1', address: 'Set Addr', phone: 'Set Phone', email: 'set@email' };

    it('Settings wins over Outlet', () => {
      const res = resolveBranchContact(out, set, 'o1');
      expect(res.address).toBe('Set Addr');
      expect(res.phone).toBe('Set Phone');
      expect(res.email).toBe('set@email');
      expect(res.city).toBe('Out City');
    });

    it('blank Settings value falls back to Outlet', () => {
      const blankSet = { outletId: 'o1', address: '', phone: '   ', email: null };
      const res = resolveBranchContact(out, blankSet, 'o1');
      expect(res.address).toBe('Out Addr');
      expect(res.phone).toBe('Out Phone');
      expect(res.email).toBe('out@email');
      expect(res.city).toBe('Out City');
    });

    it('another branch\'s Settings row is ignored', () => {
      const res = resolveBranchContact(out, set, 'o2'); // target is o2, settings is for o1
      expect(res.address).toBe('Out Addr');
      expect(res.phone).toBe('Out Phone');
      expect(res.email).toBe('out@email');
      expect(res.city).toBe('Out City');
    });

    it('all empty gives nulls', () => {
      const emptyOut = { address: '', phone: null, email: '   ', city: undefined };
      const res = resolveBranchContact(emptyOut, null, 'o1');
      expect(res.address).toBe(null);
      expect(res.phone).toBe(null);
      expect(res.email).toBe(null);
      expect(res.city).toBe(null);
    });
  });

    it('returns deliveryFee for Delivery if under freeDeliveryAbove', () => {
      expect(computeDeliveryFee('Delivery', dummyConfig, 500)).toBe(150);
    });

    it('returns 0 for Delivery if at or above freeDeliveryAbove', () => {
      expect(computeDeliveryFee('Delivery', dummyConfig, 1000)).toBe(0);
      expect(computeDeliveryFee('Delivery', dummyConfig, 1500)).toBe(0);
    });

    it('always returns deliveryFee if freeDeliveryAbove is null', () => {
      const config = { ...dummyConfig, freeDeliveryAbove: null };
      expect(computeDeliveryFee('Delivery', config, 5000)).toBe(150);
    });
  });

  describe('normalizePkPhone', () => {
    it('normalizes valid PK numbers to formatted format', () => {
      expect(normalizePkPhone('0300-1234567')).toBe('0300-1234567');
      expect(normalizePkPhone('03001234567')).toBe('0300-1234567');
      expect(normalizePkPhone('+92 300 1234567')).toBe('0300-1234567');
      expect(normalizePkPhone('923001234567')).toBe('0300-1234567');
    });

    it('returns null for invalid numbers', () => {
      expect(normalizePkPhone('04235711234')).toBe(null);
      expect(normalizePkPhone('0300123')).toBe(null);
      expect(normalizePkPhone('')).toBe(null);
    });
  });

  describe('toWebsiteOrderStatus', () => {
    it('maps CANCELLED to cancelled', () => {
      expect(toWebsiteOrderStatus({ status: 'CANCELLED', type: 'DELIVERY' }, null)).toBe('cancelled');
    });

    it('maps PENDING to accepted if acceptedById is present, else pending', () => {
      expect(toWebsiteOrderStatus({ status: "PENDING", acceptedById: 'staff1', type: 'DELIVERY' }, null)).toBe('accepted');
      expect(toWebsiteOrderStatus({ status: "PENDING", acceptedById: null, type: 'DELIVERY' }, null)).toBe('pending');
    });

    it('maps SCHEDULED to accepted', () => {
      expect(toWebsiteOrderStatus({ status: 'SCHEDULED', type: 'DELIVERY' }, null)).toBe('accepted');
    });

    it('maps PREPARING to preparing', () => {
      expect(toWebsiteOrderStatus({ status: 'PREPARING', type: 'DELIVERY' }, null)).toBe('preparing');
    });

    it('maps READY based on type and assignment', () => {
      expect(toWebsiteOrderStatus({ status: 'READY', type: 'DELIVERY' }, 'dispatched')).toBe('out_for_delivery');
      expect(toWebsiteOrderStatus({ status: 'READY', type: 'TAKE_AWAY' }, 'dispatched')).toBe('ready');
      expect(toWebsiteOrderStatus({ status: 'READY', type: 'DELIVERY' }, null)).toBe('ready');
    });

    it('maps COMPLETED to completed', () => {
      expect(toWebsiteOrderStatus({ status: 'COMPLETED', type: 'DELIVERY' }, null)).toBe('completed');
    });

    it('maps anything else to pending', () => {
      expect(toWebsiteOrderStatus({ status: 'UNKNOWN_STATUS', type: 'DELIVERY' }, null)).toBe('pending');
    });

    it('maps AWAITING_PAYMENT to awaiting_payment', () => {
      expect(toWebsiteOrderStatus({ status: 'AWAITING_PAYMENT', type: 'DELIVERY' }, null)).toBe('awaiting_payment');
    });
  });

  describe('readWebsiteConfig', () => {
    it('returns defaults for empty or invalid input', () => {
      const def = readWebsiteConfig(null);
      expect(def.enabled).toBe(false);
      expect(def.deliveryFee).toBe(0);
      expect(def.hours).toBeNull();
    });

    it('reads opening hours', () => {
      expect(readWebsiteConfig({ hours: { open: '12:00', close: '00:00' } }).hours).toEqual({ open: '12:00', close: '00:00' });
    });
  });

  describe('parseHours', () => {
    it('keeps two valid, different HH:mm times (close may be after midnight)', () => {
      expect(parseHours({ open: '11:30', close: '23:00' })).toEqual({ open: '11:30', close: '23:00' });
      expect(parseHours({ open: '18:00', close: '02:00' })).toEqual({ open: '18:00', close: '02:00' });
    });
    it('returns null for anything else', () => {
      expect(parseHours(null)).toBeNull();
      expect(parseHours({ open: '12:00' })).toBeNull();
      expect(parseHours({ open: '12:00', close: '12:00' })).toBeNull();
      expect(parseHours({ open: '9:00', close: '22:00' })).toBeNull();
      expect(parseHours({ open: '12:00', close: '24:00' })).toBeNull();
    });
  });

  describe('meal serving times', () => {
    const breakfast = { open: '08:00', close: '11:00' };
    const dinner = { open: '19:00', close: '02:00' };
    const mealHours = { bf: breakfast, dn: dinner };

    it('reads only valid mealHours entries', () => {
      expect(parseMealHours({ bf: breakfast, bad: { open: '8:00', close: '11:00' }, x: null })).toEqual({ bf: breakfast });
      expect(parseMealHours([breakfast])).toEqual({});
      expect(readWebsiteConfig({ mealHours: { dn: dinner } }).mealHours).toEqual({ dn: dinner });
      expect(readWebsiteConfig(null).mealHours).toEqual({});
    });

    it('checks a window, including one past midnight', () => {
      expect(inHoursWindow(breakfast, 8 * 60)).toBe(true);
      expect(inHoursWindow(breakfast, 11 * 60)).toBe(false);
      expect(inHoursWindow(dinner, 23 * 60)).toBe(true);
      expect(inHoursWindow(dinner, 60)).toBe(true);
      expect(inHoursWindow(dinner, 2 * 60)).toBe(false);
      expect(inHoursWindow(dinner, 12 * 60)).toBe(false);
    });

    it('serves untagged dishes and dishes with an all-day meal type at any time', () => {
      expect(isServedAt([], mealHours, 13 * 60)).toBe(true);
      expect(isServedAt(['bf', 'allday'], mealHours, 13 * 60)).toBe(true);
    });

    it('serves a tagged dish only inside one of its windows', () => {
      expect(isServedAt(['bf'], mealHours, 9 * 60)).toBe(true);
      expect(isServedAt(['bf'], mealHours, 13 * 60)).toBe(false);
      expect(isServedAt(['bf', 'dn'], mealHours, 20 * 60)).toBe(true);
      expect(isServedAt(['bf', 'dn'], mealHours, 15 * 60)).toBe(false);
    });

    it('lists a branch\'s timed meals in serving order', () => {
      const types = [{ id: 'dn', name: 'Dinner' }, { id: 'bf', name: 'Breakfast' }, { id: 'all', name: 'All-Day Dining' }];
      expect(listMealTimes(types, mealHours)).toEqual([
        { name: 'Breakfast', open: '08:00', close: '11:00' },
        { name: 'Dinner', open: '19:00', close: '02:00' },
      ]);
    });

    it('formats 12-hour times and reads the PKT clock', () => {
      expect(format12h('08:00')).toBe('8:00 AM');
      expect(format12h('00:30')).toBe('12:30 AM');
      expect(format12h('19:05')).toBe('7:05 PM');
      expect(pktMinuteNow(Date.UTC(2026, 9, 11, 20, 15))).toBe(1 * 60 + 15); // 20:15 UTC = 01:15 PKT
    });
  });

  describe('isAcceptingOrders', () => {
    it('returns true only if all flags are true', () => {
      expect(isAcceptingOrders({ outletActive: true, onlineOrders: true, config: { ...dummyConfig, enabled: true } })).toBe(true);
      expect(isAcceptingOrders({ outletActive: false, onlineOrders: true, config: { ...dummyConfig, enabled: true } })).toBe(false);
      expect(isAcceptingOrders({ outletActive: true, onlineOrders: false, config: { ...dummyConfig, enabled: true } })).toBe(false);
      expect(isAcceptingOrders({ outletActive: true, onlineOrders: true, config: { ...dummyConfig, enabled: false } })).toBe(false);
    });
  });

  describe('validateReservationSlot', () => {
    const nowMs = new Date('2026-09-29T15:00:00.000Z').getTime();

    it('accepts a valid future slot', () => {
      expect(validateReservationSlot({ date: '2026-09-30', time: '14:00', nowMs })).toBe(null);
    });

    it('rejects an earlier slot today (PKT)', () => {
      expect(validateReservationSlot({ date: '2026-09-29', time: '19:00', nowMs })).toBe('Cannot book in the past');
    });

    it('rejects a slot that is future in UTC but past in PKT', () => {
      expect(validateReservationSlot({ date: '2026-09-29', time: '18:00', nowMs })).toBe('Cannot book in the past');
    });

    it('rejects exactly current minute', () => {
      expect(validateReservationSlot({ date: '2026-09-29', time: '20:00', nowMs })).toBe('Cannot book in the past');
    });

    it('accepts later today', () => {
      expect(validateReservationSlot({ date: '2026-09-29', time: '21:00', nowMs })).toBe(null);
    });

    it('rejects > maxAdvanceDays', () => {
      expect(validateReservationSlot({ date: '2026-11-29', time: '12:00', nowMs, maxAdvanceDays: 60 })).toBe('Cannot book more than 60 days in advance');
    });

    it('accepts exactly maxAdvanceDays', () => {
      expect(validateReservationSlot({ date: '2026-11-28', time: '12:00', nowMs, maxAdvanceDays: 60 })).toBe(null);
    });

    it('rejects bad date format', () => {
      expect(validateReservationSlot({ date: '2026-02-30', time: '12:00', nowMs })).toBe('Invalid calendar date');
      expect(validateReservationSlot({ date: '02-30-2026', time: '12:00', nowMs })).toBe('Invalid date format (YYYY-MM-DD)');
    });

    it('rejects bad time format', () => {
      expect(validateReservationSlot({ date: '2026-09-30', time: '7pm', nowMs })).toBe('Invalid time format (HH:mm)');
      expect(validateReservationSlot({ date: '2026-09-30', time: '24:00', nowMs })).toBe('Invalid time format (HH:mm)');
    });
  });

  describe('toWebsiteReservationStatus', () => {
    it('maps correctly', () => {
      expect(toWebsiteReservationStatus('pending')).toBe('pending');
      expect(toWebsiteReservationStatus('confirmed')).toBe('confirmed');
      expect(toWebsiteReservationStatus('seated')).toBe('seated');
      expect(toWebsiteReservationStatus('completed')).toBe('completed');
      expect(toWebsiteReservationStatus('cancelled')).toBe('cancelled');
      expect(toWebsiteReservationStatus('noShow')).toBe('no_show');
      expect(toWebsiteReservationStatus('unknown_status_xyz')).toBe('pending');
    });
  });

  describe('parseLocation', () => {
    it('parses valid object', () => {
      expect(parseLocation({ lat: 31.47, lng: 74.3 })).toEqual({ lat: 31.47, lng: 74.3 });
    });
    it('parses numeric strings', () => {
      expect(parseLocation({ lat: "31.47", lng: "74.3" })).toEqual({ lat: 31.47, lng: 74.3 });
    });
    it('rejects out of range', () => {
      expect(parseLocation({ lat: 91, lng: 0 })).toBeNull();
      expect(parseLocation({ lat: 0, lng: 181 })).toBeNull();
    });
    it('rejects (0,0)', () => {
      expect(parseLocation({ lat: 0, lng: 0 })).toBeNull();
    });
    it('rejects missing or garbage', () => {
      expect(parseLocation(null)).toBeNull();
      expect(parseLocation("string")).toBeNull();
      expect(parseLocation(123)).toBeNull();
      expect(parseLocation([])).toBeNull();
      expect(parseLocation({ lat: 31 })).toBeNull();
    });
  });

  describe('resolveDeliveryLocation', () => {
    it('returns point for Delivery with valid point', () => {
      expect(resolveDeliveryLocation('Delivery', { lat: 31.47, lng: 74.3 })).toEqual({ lat: 31.47, lng: 74.3 });
    });
    it('returns null for Take Away with valid point', () => {
      expect(resolveDeliveryLocation('Take Away', { lat: 31.47, lng: 74.3 })).toBeNull();
    });
    it('returns null for Delivery with invalid point', () => {
      expect(resolveDeliveryLocation('Delivery', { lat: 0, lng: 0 })).toBeNull();
      expect(resolveDeliveryLocation('Delivery', null)).toBeNull();
      expect(resolveDeliveryLocation('Delivery', { lat: 91, lng: 0 })).toBeNull();
    });
    it('returns null for Dine In', () => {
      expect(resolveDeliveryLocation('Dine In', { lat: 31.47, lng: 74.3 })).toBeNull();
    });
  });

  describe('parseWebsiteBookingType', () => {
    it('accepts the three booking channels and nothing else', () => {
      expect(parseWebsiteBookingType('Dine In')).toBe('Dine In');
      expect(parseWebsiteBookingType('Take Away')).toBe('Take Away');
      expect(parseWebsiteBookingType('Delivery')).toBe('Delivery');
      expect(parseWebsiteBookingType('Foodpanda')).toBeNull();
      expect(parseWebsiteBookingType(undefined)).toBeNull();
    });
  });

  describe('attachDealTags', () => {
    const plain = { menuItemId: 'p1', variantId: null, dealLineId: null, name: 'Fries' };

    it('puts an option-combo pick back in its group', () => {
      const priced = [{ menuItemId: 'm1', variantId: 'v1', dealLineId: 'L1', name: 'Combo: Burger' }];
      const request = [{ menuItemId: 'm1', variantId: 'v1', dealLineId: 'L1', dealGroupId: 'g-main' }];
      expect(attachDealTags(priced, request)[0]).toMatchObject({ dealGroupId: 'g-main', dealRole: null });
    });

    it('restores the BUY/GET side of a Buy X Get Y line', () => {
      const priced = [
        { menuItemId: 'pizza', variantId: 'L', dealLineId: 'B1' },
        { menuItemId: 'drink', variantId: null, dealLineId: 'B1' },
      ];
      const request = [
        { menuItemId: 'drink', variantId: undefined, dealLineId: 'B1', dealRole: 'get' as const },
        { menuItemId: 'pizza', variantId: 'L', dealLineId: 'B1', dealRole: 'buy' as const },
      ];
      const tagged = attachDealTags(priced, request);
      expect(tagged[0].dealRole).toBe('buy');
      expect(tagged[1].dealRole).toBe('get');
    });

    it('gives two identical items in one deal line two different request rows', () => {
      const priced = [
        { menuItemId: 'can', variantId: null, dealLineId: 'L2' },
        { menuItemId: 'can', variantId: null, dealLineId: 'L2' },
      ];
      const request = [
        { menuItemId: 'can', variantId: null, dealLineId: 'L2', dealGroupId: 'g-drink-1' },
        { menuItemId: 'can', variantId: null, dealLineId: 'L2', dealGroupId: 'g-drink-2' },
      ];
      expect(attachDealTags(priced, request).map(l => l.dealGroupId)).toEqual(['g-drink-1', 'g-drink-2']);
    });

    it('leaves plain lines and unmatched deal lines untouched', () => {
      const orphan = { menuItemId: 'x', variantId: null, dealLineId: 'L9' };
      const tagged = attachDealTags([plain, orphan], [{ menuItemId: 'y', variantId: null, dealLineId: 'L9', dealGroupId: 'g' }]);
      expect(tagged[0]).toBe(plain);
      expect(tagged[1]).toBe(orphan);
    });
  });

  describe('preOrderSignature', () => {
    // What the website sends vs. what a reservation stores for the same cart.
    const sent = [
      { menuItemId: 'zinger', qty: 1, modifierIds: ['cheese', 'mayo'] },
      { menuItemId: 'tikka', variantId: 'med', qty: 1, dealId: 'duo', dealLineId: 'client-1' },
    ];
    const stored = [
      { menuItemId: 'tikka', variantId: 'med', qty: 1, dealId: 'duo', dealLineId: 'server-kept', price: 999 },
      { menuItemId: 'zinger', variantId: null, qty: 1, dealId: null, modifierIds: [{ modifierId: 'mayo', qty: 1 }, { modifierId: 'cheese', qty: 1 }] },
    ];

    it('matches the same cart in either shape and order', () => {
      expect(preOrderSignature(stored)).toBe(preOrderSignature(sent));
    });

    it('treats no pre-order and an empty one alike', () => {
      expect(preOrderSignature(null)).toBe(preOrderSignature([]));
    });

    it('differs when a qty, size, modifier or deal changes', () => {
      const base = preOrderSignature(sent);
      expect(preOrderSignature([{ ...sent[0], qty: 2 }, sent[1]])).not.toBe(base);
      expect(preOrderSignature([sent[0], { ...sent[1], variantId: 'large' }])).not.toBe(base);
      expect(preOrderSignature([{ ...sent[0], modifierIds: ['cheese'] }, sent[1]])).not.toBe(base);
      expect(preOrderSignature([sent[0], { ...sent[1], dealId: null }])).not.toBe(base);
      expect(preOrderSignature([sent[0]])).not.toBe(base);
    });
  });

  describe('parseBearerToken', () => {
    it('returns the token from a Bearer header', () => {
      expect(parseBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
      expect(parseBearerToken('bearer  abc ')).toBe('abc');
    });

    it('returns null when there is no usable token', () => {
      expect(parseBearerToken(undefined)).toBeNull();
      expect(parseBearerToken('')).toBeNull();
      expect(parseBearerToken('Bearer ')).toBeNull();
      expect(parseBearerToken('Basic abc')).toBeNull();
      expect(parseBearerToken('Bearer a b')).toBeNull();
    });
  });

  describe('isUnverifiedEmailAccount', () => {
    it('flags only email + password accounts without a verified email', () => {
      expect(isUnverifiedEmailAccount({ email_verified: false, firebase: { sign_in_provider: 'password' } })).toBe(true);
      expect(isUnverifiedEmailAccount({ firebase: { sign_in_provider: 'password' } })).toBe(true);
      expect(isUnverifiedEmailAccount({ email_verified: true, firebase: { sign_in_provider: 'password' } })).toBe(false);
      expect(isUnverifiedEmailAccount({ email_verified: false, firebase: { sign_in_provider: 'google.com' } })).toBe(false);
      expect(isUnverifiedEmailAccount({ firebase: { sign_in_provider: 'phone' } })).toBe(false);
    });
  });

  describe('readWebsiteConfig onlinePayment', () => {
    it('is off unless the branch switched it on', () => {
      expect(readWebsiteConfig(null).onlinePayment).toBe(false);
      expect(readWebsiteConfig({}).onlinePayment).toBe(false);
      expect(readWebsiteConfig({ onlinePayment: true }).onlinePayment).toBe(true);
      expect(readWebsiteConfig({ onlinePayment: 'true' }).onlinePayment).toBe(true);
      expect(readWebsiteConfig({ onlinePayment: 'yes' }).onlinePayment).toBe(false);
    });
  });

  describe('first-order discount', () => {
    it('parses the branch offer and turns a bad percent off', () => {
      expect(parseFirstOrderDiscount({ enabled: true, percent: 15 })).toEqual({ enabled: true, percent: 15 });
      expect(parseFirstOrderDiscount({ enabled: 'true', percent: '10' })).toEqual({ enabled: true, percent: 10 });
      expect(parseFirstOrderDiscount({ enabled: true, percent: 0 })).toEqual({ enabled: false, percent: 0 });
      expect(parseFirstOrderDiscount({ enabled: true, percent: 95 })).toEqual({ enabled: false, percent: 0 });
      expect(parseFirstOrderDiscount(null)).toEqual({ enabled: false, percent: 0 });
      expect(readWebsiteConfig({ firstOrderDiscount: { enabled: true, percent: 15 } }).firstOrderDiscount).toEqual({ enabled: true, percent: 15 });
      expect(readWebsiteConfig({}).firstOrderDiscount).toEqual({ enabled: false, percent: 0 });
    });

    it('rounds the amount to whole rupees and names it', () => {
      expect(firstOrderDiscountAmount(2411, 15)).toBe(362);
      expect(firstOrderDiscountAmount(1000, 10)).toBe(100);
      expect(firstOrderLabel(15)).toBe('First order 15% off');
    });
  });

  describe('advance-order dishes', () => {
    const now = Date.UTC(2026, 9, 14, 7, 0); // 12:00 PM PKT, 2026-10-14
    const roast = { name: 'Full Roast', advanceHours: 24 };

    it('turns a PKT slot into a timestamp', () => {
      expect(pktSlotToMs('2026-10-14', '12:00')).toBe(now);
    });

    it('lets an ordinary dish through and blocks an advance dish ordered for now', () => {
      expect(advanceBlock({ name: 'Zinger', advanceHours: null }, null, now, 'h')).toBeNull();
      expect(advanceBlock(roast, null, now, 'Remove it.')).toBe('"Full Roast" must be ordered at least 24 hours ahead. Remove it.');
      expect(advanceBlock({ name: 'Bucket', advanceHours: 1 }, null, now, 'h')).toBe('"Bucket" must be ordered at least 1 hour ahead. h');
    });

    it('checks a booking against the lead time', () => {
      expect(advanceBlock(roast, pktSlotToMs('2026-10-15', '12:00'), now, 'h')).toBeNull();
      expect(advanceBlock(roast, pktSlotToMs('2026-10-15', '11:59'), now, 'h')).not.toBeNull();
    });
  });

  describe('validateEventDate', () => {
    const now = Date.UTC(2026, 9, 14, 7, 0);

    it('takes tomorrow up to a year ahead', () => {
      expect(validateEventDate('2026-10-15', now)).toBeNull();
      expect(validateEventDate('2027-10-14', now)).toBeNull();
      expect(validateEventDate('2026-10-14', now)).toBe('Pick a date from tomorrow onwards');
      expect(validateEventDate('2027-10-15', now)).toBe('Pick a date within the next year');
      expect(validateEventDate('2026-02-30', now)).toBe('Invalid date');
      expect(validateEventDate('15-10-2026', now)).toBe('Invalid date');
    });
  });
});

describe('pktDateStr', () => {
  it('rolls to the next day at 19:00 UTC (midnight PKT)', () => {
    expect(pktDateStr(Date.UTC(2026, 9, 24, 18, 59))).toBe('2026-10-24');
    expect(pktDateStr(Date.UTC(2026, 9, 24, 19, 0))).toBe('2026-10-25');
  });
});

describe('normalizePkPhone for a Firebase phone claim', () => {
  it('turns +92 numbers into the stored 03XX-XXXXXXX form', () => {
    expect(normalizePkPhone('+923001234567')).toBe('0300-1234567');
    expect(normalizePkPhone(undefined)).toBeNull();
    expect(normalizePkPhone('+14155550123')).toBeNull();
  });
});

describe('isOpenAt', () => {
  const late = { open: '10:00', close: '02:00' };
  it('is closed in the morning before opening, open past midnight', () => {
    expect(isOpenAt(late, 7 * 60 + 11)).toBe(false);
    expect(isOpenAt(late, 10 * 60)).toBe(true);
    expect(isOpenAt(late, 60)).toBe(true);
    expect(isOpenAt(late, 2 * 60)).toBe(false);
  });
  it('a branch without hours is always open', () => expect(isOpenAt(null, 0)).toBe(true));
});

describe('travelTimeMinutes', () => {
  it('is 20 until a branch sets it, and 0 is kept', () => {
    expect(readWebsiteConfig({}).travelTimeMinutes).toBe(20);
    expect(readWebsiteConfig({ travelTimeMinutes: 0 }).travelTimeMinutes).toBe(0);
    expect(readWebsiteConfig({ travelTimeMinutes: 35 }).travelTimeMinutes).toBe(35);
  });
});
