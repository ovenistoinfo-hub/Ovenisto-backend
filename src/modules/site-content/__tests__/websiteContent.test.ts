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

  it('normalises WhatsApp numbers and drops bad links and numbers', () => {
    const id = '11111111-1111-1111-1111-111111111111';
    const out = parseWebsiteContent({ whatsapp: { [id]: '+92 300 1234567', other: '123' }, social: { facebook: 'https://www.facebook.com/ovenisto', instagram: 'https://evil.test/x' } });
    expect(out.whatsapp).toEqual({ [id]: '03001234567' });
    expect(out.social.facebook).toBe('https://www.facebook.com/ovenisto');
    expect(out.social.instagram).toBe('');
  });

  it('accepts a save without social or whatsapp, and refuses a wrong link', () => {
    const { social, whatsapp, announcement: _announcement, faqs: _faqs, banners: _banners, home: _home, legal: _legal, ...older } = EMPTY_WEBSITE_CONTENT;
    expect(websiteContentSchema.safeParse(older).success).toBe(true);
    expect(websiteContentSchema.safeParse({ ...older, social: { ...social, tiktok: 'javascript:alert(1)' } }).success).toBe(false);
    expect(websiteContentSchema.safeParse({ ...older, whatsapp: { ...whatsapp, '11111111-1111-1111-1111-111111111111': '021-1234567' } }).success).toBe(false);
  });

  it('keeps an announcement that links inside the website only', () => {
    const a = { on: true, text: 'Eid hours', link: '/menu?category=deals', until: '2026-12-31' };
    expect(parseWebsiteContent({ announcement: a }).announcement).toEqual(a);
    for (const link of ['https://evil.test', '//evil.test', 'javascript:alert(1)']) {
      expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, announcement: { ...a, link } }).success).toBe(false);
    }
  });

  it('keeps only complete questions, at most 12', () => {
    const out = parseWebsiteContent({ faqs: [{ q: ' Hours? ', a: 'Daily' }, { q: 'No answer', a: '' }, { q: '', a: 'x' }, 7] });
    expect(out.faqs).toEqual([{ q: 'Hours?', a: 'Daily' }]);
    const many = Array.from({ length: 13 }, () => ({ q: 'q', a: 'a' }));
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, faqs: many }).success).toBe(false);
  });

  it('keeps banners only for known pages and drops empty ones', () => {
    const out = parseWebsiteContent({ banners: { contact: { image: 'https://a.test/c.jpg', title: ' Hello ', subtitle: '' }, menu: { image: null, title: '', subtitle: '' }, nowhere: { image: null, title: 'x', subtitle: '' } } });
    expect(out.banners).toEqual({ contact: { image: 'https://a.test/c.jpg', title: 'Hello', subtitle: '' } });
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, banners: { nowhere: { image: null, title: '', subtitle: '' } } }).success).toBe(false);
  });

  it('keeps home sections that exist, once each, and only worded titles', () => {
    const out = parseWebsiteContent({ home: { order: ['visit', 'visit', 'nope', 'deals'], hidden: ['soon', 'x'], titles: { deals: { title: ' Big deals ', subtitle: '' }, menu: { title: '', subtitle: '' } } } });
    expect(out.home).toEqual({ order: ['visit', 'deals'], hidden: ['soon'], titles: { deals: { title: 'Big deals', subtitle: '' } }, eventPhotos: [] });
    expect(parseWebsiteContent({ home: { eventPhotos: ['https://a.test/1.jpg', 'http://a.test/2.jpg', 'https://a.test/3.jpg', 'https://a.test/4.jpg', 'https://a.test/5.jpg'] } }).home.eventPhotos).toEqual(['https://a.test/1.jpg', '', 'https://a.test/3.jpg']);
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, home: { order: ['nope'], hidden: [], titles: {} } }).success).toBe(false);
  });

  it('keeps only complete legal sections', () => {
    const out = parseWebsiteContent({ legal: { privacy: { updated: ' 1 Jan ', intro: 'Hi', sections: [{ title: 'A', body: 'text' }, { title: 'No body', body: '' }, { title: '', body: 'x' }, 5] }, terms: 3 } });
    expect(out.legal.privacy).toEqual({ updated: '1 Jan', intro: 'Hi', sections: [{ title: 'A', body: 'text' }] });
    expect(out.legal.terms).toEqual({ updated: '', intro: '', sections: [] });
    const many = Array.from({ length: 16 }, () => ({ title: 't', body: 'b' }));
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, legal: { privacy: { updated: '', intro: '', sections: many }, terms: EMPTY_WEBSITE_CONTENT.legal.terms } }).success).toBe(false);
  });

  it('refuses a save with a non-https image or too many photos', () => {
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, logo: 'http://a.test/l.png' }).success).toBe(false);
    const images = Array.from({ length: 6 }, (_, i) => `https://a.test/${i}.jpg`);
    expect(websiteContentSchema.safeParse({ ...EMPTY_WEBSITE_CONTENT, hero: { ...EMPTY_WEBSITE_CONTENT.hero, images } }).success).toBe(false);
  });
});
