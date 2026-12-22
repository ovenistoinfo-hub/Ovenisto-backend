import { describe, it, expect } from 'vitest';
import { updateSettingsSchema } from '../settings.schema.js';

describe('discountAlertPercent', () => {
  const ok = (v: unknown) => updateSettingsSchema.safeParse({ discountAlertPercent: v }).success;
  it('takes a whole percent, or null for no alert', () => {
    expect([0, 20, 99, null].map(ok)).toEqual([true, true, true, true]);
    expect(updateSettingsSchema.parse({ discountAlertPercent: null }).discountAlertPercent).toBeNull();
  });
  it('refuses anything else', () => expect([-1, 100, 12.5, '', '20'].map(ok)).toEqual([false, false, false, false, false]));
});
