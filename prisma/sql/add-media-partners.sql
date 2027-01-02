-- Migration: Media partners (2027-01-02). Additive only: one new table, one
-- new nullable column on articles (+ FK + index), one partner row, and the
-- media_partner_id of the 7 verified Two Artist Podcast articles set from
-- NULL. No existing article content, slug, SEO field or URL is changed.
-- Matches prisma/schema.prisma (MediaPartner, Article.mediaPartnerId) --
-- apply THIS file instead of `prisma db push` on the Dell, BEFORE deploying
-- the new API image.
--
-- Run as the schema owner (the app role has no DDL rights; default
-- privileges grant it DML on the new table/sequence), e.g.:
--   psql -U postgres -d artistheat -v ON_ERROR_STOP=1 -f add-media-partners.sql
-- Safe to re-run.

SET ROLE artistheat_owner;
SET search_path = artistheat;

BEGIN;

CREATE TABLE IF NOT EXISTS media_partners (
  id                  BIGSERIAL PRIMARY KEY,
  name                TEXT        NOT NULL,
  slug                TEXT        NOT NULL,
  designation         TEXT        NOT NULL DEFAULT 'Official Media Partner',
  tagline             TEXT,
  logo_url            TEXT,
  description         TEXT,
  social_links        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  episode_title       TEXT,
  episode_description TEXT,
  episode_url         TEXT,
  is_active           BOOLEAN     NOT NULL DEFAULT true,
  show_on_homepage    BOOLEAN     NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
-- Same name Prisma uses for @unique, so a later `prisma db pull/push` sees no drift.
CREATE UNIQUE INDEX IF NOT EXISTS media_partners_slug_key ON media_partners (slug);

ALTER TABLE articles ADD COLUMN IF NOT EXISTS media_partner_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'articles_media_partner_id_fkey') THEN
    ALTER TABLE articles
      ADD CONSTRAINT articles_media_partner_id_fkey
      FOREIGN KEY (media_partner_id) REFERENCES media_partners (id)
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS articles_media_partner_id_status_published_at_idx
  ON articles (media_partner_id, status, published_at DESC);

-- The partner. Text is taken from ArtistHeat's own partnership article
-- (id 3486, "The Two Artist Podcast: faceposer"); the only social link is the
-- creator's Instagram (@nationaljester), which every podcast article links.
-- Logo and featured episode are left empty: none exists yet (set in admin).
INSERT INTO media_partners (name, slug, designation, tagline, description, social_links, show_on_homepage)
VALUES (
  'The Two Artist Podcast',
  'the-two-artist-podcast',
  'Official Media Partner',
  'Authentic conversations about music, creativity and the underground scene.',
  'ArtistHeat is teaming up with The Two Artist Podcast, an independent platform created by @nationaljester that highlights emerging artists through authentic conversations about music, creativity, and the underground scene.',
  '{"instagram": "https://www.instagram.com/nationaljester/"}'::jsonb,
  true
)
ON CONFLICT (slug) DO NOTHING;

-- Verified podcast articles: the 7 whose title names the podcast (the other
-- "two artist" text matches are unrelated "the two artists ..." prose).
UPDATE articles
   SET media_partner_id = (SELECT id FROM media_partners WHERE slug = 'the-two-artist-podcast')
 WHERE id IN (3486, 3487, 3488, 3491, 3504, 3505, 3506)
   AND title ILIKE '%Two Artist Podcast%'
   AND media_partner_id IS NULL;

COMMIT;

RESET ROLE;
