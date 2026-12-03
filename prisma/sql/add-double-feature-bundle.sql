-- Migration: Double Feature Bundle (ArtistHeat side). Additive only: no
-- existing row changes. Matches prisma/schema.prisma (MusicSubmission.bundleRef,
-- bundlePartnerId, SubmissionType.bundle) -- apply THIS file instead of
-- `prisma db push` on the Dell.
--
-- Run as the schema owner (the app role has no DDL rights), e.g.:
--   psql -U postgres -d artistheat -v ON_ERROR_STOP=1 -f add-double-feature-bundle.sql
-- Safe to re-run.

SET ROLE artistheat_owner;
SET search_path = artistheat;

BEGIN;

ALTER TYPE submission_type ADD VALUE IF NOT EXISTS 'bundle';

ALTER TABLE music_submissions
  ADD COLUMN IF NOT EXISTS bundle_ref        TEXT,
  ADD COLUMN IF NOT EXISTS bundle_partner_id BIGINT;   -- the matching Cry808 (Server808) submission id

-- Same name Prisma uses for @unique, so a later `prisma db pull/push` sees no drift.
CREATE UNIQUE INDEX IF NOT EXISTS music_submissions_bundle_ref_key
  ON music_submissions (bundle_ref);

COMMIT;

RESET ROLE;
