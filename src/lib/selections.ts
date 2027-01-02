// Shared Prisma `select` shapes so the article card/detail projection is
// defined once instead of drifting across articles.ts, home.ts, and
// paginate-articles.ts.
export const articleCardSelect = {
  id: true,
  title: true,
  slug: true,
  excerpt: true,
  status: true,
  publishedAt: true,
  updatedAt: true,
  isFeatured: true,
  featuredOrder: true,
  isTrending: true,
  isEditorsPick: true,
  author: { select: { id: true, name: true, slug: true, avatarUrl: true } },
  featuredImage: { select: { id: true, sourceUrl: true, altText: true } },
  articleCategories: {
    select: { isPrimary: true, category: { select: { id: true, name: true, slug: true } } },
  },
  articleEditorialTypes: { select: { editorialType: true } },
} as const;

export const articleDetailSelect = {
  ...articleCardSelect,
  content: true,
  seoTitle: true,
  seoDescription: true,
  seoFocusKeyword: true,
  canonicalUrl: true,
  ogImageUrl: true,
  spotifyUrl: true,
  soundcloudUrl: true,
  youtubeUrl: true,
  youtubeUrl2: true,
  articleTags: { select: { tag: { select: { id: true, name: true, slug: true } } } },
  galleryImages: {
    select: { media: { select: { id: true, sourceUrl: true, altText: true } } },
    orderBy: { position: 'asc' },
  },
  // Co-branded partnership banner on the article page (null = no partner).
  mediaPartnerId: true,
  mediaPartner: { select: { id: true, name: true, slug: true, logoUrl: true, designation: true, isActive: true } },
} as const;
