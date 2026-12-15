/**
 * Chain-wide website branding edited by staff: logo and the home page hero. An empty value means
 * "use what the website ships with", so a branch that never opens the page changes nothing.
 */
import { z } from 'zod';

const image = z.string().url().startsWith('https://').max(500);
const text = (max: number) => z.string().trim().max(max);

/** Empty, or an https link on that platform, so the footer can't be pointed at another site. */
const socialLink = (...hosts: string[]) => text(200).refine((v) => {
  if (!v) return true;
  try {
    const url = new URL(v);
    const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');
    return url.protocol === 'https:' && hosts.includes(host);
  } catch {
    return false;
  }
}, `Paste the full https link from ${hosts[0]}`);

/** A Pakistani mobile, stored as 03XXXXXXXXX ("+92 300 1234567" is accepted), or empty. */
const whatsappNumber = z.string().transform((v) => v.replace(/[\s-]/g, '').replace(/^(\+92|0092|92)/, '0'))
  .refine((v) => v === '' || /^03\d{9}$/.test(v), 'Enter a mobile number like 0300-1234567');

/** The strip above the website's menu. `link` is a page on the website itself; `until` is its last day. */
const announcementSchema = z.object({
  on: z.boolean(),
  text: text(80),
  link: text(100).refine((v) => v === '' || /^\/(?!\/)[\w\-./?=&#%]*$/.test(v), 'Use a page on the website, like /menu'),
  until: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/, 'Pick a date'),
});

/** One question for the Contact page. A row with an empty question or answer is dropped on read. */
const faqSchema = z.object({ q: text(120), a: text(500) });

/** Pages with a photo header that staff can restyle. An empty field keeps what the page ships with. */
export const BANNER_PAGES = ['menu', 'reservation', 'about', 'contact', 'events', 'kitchen'] as const;
const bannerSchema = z.object({ image: image.nullable(), title: text(40), subtitle: text(120) });
const emptyBanner = { image: null, title: '', subtitle: '' };

/** Home sections staff can show, hide, reorder and re-word. */
export const HOME_SECTIONS = ['deals', 'best', 'menu', 'gift', 'new', 'advance', 'soon', 'events', 'how', 'kitchen', 'visit'] as const;
const homeSchema = z.object({
  order: z.array(z.enum(HOME_SECTIONS)).max(HOME_SECTIONS.length),
  hidden: z.array(z.enum(HOME_SECTIONS)).max(HOME_SECTIONS.length),
  titles: z.record(z.enum(HOME_SECTIONS), z.object({ title: text(60), subtitle: text(160) })),
  // The three photos of the Events band; an empty slot keeps the built-in one. Optional so an older save still passes.
  // "" = that slot keeps the built-in photo, so the others don't shift.
  eventPhotos: z.array(image.or(z.literal(''))).max(3).optional(),
});
const emptyHome = { order: [], hidden: [], titles: {}, eventPhotos: [] };

/** Privacy and Terms text staff write. Plain text only; no sections = the website shows its built-in draft. */
const legalDocSchema = z.object({
  updated: text(40),
  intro: text(500),
  sections: z.array(z.object({ title: text(80), body: text(3000) })).max(15, 'At most 15 sections'),
});
const emptyLegalDoc = { updated: '', intro: '', sections: [] };

const socialSchema = z.object({
  facebook: socialLink('facebook.com', 'fb.com'),
  instagram: socialLink('instagram.com'),
  tiktok: socialLink('tiktok.com'),
  youtube: socialLink('youtube.com', 'youtu.be'),
});
/** WhatsApp number per branch, keyed by outlet id. */
const whatsappSchema = z.record(z.string().uuid(), whatsappNumber);

export const websiteContentSchema = z.object({
  brandName: text(40),
  showName: z.boolean(),
  logo: image.nullable(),
  logoDark: image.nullable(),
  icon: image.nullable(),
  hero: z.object({
    images: z.array(image).max(5, 'At most 5 photos'),
    kicker: text(60),
    heading1: text(40),
    heading2: text(40),
    text: text(200),
    primaryLabel: text(24),
    secondaryLabel: text(24),
  }),
  // Optional in a save: a page that doesn't know them leaves the stored ones alone.
  social: socialSchema.optional(),
  announcement: announcementSchema.optional(),
  faqs: z.array(faqSchema).max(12, 'At most 12 questions').optional(),
  banners: z.record(z.enum(BANNER_PAGES), bannerSchema).optional(),
  home: homeSchema.optional(),
  legal: z.object({ privacy: legalDocSchema, terms: legalDocSchema }).optional(),
  whatsapp: whatsappSchema.optional(),
});

export type WebsiteContent = Required<z.infer<typeof websiteContentSchema>>;

export const EMPTY_WEBSITE_CONTENT: WebsiteContent = {
  brandName: '', showName: true, logo: null, logoDark: null, icon: null,
  hero: { images: [], kicker: '', heading1: '', heading2: '', text: '', primaryLabel: '', secondaryLabel: '' },
  social: { facebook: '', instagram: '', tiktok: '', youtube: '' },
  whatsapp: {},
  announcement: { on: false, text: '', link: '', until: '' },
  faqs: [],
  banners: {},
  home: emptyHome,
  legal: { privacy: emptyLegalDoc, terms: emptyLegalDoc },
};

/** Stored JSON to content, field by field: one bad value doesn't throw the rest away. */
export function parseWebsiteContent(raw: unknown): WebsiteContent {
  const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
  const pick = <T>(schema: z.ZodType<T>, value: unknown, fallback: T): T => {
    const r = schema.safeParse(value);
    return r.success ? r.data : fallback;
  };
  const r = obj(raw);
  const h = obj(r.hero);
  const s = websiteContentSchema.shape;
  const hs = s.hero.shape;
  const e = EMPTY_WEBSITE_CONTENT;
  return {
    brandName: pick(s.brandName, r.brandName, e.brandName),
    showName: pick(s.showName, r.showName, e.showName),
    logo: pick(s.logo, r.logo, e.logo),
    logoDark: pick(s.logoDark, r.logoDark, e.logoDark),
    icon: pick(s.icon, r.icon, e.icon),
    hero: {
      images: Array.isArray(h.images) ? h.images.filter((u): u is string => image.safeParse(u).success).slice(0, 5) : [],
      kicker: pick(hs.kicker, h.kicker, ''),
      heading1: pick(hs.heading1, h.heading1, ''),
      heading2: pick(hs.heading2, h.heading2, ''),
      text: pick(hs.text, h.text, ''),
      primaryLabel: pick(hs.primaryLabel, h.primaryLabel, ''),
      secondaryLabel: pick(hs.secondaryLabel, h.secondaryLabel, ''),
    },
    announcement: pick(announcementSchema, r.announcement, e.announcement),
    home: (() => {
      const h = obj(r.home);
      const keys = new Set<string>(HOME_SECTIONS);
      const list = (v: unknown) => [...new Set(Array.isArray(v) ? v.filter((k): k is (typeof HOME_SECTIONS)[number] => typeof k === 'string' && keys.has(k)) : [])];
      const titles = Object.fromEntries(
        HOME_SECTIONS.map((k) => [k, pick(homeSchema.shape.titles.valueSchema, obj(h.titles)[k], { title: '', subtitle: '' })]).filter(([, t]) => (t as { title: string }).title || (t as { subtitle: string }).subtitle),
      );
      const eventPhotos = Array.isArray(h.eventPhotos) ? h.eventPhotos.slice(0, 3).map((u) => (image.safeParse(u).success ? (u as string) : '')) : [];
      return { order: list(h.order), hidden: list(h.hidden), titles, eventPhotos };
    })(),
    legal: (() => {
      const l = obj(r.legal);
      const doc = (v: unknown) => {
        const d = obj(v);
        const secs = (Array.isArray(d.sections) ? d.sections : []).flatMap((x) => {
          const ok = legalDocSchema.shape.sections.element.safeParse(x);
          return ok.success && ok.data.title && ok.data.body ? [ok.data] : [];
        });
        return { updated: pick(legalDocSchema.shape.updated, d.updated, ''), intro: pick(legalDocSchema.shape.intro, d.intro, ''), sections: secs.slice(0, 15) };
      };
      return { privacy: doc(l.privacy), terms: doc(l.terms) };
    })(),
    banners: Object.fromEntries(
      BANNER_PAGES.map((k) => [k, pick(bannerSchema, obj(r.banners)[k], emptyBanner)]).filter(([, b]) => (b as typeof emptyBanner).image || (b as typeof emptyBanner).title || (b as typeof emptyBanner).subtitle),
    ),
    faqs: (Array.isArray(r.faqs) ? r.faqs : [])
      .map((f) => faqSchema.safeParse(f))
      .flatMap((x) => (x.success && x.data.q && x.data.a ? [x.data] : []))
      .slice(0, 12),
    social: Object.fromEntries(
      Object.entries(socialSchema.shape).map(([key, schema]) => [key, pick(schema, obj(r.social)[key], '')]),
    ) as WebsiteContent['social'],
    whatsapp: Object.fromEntries(
      Object.entries(obj(r.whatsapp)).map(([id, v]) => [id, pick(whatsappNumber, v, '')]).filter(([, v]) => v),
    ),
  };
}
