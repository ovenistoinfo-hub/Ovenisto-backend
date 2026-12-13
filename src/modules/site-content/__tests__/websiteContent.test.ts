import { describe, expect, it } from 'vitest';
import { EMPTY_WEBSITE_CONTENT, parseWebsiteContent, websiteContentSchema } from '../websiteContent.js';

describe('parseWebsiteContent', () => {
  it('returns the empty content for junk', () => {
    for (const raw of [null, undefined, 'x', 5, {}]) expect(parseWebsiteContent(raw)).toEqual(EMPTY_WEBSITE_CONTENT);
  });

  it('keeps good fields when others are bad', () => {
    const out = parseWebsiteContent({ brandName: ' Ovenisto ', logo: 'javascript:alert(1)', hero: { heading1: 'Hot', images: ['https://a.test/1.jpg', 'http://a.test/2.jpg', 7] } });
    expect(out.brandName).toBe('Ovenisto');
    expect(out.logo).toBeNull();
    expect(out.hero.heading1).toBe('Hot');
    expect(out.hero.images).toEqual(['https://a.test/1.jpg']);
  });

  it('refuses a save with a non-https image or too many photos', () => {
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, logo: 'http://a.test/l.png' }).success).toBe(false);
    const images = Array.from({ length: 6 }, (_, i) => `https://a.test/${i}.jpg`);
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, hero: { ...EMPTY_WEBSITE_CONTENT.hero, images } }).success).toBe(false);
  });
});
