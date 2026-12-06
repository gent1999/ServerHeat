-- Migration: "Acquisition" expense classification (2026-12-06). Additive only.
-- Matches prisma/schema.prisma (ExpenseCategory.acquisition) -- apply THIS file
-- instead of `prisma db push` on the Dell, BEFORE deploying the new image.
--
-- Acquisitions (e.g. buying a site/brand) still count in lifetime totals but
-- are kept apart from operating expenses in the finance hub's KPIs and chart.
--
-- Run as the schema owner (the app role has no DDL rights), e.g.:
--   psql -U postgres -d artistheat -v ON_ERROR_STOP=1 -f add-expense-acquisition.sql
-- Safe to re-run. (ADD VALUE cannot run inside a transaction block that then
-- uses the value, so this file has no BEGIN/COMMIT and does not reclassify rows;
-- reclassifying an existing expense is a separate one-line UPDATE.)

SET ROLE artistheat_owner;
SET search_path = artistheat;

ALTER TYPE expense_category ADD VALUE IF NOT EXISTS 'acquisition';
