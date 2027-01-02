import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth, requireAdminRole } from '../middleware/auth';
import { asyncHandler, HttpError } from '../middleware/error-handler';
import { articleCardSelect } from '../lib/selections';

// Media partnerships (The Two Artist Podcast, and any future partner).
// Public reads only ever expose active partners and published articles.
export const mediaPartnersRouter = Router();

// How many published articles the homepage column is given to work with --
// the frontend shows as many as fit the column's height (no duplicates).
const HOMEPAGE_ARTICLE_LIMIT = 40;
// Landing page "archive": every published interview (generous ceiling).
const LANDING_ARTICLE_LIMIT = 500;

const SOCIAL_PLATFORMS = ['instagram', 'youtube', 'tiktok', 'x', 'spotify', 'applePodcasts', 'soundcloud', 'website'] as const;

const publicPartnerSelect = {
  id: true,
  name: true,
  slug: true,
  designation: true,
  tagline: true,
  logoUrl: true,
  description: true,
  socialLinks: true,
  episodeTitle: true,
  episodeDescription: true,
  episodeUrl: true,
  showOnHomepage: true,
} as const;

const publishedPartnerArticles = (mediaPartnerId: bigint, take: number) =>
  prisma.article.findMany({
    where: { mediaPartnerId, status: 'published' },
    orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
    take,
    select: articleCardSelect,
  });

// GET /api/media-partners -- public list of active partners.
mediaPartnersRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const partners = await prisma.mediaPartner.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: publicPartnerSelect,
    });
    res.json({ partners });
  })
);

// GET /api/media-partners/homepage -- the partner featured in the homepage
// column (at most one) + its newest published articles; partner null = none.
mediaPartnersRouter.get(
  '/homepage',
  asyncHandler(async (_req, res) => {
    const partner = await prisma.mediaPartner.findFirst({
      where: { isActive: true, showOnHomepage: true },
      orderBy: { updatedAt: 'desc' },
      select: publicPartnerSelect,
    });
    if (!partner) {
      res.json({ partner: null, articles: [] });
      return;
    }
    const articles = await publishedPartnerArticles(partner.id, HOMEPAGE_ARTICLE_LIMIT);
    res.json({ partner, articles });
  })
);

// GET /api/media-partners/all -- admin: every partner + associated article counts.
mediaPartnersRouter.get(
  '/all',
  requireAuth,
  asyncHandler(async (_req, res) => {
    const partners = await prisma.mediaPartner.findMany({
      orderBy: [{ showOnHomepage: 'desc' }, { name: 'asc' }],
      include: { _count: { select: { articles: true } } },
    });
    res.json({
      partners: partners.map(({ _count, ...p }) => ({ ...p, articleCount: _count.articles })),
    });
  })
);

// GET /api/media-partners/id/:id -- admin: one partner + all associated
// articles (drafts included, newest first).
mediaPartnersRouter.get(
  '/id/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = BigInt(req.params.id);
    const partner = await prisma.mediaPartner.findUnique({ where: { id } });
    if (!partner) throw new HttpError(404, 'Media partner not found');
    const articles = await prisma.article.findMany({
      where: { mediaPartnerId: id },
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
      select: articleCardSelect,
    });
    res.json({ partner, articles });
  })
);

// GET /api/media-partners/:slug -- public landing page data.
mediaPartnersRouter.get(
  '/:slug',
  asyncHandler(async (req, res) => {
    const partner = await prisma.mediaPartner.findFirst({
      where: { slug: req.params.slug, isActive: true },
      select: publicPartnerSelect,
    });
    if (!partner) throw new HttpError(404, 'Media partner not found');
    const articles = await publishedPartnerArticles(partner.id, LANDING_ARTICLE_LIMIT);
    res.json({ partner, articles });
  })
);

const optionalText = z
  .string()
  .trim()
  .transform((v) => (v === '' ? null : v))
  .nullable()
  .optional();

const optionalUrl = z
  .string()
  .trim()
  .transform((v) => (v === '' ? null : v))
  .pipe(z.string().url().startsWith('https://', 'Links must start with https://').nullable())
  .nullable()
  .optional();

const socialLinksSchema = z
  .record(z.string(), z.string())
  .transform((links, ctx) => {
    const clean: Record<string, string> = {};
    for (const [platform, raw] of Object.entries(links)) {
      const url = raw.trim();
      if (!url) continue;
      if (!(SOCIAL_PLATFORMS as readonly string[]).includes(platform)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown social platform: ${platform}` });
        continue;
      }
      if (!/^https:\/\/\S+$/.test(url)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${platform} link must start with https://` });
        continue;
      }
      clean[platform] = url;
    }
    return clean;
  });

const partnerWriteSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  slug: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z0-9-]+$/, 'slug must be lowercase, numbers, and hyphens only'),
  designation: z.string().trim().min(1).optional(),
  tagline: optionalText,
  logoUrl: optionalUrl,
  description: optionalText,
  socialLinks: socialLinksSchema.optional(),
  episodeTitle: optionalText,
  episodeDescription: optionalText,
  episodeUrl: optionalUrl,
  isActive: z.boolean().optional(),
  showOnHomepage: z.boolean().optional(),
});

// The landing page lives at /<slug> on the site, the same URL space as
// articles -- refuse a partner slug that an article (or reserved route)
// already owns so neither ever shadows the other.
const RESERVED_SLUGS = new Set([
  'about', 'admin', 'api', 'artists', 'author', 'category', 'collab-advertising', 'contact', 'disclaimer',
  'heat-check', 'interviews', 'music-reviews', 'new-releases', 'search', 'submit-music', 'tag', 'share-image',
]);

async function assertSlugAvailable(slug: string, partnerId?: bigint) {
  if (RESERVED_SLUGS.has(slug)) throw new HttpError(409, `"${slug}" is a reserved site path`);
  const article = await prisma.article.findUnique({ where: { slug }, select: { id: true } });
  if (article) throw new HttpError(409, `An article already uses the URL /${slug}`);
  const other = await prisma.mediaPartner.findUnique({ where: { slug }, select: { id: true } });
  if (other && other.id !== partnerId) throw new HttpError(409, `Another media partner already uses /${slug}`);
}

// POST /api/media-partners -- admin.
mediaPartnersRouter.post(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = partnerWriteSchema.parse(req.body);
    await assertSlugAvailable(data.slug);
    const partner = await prisma.$transaction(async (tx) => {
      if (data.showOnHomepage) await tx.mediaPartner.updateMany({ data: { showOnHomepage: false } });
      return tx.mediaPartner.create({
        data: {
          name: data.name,
          slug: data.slug,
          designation: data.designation ?? 'Official Media Partner',
          tagline: data.tagline ?? null,
          logoUrl: data.logoUrl ?? null,
          description: data.description ?? null,
          socialLinks: data.socialLinks ?? {},
          episodeTitle: data.episodeTitle ?? null,
          episodeDescription: data.episodeDescription ?? null,
          episodeUrl: data.episodeUrl ?? null,
          isActive: data.isActive ?? true,
          showOnHomepage: data.showOnHomepage ?? false,
        },
      });
    });
    res.status(201).json({ partner });
  })
);

// PUT /api/media-partners/:id -- admin. Turning showOnHomepage on clears it
// on every other partner (the homepage column shows one partner).
mediaPartnersRouter.put(
  '/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = BigInt(req.params.id);
    const existing = await prisma.mediaPartner.findUnique({ where: { id }, select: { id: true, slug: true } });
    if (!existing) throw new HttpError(404, 'Media partner not found');
    const data = partnerWriteSchema.partial().parse(req.body);
    if (data.slug !== undefined && data.slug !== existing.slug) await assertSlugAvailable(data.slug, id);

    const partner = await prisma.$transaction(async (tx) => {
      if (data.showOnHomepage) {
        await tx.mediaPartner.updateMany({ where: { id: { not: id } }, data: { showOnHomepage: false } });
      }
      return tx.mediaPartner.update({ where: { id }, data });
    });
    res.json({ partner });
  })
);

// PUT /api/media-partners/:id/articles -- admin. { add: [articleId], remove: [articleId] }.
// Adding moves an article from any other partner (one partner per article).
const articleLinksSchema = z.object({
  add: z.array(z.coerce.number().int().positive()).default([]),
  remove: z.array(z.coerce.number().int().positive()).default([]),
});

mediaPartnersRouter.put(
  '/:id/articles',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = BigInt(req.params.id);
    const existing = await prisma.mediaPartner.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new HttpError(404, 'Media partner not found');
    const { add, remove } = articleLinksSchema.parse(req.body);

    const [added, removed] = await prisma.$transaction([
      prisma.article.updateMany({
        where: { id: { in: add.map(BigInt) } },
        data: { mediaPartnerId: id },
      }),
      prisma.article.updateMany({
        where: { id: { in: remove.map(BigInt) }, mediaPartnerId: id },
        data: { mediaPartnerId: null },
      }),
    ]);
    const articles = await prisma.article.findMany({
      where: { id: { in: [...add, ...remove].map(BigInt) } },
      select: { id: true, slug: true },
    });
    res.json({ added: added.count, removed: removed.count, articles });
  })
);

// DELETE /api/media-partners/:id -- full admin only. Associated articles are
// kept; their media_partner_id is cleared by the FK (ON DELETE SET NULL).
mediaPartnersRouter.delete(
  '/:id',
  requireAuth,
  requireAdminRole,
  asyncHandler(async (req, res) => {
    const id = BigInt(req.params.id);
    const existing = await prisma.mediaPartner.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new HttpError(404, 'Media partner not found');
    await prisma.mediaPartner.delete({ where: { id } });
    res.status(204).send();
  })
);
